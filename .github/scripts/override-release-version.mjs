import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STRICT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const VERSION_HEADING_RE = /^## (\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\s*$/;

export const FIXED_PACKAGES = [
  {
    name: "worker",
    pkgPath: "apps/worker/package.json",
    changelogPath: "apps/worker/CHANGELOG.md",
  },
  {
    name: "web",
    pkgPath: "apps/web/package.json",
    changelogPath: "apps/web/CHANGELOG.md",
  },
  {
    name: "apify-crawler",
    pkgPath: "apps/apify-crawler/package.json",
    changelogPath: "apps/apify-crawler/CHANGELOG.md",
  },
  {
    name: "shared",
    pkgPath: "packages/shared/package.json",
    changelogPath: "packages/shared/CHANGELOG.md",
  },
];

export const DEFAULT_PACKAGE_NAMES = FIXED_PACKAGES.map((p) => p.name);

export const MANAGED_FILES = [
  "package.json",
  ...FIXED_PACKAGES.flatMap((p) => [p.pkgPath, p.changelogPath]),
  "apps/apify-crawler/package-lock.json",
  "apps/apify-crawler/.actor/actor.json",
];

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function* iterLinesOutsideFence(lines) {
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceChar) {
      if (
        fenceMatch &&
        fenceMatch[1][0] === fenceChar &&
        fenceMatch[1].length >= fenceLen &&
        fenceMatch[2].trim() === ""
      ) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (fenceMatch) {
      // CommonMark: backtick fence info strings cannot contain backticks
      if (fenceMatch[1][0] === "`" && fenceMatch[2].includes("`")) {
        yield { line, index: i };
        continue;
      }
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      continue;
    }
    yield { line, index: i };
  }
}

function buildPackageHeadingRegex(packageNames) {
  const escaped = packageNames.map(escapeRegExp).join("|");
  return new RegExp(`^##\\s+(${escaped})@(.*)$`);
}

function buildInternalDepLineRegex(packageNames) {
  const escaped = packageNames.map(escapeRegExp).join("|");
  return new RegExp(
    `^([ \\t]+[-*]\\s+)(${escaped})@(\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.-]+)?)(\\s*)$`,
  );
}

export function parseVersionCommand(commentBody) {
  if (typeof commentBody !== "string") {
    return { matched: false, version: null, error: null };
  }
  const firstLine = commentBody
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine) {
    return { matched: false, version: null, error: null };
  }
  if (!/^\/version(?:\s|$)/i.test(firstLine)) {
    return { matched: false, version: null, error: null };
  }
  const rest = firstLine.replace(/^\/version/i, "").trim();
  if (!rest) {
    return {
      matched: true,
      version: null,
      error: "缺少版本号参数，用法：`/version 0.2.0`",
    };
  }
  const parts = rest.split(/\s+/);
  if (parts.length !== 1) {
    return {
      matched: true,
      version: null,
      error: "版本号参数格式无效（收到多余参数），用法：`/version 0.2.0`",
    };
  }
  const rawVersion = parts[0].replace(/^[vV]/, "");
  if (!rawVersion) {
    return {
      matched: true,
      version: null,
      error: "缺少版本号参数，用法：`/version 0.2.0`",
    };
  }
  if (/^[vV]/.test(rawVersion)) {
    return {
      matched: true,
      version: null,
      error: `版本号参数 \`${parts[0]}\` 包含多余前缀，用法：\`/version 0.2.0\``,
    };
  }
  return { matched: true, version: rawVersion, error: null };
}

function parseRawPackageVersionToken(pkg, raw) {
  if (!raw) {
    return {
      version: null,
      error: `PR 描述中的 \`## ${pkg}@\` 缺少版本号，示例：\`## ${pkg}@0.2.0\``,
    };
  }
  if (/\s/.test(raw)) {
    return {
      version: null,
      error: `PR 描述中的 \`## ${pkg}@${raw}\` 包含多余内容，示例：\`## ${pkg}@0.2.0\``,
    };
  }
  const stripped = raw.replace(/^[vV]/, "");
  if (!stripped) {
    return {
      version: null,
      error: `PR 描述中的 \`## ${pkg}@${raw}\` 缺少版本号，示例：\`## ${pkg}@0.2.0\``,
    };
  }
  if (/^[vV]/.test(stripped)) {
    return {
      version: null,
      error: `PR 描述中的 \`## ${pkg}@${raw}\` 包含多余前缀，示例：\`## ${pkg}@0.2.0\``,
    };
  }
  return { version: stripped, error: null };
}

