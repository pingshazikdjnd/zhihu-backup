import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  collectChangelogVersions,
  compareSemver,
  detectReleasePrBodyTarget,
  findTopChangelogVersion,
  overrideReleaseVersion,
  parseReleasePrBodyVersions,
  parseVersionCommand,
  replaceReleasePrBodyVersions,
  replaceTopChangelogVersion,
  validateTargetVersion,
} from "./override-release-version.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SYNC_SCRIPT = path.join(SCRIPT_DIR, "sync-version.mjs");

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function writeFile(cwd, relPath, content) {
  const full = path.join(cwd, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function createFixtureRepo({ baseActorVersion = "0.1" } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "zhihu-ver-override-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "tester"]);
  git(dir, ["config", "user.email", "tester@example.com"]);

  // 基准分支 main: 0.1.6
  writeFile(
    dir,
    "package.json",
    JSON.stringify({ name: "zhihu-backup-local", version: "0.1.6" }, null, 2) + "\n",
  );
  writeFile(
    dir,
    "apps/worker/package.json",
    JSON.stringify({ name: "worker", version: "0.1.6", dependencies: { shared: "workspace:*" } }, null, 2) + "\n",
  );
  writeFile(
    dir,
    "apps/web/package.json",
    JSON.stringify({ name: "web", version: "0.1.6" }, null, 2) + "\n",
  );
  writeFile(
    dir,
    "apps/apify-crawler/package.json",
    JSON.stringify({ name: "apify-crawler", version: "0.1.6" }, null, 2) + "\n",
  );
  writeFile(
    dir,
    "packages/shared/package.json",
    JSON.stringify({ name: "shared", version: "0.1.6" }, null, 2) + "\n",
  );
  writeFile(
    dir,
    "apps/apify-crawler/package-lock.json",
    JSON.stringify(
      {
        name: "apify-crawler",
        version: "0.1.6",
        lockfileVersion: 3,
        packages: { "": { name: "apify-crawler", version: "0.1.6" } },
      },
      null,
      2,
    ) + "\n",
  );
  writeFile(
    dir,
    "apps/apify-crawler/.actor/actor.json",
    JSON.stringify({ actorSpecification: 1, name: "gemini-zhihu-crawler", version: baseActorVersion }, null, 2) + "\n",
  );
  writeFile(
    dir,
    "apps/worker/CHANGELOG.md",
    "# worker\n\n## 0.1.6\n\n### Patch Changes\n\n- fix: old worker fix (#17)\n- Updated dependencies\n  - shared@0.1.6\n",
  );
  writeFile(
    dir,
    "apps/web/CHANGELOG.md",
    "# web\n\n## 0.1.6\n\n### Patch Changes\n\n- fix: old web fix (#17)\n",
  );
  writeFile(
    dir,
    "apps/apify-crawler/CHANGELOG.md",
    "# apify-crawler\n\n## 0.1.6\n\n### Patch Changes\n\n- fix: old crawler fix (#17)\n",
  );
  writeFile(
    dir,
    "packages/shared/CHANGELOG.md",
    "# shared\n\n## 0.1.6\n\n### Patch Changes\n\n- fix: old shared fix (#17)\n",
  );

  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "chore(release): v0.1.6"]);

  // 模拟 changesets 机器人创建的发版分支 0.2.0
  git(dir, ["checkout", "-b", "changeset-release/main"]);
  for (const [rel, name] of [
    ["apps/worker/package.json", "worker"],
    ["apps/web/package.json", "web"],
    ["apps/apify-crawler/package.json", "apify-crawler"],
    ["packages/shared/package.json", "shared"],
  ]) {
    writeFile(dir, rel, JSON.stringify({ name, version: "0.2.0" }, null, 2) + "\n");
  }
  writeFile(
    dir,
    "apps/worker/CHANGELOG.md",
    "# worker\n\n## 0.2.0\n\n### Minor Changes\n\n- feat: new worker feature (#23)\n\n### Patch Changes\n\n- Updated dependencies\n  - shared@0.2.0\n\n## 0.1.6\n\n### Patch Changes\n\n- fix: old worker fix (#17)\n- Updated dependencies\n  - shared@0.1.6\n",
  );
  writeFile(
    dir,
    "apps/web/CHANGELOG.md",
    "# web\n\n## 0.2.0\n\n### Minor Changes\n\n- feat: new web feature (#23)\n\n## 0.1.6\n\n### Patch Changes\n\n- fix: old web fix (#17)\n",
  );
  writeFile(
    dir,
    "apps/apify-crawler/CHANGELOG.md",
    "# apify-crawler\n\n## 0.2.0\n\n### Patch Changes\n\n- perf: crawler perf (#24)\n\n## 0.1.6\n\n### Patch Changes\n\n- fix: old crawler fix (#17)\n",
  );
  writeFile(
    dir,
    "packages/shared/CHANGELOG.md",
    "# shared\n\n## 0.2.0\n\n### Minor Changes\n\n- feat: new shared schema (#23)\n\n## 0.1.6\n\n### Patch Changes\n\n- fix: old shared fix (#17)\n",
  );

  execFileSync(process.execPath, [SYNC_SCRIPT], { cwd: dir });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "chore(release): version packages"]);

  return dir;
}