export function parseReleasePrBodyVersions(
  prBody,
  { packageNames = DEFAULT_PACKAGE_NAMES } = {},
) {
  if (typeof prBody !== "string") {
    return { found: false, entries: [], byPackage: {}, signature: "" };
  }
  const headingRe = buildPackageHeadingRegex(packageNames);
  const lines = prBody.replace(/\r\n/g, "\n").split("\n");
  let inReleases = false;
  const entries = [];
  const byPackage = {};

  for (const { line } of iterLinesOutsideFence(lines)) {
    if (/^#\s+Releases\s*$/i.test(line)) {
      inReleases = true;
      continue;
    }
    if (inReleases && /^#\s+/.test(line)) {
      inReleases = false;
      continue;
    }
    if (!inReleases) continue;

    const m = line.match(headingRe);
    if (!m) continue;

    const pkg = m[1];
    const raw = m[2].trim();
    const parsed = parseRawPackageVersionToken(pkg, raw);
    const entry = { pkg, raw, version: parsed.version, error: parsed.error };
    entries.push(entry);
    if (!(pkg in byPackage)) {
      byPackage[pkg] = entry;
    } else if (byPackage[pkg].raw !== raw) {
      byPackage[pkg] = {
        pkg,
        raw,
        version: null,
        error: `PR 描述的 \`# Releases\` 中重复出现了冲突的 \`## ${pkg}@...\` 标题，请保持唯一或改用 \`/version x.y.z\`。`,
      };
    }
  }

  const signature = entries.map((e) => `${e.pkg}=${e.raw}`).join("|");
  return {
    found: entries.length > 0,
    entries,
    byPackage,
    signature,
  };
}

export function detectReleasePrBodyTarget(
  beforeBody,
  afterBody,
  { packageNames = DEFAULT_PACKAGE_NAMES } = {},
) {
  const before = parseReleasePrBodyVersions(beforeBody, { packageNames });
  const after = parseReleasePrBodyVersions(afterBody, { packageNames });
  if (!before.found && !after.found) {
    return { triggered: false, version: null, error: null, after };
  }

  for (const pkg of Object.keys(before.byPackage)) {
    if (!(pkg in after.byPackage)) {
      return {
        triggered: true,
        version: null,
        error: `PR 描述中的 \`## ${pkg}@...\` 标题被删除或格式无效（请保持 \`## ${pkg}@x.y.z\` 且 \`@\` 两侧无空格），或改用 \`/version x.y.z\`。`,
        after,
      };
    }
  }

  if (!after.found) {
    return { triggered: false, version: null, error: null, after };
  }

  const changedEntries = [];
  for (const pkg of Object.keys(after.byPackage)) {
    const afterEntry = after.byPackage[pkg];
    const beforeEntry = before.byPackage[pkg];
    if (!beforeEntry || beforeEntry.raw !== afterEntry.raw) {
      changedEntries.push(afterEntry);
    }
  }

  if (changedEntries.length === 0) {
    return { triggered: false, version: null, error: null, after };
  }

  for (const entry of changedEntries) {
    if (entry.error) {
      return { triggered: true, version: null, error: entry.error, after };
    }
  }

  const distinctVersions = [...new Set(changedEntries.map((e) => e.version))];
  if (distinctVersions.length > 1) {
    const detail = changedEntries.map((e) => `\`${e.pkg}@${e.raw}\``).join("、");
    return {
      triggered: true,
      version: null,
      error: `检测到 PR 描述中将不同子包修改为了互不相同的版本号（${detail}）。本仓库 4 个子包采用 fixed 同步版本，请改为同一版本号或评论 \`/version x.y.z\`。`,
      after,
    };
  }

  return {
    triggered: true,
    version: distinctVersions[0],
    error: null,
    after,
  };
}