test("parseVersionCommand handles valid and invalid comments", () => {
  assert.deepEqual(parseVersionCommand("/version 0.1.7"), {
    matched: true,
    version: "0.1.7",
    error: null,
  });
  assert.deepEqual(parseVersionCommand("  /version   v0.2.5 \n后续说明"), {
    matched: true,
    version: "0.2.5",
    error: null,
  });
  assert.equal(parseVersionCommand("/version").matched, true);
  assert.ok(parseVersionCommand("/version").error);
  assert.equal(parseVersionCommand("/version v").matched, true);
  assert.ok(parseVersionCommand("/version v").error);
  assert.equal(parseVersionCommand("/version vv0.2.0").matched, true);
  assert.ok(parseVersionCommand("/version vv0.2.0").error);
  assert.equal(parseVersionCommand("/version 0.2.0 extra").matched, true);
  assert.ok(parseVersionCommand("/version 0.2.0 extra").error);
  assert.deepEqual(parseVersionCommand("/versioning 0.2.0"), {
    matched: false,
    version: null,
    error: null,
  });
  assert.deepEqual(parseVersionCommand("LGTM!"), {
    matched: false,
    version: null,
    error: null,
  });
});

test("parseReleasePrBodyVersions, detectReleasePrBodyTarget, and replaceReleasePrBodyVersions handle multi-package PR bodies", () => {
  const sampleBody = [
    "This PR was opened by the Changesets release action.",
    "",
    "```md",
    "## worker@9.9.9",
    "```",
    "",
    "```js` inline backtick should not open a fence",
    "",
    "# Releases",
    "## web@0.2.0",
    "",
    "### Minor Changes",
    "",
    "- feat: web update (#23)",
    "## worker@0.2.0",
    "",
    "### Patch Changes",
    "",
    "- Updated dependencies",
    "  - shared@0.2.0",
    "## shared@0.2.0",
    "## apify-crawler@0.2.0",
    "",
    "# Notes",
    "## worker@8.8.8",
  ].join("\n");

  const parsed = parseReleasePrBodyVersions(sampleBody);
  assert.equal(parsed.found, true);
  assert.deepEqual(
    parsed.entries.map((e) => [e.pkg, e.version]),
    [
      ["web", "0.2.0"],
      ["worker", "0.2.0"],
      ["shared", "0.2.0"],
      ["apify-crawler", "0.2.0"],
    ],
  );

  // 编辑单个子包标题（如把 ## web@0.2.0 改为 ## web@0.1.7）即应触发并解析出 0.1.7
  const editedSingle = sampleBody.replace("## web@0.2.0", "## web@v0.1.7");
  const detectedSingle = detectReleasePrBodyTarget(sampleBody, editedSingle);
  assert.equal(detectedSingle.triggered, true);
  assert.equal(detectedSingle.version, "0.1.7");
  assert.equal(detectedSingle.error, null);

  // 编辑多个子包为不同版本号时必须拒绝
  const editedConflict = sampleBody
    .replace("## web@0.2.0", "## web@0.1.7")
    .replace("## worker@0.2.0", "## worker@0.3.0");
  const detectedConflict = detectReleasePrBodyTarget(sampleBody, editedConflict);
  assert.equal(detectedConflict.triggered, true);
  assert.equal(detectedConflict.version, null);
  assert.match(detectedConflict.error, /互不相同的版本号/);

  // 仅修改非版本号正文不触发
  const editedProseOnly = sampleBody.replace("web update", "web UI update");
  const detectedNoop = detectReleasePrBodyTarget(sampleBody, editedProseOnly);
  assert.equal(detectedNoop.triggered, false);

  // 非法格式（空版本 / 双 v / 多余参数 / 空格破坏标题 / 删除已有包标题）均必须触发报错
  for (const badHeading of [
    "## web@",
    "## web@v",
    "## web@vv0.2.1",
    "## web@0.2.1 extra",
    "## web @0.1.7",
    "## web 0.1.7",
    "",
  ]) {
    const det = detectReleasePrBodyTarget(sampleBody, sampleBody.replace("## web@0.2.0", badHeading));
    assert.equal(det.triggered, true, `expected triggered for ${JSON.stringify(badHeading)}`);
    assert.ok(det.error, `expected error for ${JSON.stringify(badHeading)}`);
  }

  // 统一回写 PR 描述：4 个包标题与 Updated dependencies 内部依赖行同步更新，代码块与 # Notes 保持不变
  const replaced = replaceReleasePrBodyVersions(editedSingle, "0.1.7");
  assert.equal(replaced.found, true);
  assert.equal(replaced.replaced, true);
  assert.ok(replaced.content.includes("## web@0.1.7"));
  assert.ok(replaced.content.includes("## worker@0.1.7"));
  assert.ok(replaced.content.includes("## shared@0.1.7"));
  assert.ok(replaced.content.includes("## apify-crawler@0.1.7"));
  assert.ok(replaced.content.includes("  - shared@0.1.7"));
  assert.ok(replaced.content.includes("```md\n## worker@9.9.9\n```"));
  assert.ok(replaced.content.includes("# Notes\n## worker@8.8.8"));
  assert.ok(!replaced.content.includes("## worker@0.2.0"));

  // 已对齐时 replaced=false
  const noop = replaceReleasePrBodyVersions(replaced.content, "0.1.7");
  assert.equal(noop.found, true);
  assert.equal(noop.replaced, false);

  // 保留 CRLF
  const crlfBody = "# Releases\r\n## web@v0.1.7\r\n## worker@0.2.0\r\n";
  const crlfRes = replaceReleasePrBodyVersions(crlfBody, "0.1.7");
  assert.equal(crlfRes.replaced, true);
  assert.equal(crlfRes.content, "# Releases\r\n## web@0.1.7\r\n## worker@0.1.7\r\n");
});

test("validateTargetVersion enforces strict SemVer and monotonic upgrade", () => {
  assert.equal(compareSemver("0.1.7", "0.1.6"), 1);
  assert.equal(compareSemver("0.1.6", "0.1.6"), 0);
  assert.equal(compareSemver("0.1.5", "0.1.6"), -1);

  assert.equal(validateTargetVersion("0.1.7", { baseVersion: "0.1.6" }).ok, true);
  assert.equal(validateTargetVersion("1.0.0", { baseVersion: "0.1.6" }).ok, true);
  assert.equal(validateTargetVersion("0.1.6", { baseVersion: "0.1.6" }).ok, false);
  assert.equal(validateTargetVersion("0.1.5", { baseVersion: "0.1.6" }).ok, false);
  assert.equal(validateTargetVersion("0.1.7", { baseVersion: "" }).ok, false);
  assert.equal(validateTargetVersion("0.1.7", { baseVersion: "invalid" }).ok, false);
  assert.equal(validateTargetVersion("0.1.07").ok, false);
  assert.equal(validateTargetVersion("0.1.7.1").ok, false);
  assert.equal(validateTargetVersion("0.1.7-beta.1").ok, false);
});

test("replaceTopChangelogVersion updates top heading and top-section internal deps without touching history or fences", () => {
  const md = [
    "# worker",
    "",
    "```md",
    "## 9.9.9",
    "```",
    "",
    "## 0.2.0",
    "",
    "### Patch Changes",
    "",
    "- Updated dependencies",
    "  - shared@0.2.0",
    "",
    "## 0.1.6",
    "",
    "### Patch Changes",
    "",
    "- Updated dependencies",
    "  - shared@0.1.6",
  ].join("\n");

  assert.equal(findTopChangelogVersion(md), "0.2.0");
  const { content, replaced } = replaceTopChangelogVersion(md, "0.2.0", "0.1.7");
  assert.equal(replaced, true);
  assert.equal(findTopChangelogVersion(content), "0.1.7");
  assert.ok(content.includes("## 0.1.7"));
  assert.ok(content.includes("  - shared@0.1.7"));
  assert.ok(content.includes("## 9.9.9"));
  assert.ok(content.includes("## 0.1.6"));
  assert.ok(content.includes("  - shared@0.1.6"));
  assert.ok(!content.includes("## 0.2.0"));
});