export function replaceReleasePrBodyVersions(
  prBody,
  newVersion,
  { packageNames = DEFAULT_PACKAGE_NAMES } = {},
) {
  if (typeof prBody !== "string") {
    return { content: prBody, replaced: false, found: false };
  }
  const headingRe = buildPackageHeadingRegex(packageNames);
  const internalDepRe = buildInternalDepLineRegex(packageNames);
  const eol = prBody.includes("\r\n") ? "\r\n" : "\n";
  const lines = prBody.replace(/\r\n/g, "\n").split("\n");
  let inReleases = false;
  let inUpdatedDeps = false;
  let found = false;
  let replaced = false;

  for (const { line, index } of iterLinesOutsideFence(lines)) {
    if (/^#\s+Releases\s*$/i.test(line)) {
      inReleases = true;
      inUpdatedDeps = false;
      continue;
    }
    if (inReleases && /^#\s+/.test(line)) {
      inReleases = false;
      inUpdatedDeps = false;
      continue;
    }
    if (!inReleases) continue;

    const headingMatch = line.match(headingRe);
    if (headingMatch) {
      found = true;
      inUpdatedDeps = false;
      const desired = `## ${headingMatch[1]}@${newVersion}`;
      if (line !== desired) {
        lines[index] = desired;
        replaced = true;
      }
      continue;
    }

    if (/^[-*]\s+Updated dependencies\b/i.test(line)) {
      inUpdatedDeps = true;
      continue;
    }

    if (inUpdatedDeps) {
      const depMatch = line.match(internalDepRe);
      if (depMatch) {
        const desired = `${depMatch[1]}${depMatch[2]}@${newVersion}${depMatch[4]}`;
        if (line !== desired) {
          lines[index] = desired;
          replaced = true;
        }
        continue;
      }
      if (!/^[ \t]+/.test(line) && line.trim() !== "") {
        inUpdatedDeps = false;
      }
    }
  }

  if (!found || !replaced) {
    return { content: prBody, replaced: false, found };
  }
  return { content: lines.join(eol), replaced: true, found: true };
}