test("overrideReleaseVersion syncs all 4 fixed packages, lockfile, actor.json, and changelogs", () => {
  const dir = createFixtureRepo({ baseActorVersion: "0.1" });
  try {
    // 刚建好的 PR 分支为 0.2.0，actor.json 已被 sync-version.mjs 升到 0.2
    assert.equal(
      JSON.parse(readFileSync(path.join(dir, "apps/apify-crawler/.actor/actor.json"), "utf8")).version,
      "0.2",
    );

    // 1. 下调到 0.1.7（仍严格高于 main 的 0.1.6）：所有包同步，且 actor.json 恢复为 0.1 不虚增
    const res1 = overrideReleaseVersion({
      cwd: dir,
      targetVersion: "0.1.7",
      baseRef: "main",
      skipRemoteTagCheck: true,
      syncScriptPath: SYNC_SCRIPT,
    });
    assert.equal(res1.previousVersion, "0.2.0");
    assert.equal(res1.version, "0.1.7");
    assert.equal(res1.changed, true);

    for (const pkgFile of [
      "package.json",
      "apps/worker/package.json",
      "apps/web/package.json",
      "apps/apify-crawler/package.json",
      "packages/shared/package.json",
    ]) {
      assert.equal(JSON.parse(readFileSync(path.join(dir, pkgFile), "utf8")).version, "0.1.7");
    }
    const apifyLock = JSON.parse(readFileSync(path.join(dir, "apps/apify-crawler/package-lock.json"), "utf8"));
    assert.equal(apifyLock.version, "0.1.7");
    assert.equal(apifyLock.packages[""].version, "0.1.7");
    assert.equal(
      JSON.parse(readFileSync(path.join(dir, "apps/apify-crawler/.actor/actor.json"), "utf8")).version,
      "0.1",
    );

    const workerCl = readFileSync(path.join(dir, "apps/worker/CHANGELOG.md"), "utf8");
    assert.ok(workerCl.includes("## 0.1.7"));
    assert.ok(workerCl.includes("  - shared@0.1.7"));
    assert.ok(workerCl.includes("  - shared@0.1.6"));
    assert.ok(!workerCl.includes("## 0.2.0"));

    // 提交后重复执行同版本应为 no-op（忽略未跟踪无关文件）
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "chore(release): sync 0.1.7"]);
    writeFile(dir, "untracked.tmp", "noise\n");
    const resNoop = overrideReleaseVersion({
      cwd: dir,
      targetVersion: "0.1.7",
      baseRef: "main",
      skipRemoteTagCheck: true,
      syncScriptPath: SYNC_SCRIPT,
    });
    assert.equal(resNoop.changed, false);
    assert.deepEqual(resNoop.changedFiles, []);
    rmSync(path.join(dir, "untracked.tmp"), { force: true });

    // 2. 模拟维护者在 PR 中手动仅编辑 apps/web/package.json 到 1.2.0，不传 targetVersion 应自动同步全仓及 actor.json -> 1.2
    writeFile(dir, "apps/web/package.json", JSON.stringify({ name: "web", version: "1.2.0" }, null, 2) + "\n");
    git(dir, ["add", "apps/web/package.json"]);
    git(dir, ["commit", "-m", "chore: edit web version to 1.2.0"]);

    const res2 = overrideReleaseVersion({
      cwd: dir,
      baseRef: "main",
      skipRemoteTagCheck: true,
      syncScriptPath: SYNC_SCRIPT,
    });
    assert.equal(res2.previousVersion, "0.1.7");
    assert.equal(res2.version, "1.2.0");
    assert.equal(res2.changed, true);
    assert.equal(JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")).version, "1.2.0");
    assert.equal(JSON.parse(readFileSync(path.join(dir, "apps/worker/package.json"), "utf8")).version, "1.2.0");
    assert.equal(
      JSON.parse(readFileSync(path.join(dir, "apps/apify-crawler/.actor/actor.json"), "utf8")).version,
      "1.2",
    );
    assert.ok(readFileSync(path.join(dir, "apps/worker/CHANGELOG.md"), "utf8").includes("  - shared@1.2.0"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("overrideReleaseVersion rejects downgrades, conflicting package.json edits, and historical changelog versions", () => {
  const dir = createFixtureRepo({ baseActorVersion: "1.0" });
  try {
    assert.throws(
      () =>
        overrideReleaseVersion({
          cwd: dir,
          targetVersion: "0.1.6",
          baseRef: "main",
          skipRemoteTagCheck: true,
          syncScriptPath: SYNC_SCRIPT,
        }),
      /与基准分支当前版本相同/,
    );
    assert.throws(
      () =>
        overrideReleaseVersion({
          cwd: dir,
          targetVersion: "0.1.5",
          baseRef: "main",
          skipRemoteTagCheck: true,
          syncScriptPath: SYNC_SCRIPT,
        }),
      /低于基准分支当前版本/,
    );

    // 基准分支历史 CHANGELOG 已包含 0.9.9 时拒绝复用
    git(dir, ["checkout", "main"]);
    const baseCl = readFileSync(path.join(dir, "apps/web/CHANGELOG.md"), "utf8");
    writeFile(dir, "apps/web/CHANGELOG.md", `${baseCl}\n## 0.9.9\n\n- fix: historical\n`);
    git(dir, ["add", "apps/web/CHANGELOG.md"]);
    git(dir, ["commit", "-m", "docs: add historical 0.9.9"]);
    assert.ok(collectChangelogVersions(readFileSync(path.join(dir, "apps/web/CHANGELOG.md"), "utf8")).has("0.9.9"));

    git(dir, ["checkout", "changeset-release/main"]);
    assert.throws(
      () =>
        overrideReleaseVersion({
          cwd: dir,
          targetVersion: "0.9.9",
          baseRef: "main",
          skipRemoteTagCheck: true,
          syncScriptPath: SYNC_SCRIPT,
        }),
      /已存在于历史 CHANGELOG\.md 记录中/,
    );

    // PR 分支自身包含非顶部历史标题 0.8.8（即便基准分支没有）时也必须拒绝复用，防止产生重复标题
    const headWebCl = readFileSync(path.join(dir, "apps/web/CHANGELOG.md"), "utf8");
    writeFile(dir, "apps/web/CHANGELOG.md", `${headWebCl}\n## 0.8.8\n\n- fix: pr-only historical\n`);
    assert.throws(
      () =>
        overrideReleaseVersion({
          cwd: dir,
          targetVersion: "0.8.8",
          baseRef: "main",
          skipRemoteTagCheck: true,
          syncScriptPath: SYNC_SCRIPT,
        }),
      /已存在于历史 CHANGELOG\.md 记录中/,
    );
    writeFile(dir, "apps/web/CHANGELOG.md", headWebCl);

    // 缺失任一固定子包 CHANGELOG.md 时必须显式报错，不能静默跳过
    rmSync(path.join(dir, "packages/shared/CHANGELOG.md"));
    assert.throws(
      () =>
        overrideReleaseVersion({
          cwd: dir,
          targetVersion: "0.2.1",
          baseRef: "main",
          skipRemoteTagCheck: true,
          syncScriptPath: SYNC_SCRIPT,
        }),
      /缺少固定子包变更日志/,
    );
    git(dir, ["checkout", "--", "packages/shared/CHANGELOG.md"]);

    // 两个 package.json 被手工改成互不相同的新版本时应拒绝隐式同步
    writeFile(dir, "apps/web/package.json", JSON.stringify({ name: "web", version: "0.3.0" }, null, 2) + "\n");
    writeFile(dir, "apps/worker/package.json", JSON.stringify({ name: "worker", version: "0.4.0" }, null, 2) + "\n");
    assert.throws(
      () =>
        overrideReleaseVersion({
          cwd: dir,
          baseRef: "main",
          skipRemoteTagCheck: true,
          syncScriptPath: SYNC_SCRIPT,
        }),
      /冲突版本号/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