export function compareSemver(a, b) {
  const ma = String(a ?? "").trim().match(STRICT_SEMVER_RE);
  const mb = String(b ?? "").trim().match(STRICT_SEMVER_RE);
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function validateTargetVersion(rawVersion, { baseVersion = undefined } = {}) {
  if (typeof rawVersion !== "string" || !rawVersion.trim()) {
    return { ok: false, version: null, error: "版本号不能为空。" };
  }
  const version = rawVersion.trim();
  if (!STRICT_SEMVER_RE.test(version)) {
    return {
      ok: false,
      version: null,
      error: `版本号 \`${version}\` 不符合三段式纯数字 SemVer 格式（例如 \`0.2.0\`，不允许前导零或后缀）。`,
    };
  }
  if (baseVersion !== undefined && baseVersion !== null) {
    if (typeof baseVersion !== "string" || !baseVersion.trim()) {
      return {
        ok: false,
        version: null,
        error: "基准分支版本号为空或缺失，无法执行版本递增校验。",
      };
    }
    const normalizedBase = baseVersion.trim();
    const cmp = compareSemver(version, normalizedBase);
    if (cmp === null) {
      return {
        ok: false,
        version: null,
        error: `基准分支版本号 \`${normalizedBase}\` 不是合法的三段式 SemVer，无法执行版本递增校验。`,
      };
    }
    if (cmp === 0) {
      return {
        ok: false,
        version: null,
        error: `目标版本号 \`${version}\` 与基准分支当前版本相同；如需重发已发布版本，请先删除旧 Release 与 tag 后手动触发 Release workflow。`,
      };
    }
    if (cmp < 0) {
      return {
        ok: false,
        version: null,
        error: `目标版本号 \`${version}\` 低于基准分支当前版本 \`${normalizedBase}\`，不允许降级发版。`,
      };
    }
  }
  return { ok: true, version, error: null };
}

export function collectChangelogVersions(markdown) {
  const versions = new Set();
  if (typeof markdown !== "string") return versions;
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");

  for (const { line } of iterLinesOutsideFence(lines)) {
    const m = line.match(VERSION_HEADING_RE);
    if (m) {
      versions.add(m[1]);
    }
  }
  return versions;
}

export function collectNonTopChangelogVersions(markdown) {
  const versions = new Set();
  if (typeof markdown !== "string") return versions;
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let sawTop = false;

  for (const { line } of iterLinesOutsideFence(lines)) {
    const m = line.match(VERSION_HEADING_RE);
    if (m) {
      if (!sawTop) {
        sawTop = true;
        continue;
      }
      versions.add(m[1]);
    }
  }
  return versions;
}

export function findTopChangelogVersion(markdown) {
  if (typeof markdown !== "string") return null;
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");

  for (const { line } of iterLinesOutsideFence(lines)) {
    const m = line.match(VERSION_HEADING_RE);
    if (m) {
      return m[1];
    }
  }
  return null;
}

export function replaceTopChangelogVersion(
  markdown,
  oldVersion,
  newVersion,
  { packageNames = DEFAULT_PACKAGE_NAMES } = {},
) {
  const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const internalDepRe = buildInternalDepLineRegex(packageNames);

  let inTopSection = false;
  let inUpdatedDeps = false;
  let foundTopHeading = false;
  let replaced = false;

  for (const { line, index } of iterLinesOutsideFence(lines)) {
    const m = line.match(VERSION_HEADING_RE);
    if (m) {
      if (!foundTopHeading) {
        if (m[1] !== oldVersion) {
          throw new Error(
            `CHANGELOG.md 顶部版本号为 ${m[1]}，与预期 ${oldVersion} 不一致`,
          );
        }
        foundTopHeading = true;
        inTopSection = true;
        const desiredHeading = `## ${newVersion}`;
        if (line !== desiredHeading) {
          lines[index] = desiredHeading;
          replaced = true;
        }
        continue;
      }
      // 遇到第二个版本段落，立即停止，绝不改动历史记录
      break;
    }

    if (!inTopSection) continue;

    if (/^[-*]\s+Updated dependencies\b/i.test(line)) {
      inUpdatedDeps = true;
      continue;
    }

    if (inUpdatedDeps) {
      const depMatch = line.match(internalDepRe);
      if (depMatch) {
        const desiredDep = `${depMatch[1]}${depMatch[2]}@${newVersion}${depMatch[4]}`;
        if (line !== desiredDep) {
          lines[index] = desiredDep;
          replaced = true;
        }
        continue;
      }
      if (!/^[ \t]+/.test(line) && line.trim() !== "") {
        inUpdatedDeps = false;
      }
    }
  }

  if (!foundTopHeading) {
    throw new Error(`未在 CHANGELOG.md 中找到顶部版本标题 ## ${oldVersion}`);
  }
  if (!replaced) {
    return { content: markdown, replaced: false };
  }
  return { content: lines.join(eol), replaced: true };
}

function writePreservingEol(filePath, transform) {
  const raw = readFileSync(filePath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const normalized = raw.replace(/\r\n/g, "\n");
  let next = transform(normalized);
  if (eol === "\r\n") {
    next = next.replace(/\n/g, "\r\n");
  }
  if (next !== raw) {
    writeFileSync(filePath, next, "utf8");
    return true;
  }
  return false;
}

function updateJsonVersion(filePath, version) {
  return writePreservingEol(filePath, (norm) => {
    const data = JSON.parse(norm);
    data.version = version;
    return `${JSON.stringify(data, null, 2)}\n`;
  });
}

function gitShowFile(baseRef, relPath, cwd, { allowMissing = false } = {}) {
  const res = spawnSync("git", ["show", `${baseRef}:${relPath}`], {
    cwd,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    if (allowMissing) {
      return null;
    }
    const err = (res.stderr || res.stdout || "").trim();
    throw new Error(`无法读取基准分支文件 ${baseRef}:${relPath}: ${err}`);
  }
  return res.stdout;
}

function checkRemoteTagExists(tag, cwd) {
  const res = spawnSync(
    "git",
    ["ls-remote", "--exit-code", "--tags", "origin", `refs/tags/${tag}`],
    { cwd, encoding: "utf8" },
  );
  if (res.status === 0) return true;
  if (res.status === 2) return false;
  const detail = (res.stderr || res.stdout || "").trim();
  throw new Error(
    `校验远端 tag ${tag} 失败 (exit ${res.status})${detail ? `: ${detail}` : ""}`,
  );
}

function readPackageVersion(cwd, relPath) {
  const pkg = JSON.parse(readFileSync(path.join(cwd, relPath), "utf8"));
  return typeof pkg.version === "string" ? pkg.version.trim() : "";
}

function resolveImplicitTargetVersion(cwd, previousVersion) {
  const pkgFiles = ["package.json", ...FIXED_PACKAGES.map((p) => p.pkgPath)];
  const versionToFiles = new Map();
  for (const relPath of pkgFiles) {
    const v = readPackageVersion(cwd, relPath);
    if (!versionToFiles.has(v)) {
      versionToFiles.set(v, []);
    }
    versionToFiles.get(v).push(relPath);
  }

  if (versionToFiles.size === 1) {
    return [...versionToFiles.keys()][0];
  }

  const changedVersions = [...versionToFiles.keys()].filter(
    (v) => v !== previousVersion,
  );
  if (changedVersions.length === 1) {
    return changedVersions[0];
  }

  const detail = [...versionToFiles.entries()]
    .map(([v, files]) => `${v || "<空>"} (${files.join(", ")})`)
    .join("；");
  throw new Error(
    `检测到多个 package.json 存在冲突版本号（${detail}），请统一改为同一版本号或直接在 PR 评论 \`/version x.y.z\`。`,
  );
}

function parseCliArgs(argv) {
  let targetVersion = null;
  let baseRef = "origin/main";
  let skipRemoteTagCheck = false;
  let githubOutput = process.env.GITHUB_OUTPUT || null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target-version") {
      if (i + 1 >= argv.length) {
        throw new Error("Missing value for --target-version");
      }
      targetVersion = argv[++i].replace(/^[vV]/, "").trim();
    } else if (arg === "--base-ref") {
      if (i + 1 >= argv.length) {
        throw new Error("Missing value for --base-ref");
      }
      baseRef = argv[++i].trim();
    } else if (arg === "--skip-remote-tag-check") {
      skipRemoteTagCheck = true;
    } else if (arg === "--github-output") {
      if (i + 1 >= argv.length) {
        throw new Error("Missing value for --github-output");
      }
      githubOutput = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { targetVersion, baseRef, skipRemoteTagCheck, githubOutput };
}

function writeOutputs(githubOutput, outputs) {
  if (!githubOutput) return;
  const lines = Object.entries(outputs).map(([k, v]) => {
    const safe = String(v ?? "").replace(/[\r\n]+/g, " ");
    return `${k}=${safe}`;
  });
  writeFileSync(githubOutput, `${lines.join("\n")}\n`, { flag: "a" });
}

export function overrideReleaseVersion({
  cwd = process.cwd(),
  targetVersion = null,
  baseRef = "origin/main",
  skipRemoteTagCheck = false,
  syncScriptPath = null,
} = {}) {
  const basePkg = JSON.parse(gitShowFile(baseRef, "package.json", cwd));
  const baseVersion =
    typeof basePkg.version === "string" ? basePkg.version.trim() : "";

  const historicalVersions = new Set();
  const updatedChangelogs = [];
  const topVersions = new Set();

  for (const pkg of FIXED_PACKAGES) {
    const changelogAbsPath = path.join(cwd, pkg.changelogPath);
    if (!existsSync(changelogAbsPath)) {
      throw new Error(
        `缺少固定子包变更日志 ${pkg.changelogPath}，无法安全同步版本号与校验历史版本冲突。`,
      );
    }
    const headChangelog = readFileSync(changelogAbsPath, "utf8");
    const baseChangelog =
      gitShowFile(baseRef, pkg.changelogPath, cwd, { allowMissing: true }) ?? "";
    const headTopVersion = findTopChangelogVersion(headChangelog);
    const baseTopVersion = findTopChangelogVersion(baseChangelog);
    for (const v of collectChangelogVersions(baseChangelog)) {
      historicalVersions.add(v);
    }
    for (const v of collectNonTopChangelogVersions(headChangelog)) {
      historicalVersions.add(v);
    }
    if (headTopVersion && headTopVersion !== baseTopVersion) {
      updatedChangelogs.push({
        pkg,
        changelogAbsPath,
        headChangelog,
        headTopVersion,
      });
      topVersions.add(headTopVersion);
    }
  }

  if (updatedChangelogs.length === 0) {
    throw new Error(
      "当前 PR 未在任何子包的 CHANGELOG.md 顶部新增版本段落，无法同步版本号。",
    );
  }
  if (topVersions.size > 1) {
    const detail = updatedChangelogs
      .map((c) => `${c.pkg.changelogPath}: ${c.headTopVersion}`)
      .join("、");
    throw new Error(
      `检测到多个子包 CHANGELOG.md 顶部版本号不一致（${detail}），请先检查发版 PR 或关闭后由机器人重建。`,
    );
  }

  const previousVersion = [...topVersions][0];
  const rawTarget =
    targetVersion !== null && targetVersion !== undefined
      ? targetVersion
      : resolveImplicitTargetVersion(cwd, previousVersion);

  const validation = validateTargetVersion(rawTarget, { baseVersion });
  if (!validation.ok) {
    throw new Error(validation.error);
  }
  const finalVersion = validation.version;

  const tag = `v${finalVersion}`;
  if (!skipRemoteTagCheck && checkRemoteTagExists(tag, cwd)) {
    throw new Error(
      `远端仓库已存在 tag \`${tag}\`，无法重复使用该版本号；请换一个未发布的新版本号。`,
    );
  }

  if (historicalVersions.has(finalVersion)) {
    throw new Error(
      `目标版本号 \`${finalVersion}\` 已存在于历史 CHANGELOG.md 记录中，不能复用历史版本号。`,
    );
  }

  for (const item of updatedChangelogs) {
    const { content, replaced } = replaceTopChangelogVersion(
      item.headChangelog,
      item.headTopVersion,
      finalVersion,
    );
    if (replaced) {
      writeFileSync(item.changelogAbsPath, content, "utf8");
    }
  }

  // 先将 actor.json 恢复到基准分支状态，避免本 PR 先前临时高 minor 阻止后续下调到仍高于 main 的版本
  const actorRelPath = "apps/apify-crawler/.actor/actor.json";
  const baseActorContent = gitShowFile(baseRef, actorRelPath, cwd, {
    allowMissing: true,
  });
  if (baseActorContent !== null) {
    const actorAbsPath = path.join(cwd, actorRelPath);
    mkdirSync(path.dirname(actorAbsPath), { recursive: true });
    const existingEol =
      existsSync(actorAbsPath) && readFileSync(actorAbsPath, "utf8").includes("\r\n")
        ? "\r\n"
        : "\n";
    let restoredActor = baseActorContent.replace(/\r\n/g, "\n");
    if (existingEol === "\r\n") {
      restoredActor = restoredActor.replace(/\n/g, "\r\n");
    }
    writeFileSync(actorAbsPath, restoredActor, "utf8");
  }

  updateJsonVersion(path.join(cwd, "package.json"), finalVersion);
  for (const pkg of FIXED_PACKAGES) {
    updateJsonVersion(path.join(cwd, pkg.pkgPath), finalVersion);
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const resolvedSyncScript =
    syncScriptPath || path.join(scriptDir, "sync-version.mjs");
  const syncRes = spawnSync(process.execPath, [resolvedSyncScript], {
    cwd,
    encoding: "utf8",
  });
  if (syncRes.stdout) process.stdout.write(syncRes.stdout);
  if (syncRes.stderr) process.stderr.write(syncRes.stderr);
  if (syncRes.error || syncRes.status !== 0) {
    const stderrLines = (syncRes.stderr || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const rootErr =
      (syncRes.error ? syncRes.error.message : null) ||
      stderrLines.find((l) => /^[A-Za-z]*Error:/.test(l)) ||
      (syncRes.signal ? `terminated by signal ${syncRes.signal}` : null) ||
      stderrLines[0] ||
      `exit code ${syncRes.status}`;
    throw new Error(`sync-version.mjs 执行失败: ${rootErr}`);
  }

  const statusRes = spawnSync(
    "git",
    ["status", "--porcelain", "--", ...MANAGED_FILES],
    {
      cwd,
      encoding: "utf8",
    },
  );
  if (statusRes.status !== 0) {
    throw new Error(`git status 失败: ${(statusRes.stderr || "").trim()}`);
  }
  const changedFiles = statusRes.stdout
    .split(/\r?\n/)
    .filter((line) => line.length >= 4)
    .map((line) => line.slice(3).trim())
    .filter(Boolean);

  return {
    previousVersion,
    version: finalVersion,
    changed: changedFiles.length > 0,
    changedFiles,
  };
}

function main() {
  const { targetVersion, baseRef, skipRemoteTagCheck, githubOutput } =
    parseCliArgs(process.argv.slice(2));
  const result = overrideReleaseVersion({
    cwd: process.cwd(),
    targetVersion,
    baseRef,
    skipRemoteTagCheck,
  });
  writeOutputs(githubOutput, {
    previous_version: result.previousVersion,
    version: result.version,
    changed: result.changed ? "true" : "false",
    changed_files: result.changedFiles.join(", "),
  });
  console.log(
    `[override-release-version] ${result.previousVersion} -> ${result.version} (changed=${result.changed})`,
  );
}

const isEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntry) {
  try {
    main();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`::error::${message}`);
    process.exit(1);
  }
}
