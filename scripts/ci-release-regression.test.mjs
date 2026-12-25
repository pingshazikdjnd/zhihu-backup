/**
 * CI / Deploy / Release 流程安全回归测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8").replace(/\r\n/g, "\n");
}

/** 抽取 workflow 中某个 step 的 `run: |` 块（按缩进还原成可执行脚本，供真实 bash 行为验证） */
function extractYamlRunBlock(src, stepName) {
  const stepIdx = src.indexOf(`name: ${stepName}`);
  assert.ok(stepIdx >= 0, `workflow 中缺少步骤 ${stepName}`);
  const runIdx = src.indexOf("run: |", stepIdx);
  assert.ok(runIdx >= 0, `步骤 ${stepName} 缺少 run: | 块`);
  const lineStart = src.lastIndexOf("\n", runIdx) + 1;
  const lines = src.slice(lineStart).split("\n");
  const keyIndent = lines[0].search(/\S/);
  const body = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      body.push("");
      continue;
    }
    const indent = line.search(/\S/);
    if (indent <= keyIndent) break;
    body.push(line.slice(keyIndent + 2));
  }
  return body.join("\n");
}


test("[AUDIT-R5] CI/CD 发版阻断修复与 Node 22 / --yes 对齐", async () => {
  const syncVerSrc = read(".github/scripts/sync-version.mjs");
  const publishShSrc = read(".github/scripts/publish-release.sh");
  const deployYmlSrc = read(".github/workflows/deploy.yml");
  const ciYmlSrc = read(".github/workflows/ci.yml");
  const workerPkgJson = JSON.parse(read("apps/worker/package.json"));

  // 1) publish-release.sh 通过 release ID 删除 draft（全部残留草稿，含已发布同 tag 残留草稿），不再对 draft 调 gh release delete
  assert.match(
    publishShSrc,
    /\(\$matches \| map\(select\(\.draft == true\) \| \.id \| tostring\) \| join\(" "\)\) as \$draft_ids/
  );
  assert.match(publishShSrc, /"published:" \+ \$draft_ids/);
  assert.match(publishShSrc, /"draft:" \+ \$draft_ids/);
  assert.match(publishShSrc, /for draft_id in \$draft_ids; do/);
  assert.match(publishShSrc, /gh api -X DELETE "repos\/\{owner\}\/\{repo\}\/releases\/\$\{draft_id\}"/);
  assert.doesNotMatch(publishShSrc, /gh release delete/);

  // 2) CI 统一 Node 22；wrangler 3.x 的 d1 migrations apply 不支持 --yes（只有 d1 execute 支持），
  //    带 --yes 会直接报 Unknown argument，导致 smoke job 与 worker deploy 脚本失败
  assert.match(workerPkgJson.scripts.deploy, /wrangler d1 migrations apply zhihu-backup --remote && wrangler deploy/);
  const ciRunLines = ciYmlSrc.split("\n").filter(l => /^\s*run:/.test(l));
  assert.ok(
    ciRunLines.some(l => /wrangler d1 migrations apply zhihu-backup --local\s*$/.test(l)),
    "ci.yml 必须以不带 --yes 的方式应用本地迁移"
  );
  assert.ok(
    !ciRunLines.some(l => /d1 migrations apply.*--yes/.test(l)),
    "migrations apply 的 run 行不得带 --yes"
  );
  assert.doesNotMatch(workerPkgJson.scripts.deploy, /d1 migrations apply.*--yes/, "migrations apply 不得带 --yes");
  assert.doesNotMatch(ciYmlSrc, /node-version:\s*["']?20["']?/);
  const node22Matches = ciYmlSrc.match(/node-version:\s*["']?22["']?/g) || [];
  assert.equal(node22Matches.length, 2, "ci.yml 两个 job 都必须使用 Node 22");

  // 3) deploy.yml：手动触发仅限默认分支；tag 输入必须拒绝换行注入并通过严格单行版本校验
  assert.match(deployYmlSrc, /if:\s*steps\.cf-check\.outputs\.enabled == 'true' \|\| vars\.APIFY_DEPLOY == 'true'[\s\S]{0,80}actions\/setup-node@v4/);
  const tightenedIf =
    "if: startsWith(github.ref, 'refs/tags/v') || (github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch))";
  assert.equal(
    deployYmlSrc.split(tightenedIf).length - 1,
    2,
    "deploy 与 github-release 两个 job 的 if 都必须收紧为「v* tag 或默认分支手动触发」"
  );
  assert.doesNotMatch(
    deployYmlSrc,
    /if:\s*startsWith\(github\.ref, 'refs\/tags\/v'\) \|\| github\.event_name == 'workflow_dispatch'\s*$/m,
    "不得保留「任意分支手动触发都能跑生产」的宽松条件"
  );
  assert.match(deployYmlSrc, /inputs:\s*\n\s*tag:/);
  assert.match(deployYmlSrc, /name: Resolve target release tag[\s\S]{0,120}shell: bash/);
  assert.doesNotMatch(deployYmlSrc, /当前: \$TAG/, "错误提示不得回显原始 tag 输入");

  // 换行注入行为验证：抽出该 step 的 run 块，用真实 bash 跑合法/恶意输入
  const osMod = await import("node:os");
  const cpMod = await import("node:child_process");
  const tmpDir = fs.mkdtempSync(path.join(osMod.tmpdir(), "sync-ver-test-"));
  try {
    const runBlock = extractYamlRunBlock(deployYmlSrc, "Resolve target release tag");
    assert.match(runBlock, /TAG_RE=/, "必须用严格单行版本正则校验 tag");
    const bashAvailable = cpMod.spawnSync("bash", ["-c", "exit 0"], { encoding: "utf8" }).status === 0;
    if (bashAvailable) {
      const stepPath = path.join(tmpDir, "resolve-tag.sh");
      fs.writeFileSync(stepPath, runBlock, "utf8");
      const outFile = path.join(tmpDir, "gh-output.txt");
      const runStep = (tag, fullRef = "refs/heads/main", refName = "main") => {
        fs.writeFileSync(outFile, "", "utf8");
        const r = cpMod.spawnSync("bash", [stepPath], {
          encoding: "utf8",
          env: { ...process.env, INPUT_TAG: tag, REF_NAME: refName, FULL_REF: fullRef, GITHUB_OUTPUT: outFile }
        });
        return {
          status: r.status,
          output: fs.readFileSync(outFile, "utf8"),
          stdout: r.stdout || "",
          stderr: r.stderr || ""
        };
      };
      const lfInjected = runStep("v0.1.2\nref=refs/heads/evil");
      assert.notEqual(lfInjected.status, 0, "含 LF 的 tag 必须被拒绝");
      assert.equal(lfInjected.output, "", "被拒绝时不得向 GITHUB_OUTPUT 写入任何记录");
      assert.doesNotMatch(lfInjected.stdout + lfInjected.stderr, /refs\/heads\/evil/, "错误提示不得回显注入内容");
      const crInjected = runStep("v0.1.2\rref=refs/heads/evil");
      assert.notEqual(crInjected.status, 0, "含 CR 的 tag 必须被拒绝");
      assert.equal(crInjected.output, "");
      assert.doesNotMatch(crInjected.stdout + crInjected.stderr, /refs\/heads\/evil/, "CR 注入不得回显");
      const badInject = runStep("v0.1.2 --inject");
      assert.notEqual(badInject.status, 0, "带空格/额外参数必须被拒绝");
      assert.doesNotMatch(badInject.stdout + badInject.stderr, /--inject/, "格式错误输入不得回显");
      assert.notEqual(runStep("main").status, 0, "非 v 开头语义化版本必须被拒绝");
      const okTag = runStep("v0.1.2");
      assert.equal(okTag.status, 0, `合法 tag 应通过: ${okTag.stderr}`);
      assert.match(okTag.output, /tag=v0\.1\.2/);
      assert.match(okTag.output, /ref=refs\/tags\/v0\.1\.2/);
      const buildMetaTag = runStep("v0.1.2+build.7");
      assert.equal(buildMetaTag.status, 0, `含 SemVer build metadata 的 tag 应通过: ${buildMetaTag.stderr}`);
      assert.match(buildMetaTag.output, /tag=v0\.1\.2\+build\.7/);
      const tagPush = runStep("", "refs/tags/v0.1.5", "v0.1.5");
      assert.equal(tagPush.status, 0, "tag push 应沿用 ref_name");
      assert.match(tagPush.output, /ref=refs\/tags\/v0\.1\.5/);
    }

    // 4) sync-version.mjs：缺少 apps/apify-crawler/package-lock.json 必须 fail-fast（Dockerfile 强依赖）
    assert.doesNotMatch(syncVerSrc, /skipping lockfile version sync/);
    fs.mkdirSync(path.join(tmpDir, "apps", "worker"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "apps", "apify-crawler", ".actor"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "root", version: "0.0.1" }, null, 2));
    fs.writeFileSync(path.join(tmpDir, "apps", "worker", "package.json"), JSON.stringify({ name: "worker", version: "1.2.3" }, null, 2));
    fs.writeFileSync(path.join(tmpDir, "apps", "apify-crawler", ".actor", "actor.json"), JSON.stringify({ name: "a", version: "1.0" }, null, 2));
    const scriptCopy = path.join(tmpDir, "sync-version.mjs");
    fs.writeFileSync(scriptCopy, syncVerSrc, "utf8");
    const missingLock = cpMod.spawnSync(process.execPath, [scriptCopy], { cwd: tmpDir, encoding: "utf8" });
    assert.notEqual(missingLock.status, 0, "缺少 package-lock.json 时 sync-version 必须非零退出");
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(tmpDir, "package.json"), "utf8")).version,
      "0.0.1",
      "fail-fast 时不得提前改写根 package.json"
    );
    assert.match(missingLock.stderr, /package-lock\.json/);
    assert.match(missingLock.stderr, /npm --prefix apps\/apify-crawler install --package-lock-only/);
    // 补齐锁文件后应正常同步版本
    fs.writeFileSync(
      path.join(tmpDir, "apps", "apify-crawler", "package-lock.json"),
      JSON.stringify({ name: "c", version: "0.0.1", packages: { "": { version: "0.0.1" } } }, null, 2)
    );
    const withLock = cpMod.spawnSync(process.execPath, [scriptCopy], { cwd: tmpDir, encoding: "utf8" });
    assert.equal(withLock.status, 0, `补齐锁文件后应正常退出: ${withLock.stderr}`);
    const syncedLock = JSON.parse(fs.readFileSync(path.join(tmpDir, "apps", "apify-crawler", "package-lock.json"), "utf8"));
    assert.equal(syncedLock.version, "1.2.3");
    assert.equal(syncedLock.packages[""].version, "1.2.3");
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, "package.json"), "utf8")).version, "1.2.3");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("[AUDIT-R5D] deploy.yml 历史 tag 跳过固定分支 Pages Hook", async () => {
  // 2) deploy.yml：Pages Hook 固定构建默认分支，历史 tag 必须跳过；读不到默认分支 SHA 时 fail-closed
  const deployYmlSrc = read(".github/workflows/deploy.yml");
  assert.match(deployYmlSrc, /DEFAULT_BRANCH: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  assert.match(
    deployYmlSrc,
    /name: Trigger Cloudflare Pages deploy hook\s*\n\s*shell: bash/,
    "该步骤必须显式指定 shell: bash"
  );
  const runBlock = extractYamlRunBlock(deployYmlSrc, "Trigger Cloudflare Pages deploy hook");
  assert.match(runBlock, /TARGET_SHA="\$\(git rev-parse HEAD\)"/);
  assert.match(
    runBlock,
    /if ! DEFAULT_OUTPUT="\$\(git ls-remote origin "refs\/heads\/\$\{DEFAULT_BRANCH\}"\)"; then/,
    "必须先保存 ls-remote 输出并检查其退出状态"
  );
  assert.match(runBlock, /DEFAULT_SHA="\$\(printf '%s\\n' "\$DEFAULT_OUTPUT" \| awk 'NR==1 \{print \$1\}'\)"/);
  assert.match(runBlock, /if \[ -z "\$DEFAULT_SHA" \]; then/);
  assert.match(runBlock, /if \[ "\$TARGET_SHA" != "\$DEFAULT_SHA" \]; then/);
  assert.doesNotMatch(runBlock, /if \[ -n "\$DEFAULT_SHA" \] &&/, "不得保留 fail-open 的旧写法");

  // 文档必须说明：跳过 Hook 只阻止触发新构建，不会切换当前线上 Pages
  const releasingSrc = read("docs/RELEASING.md");
  assert.match(releasingSrc, /不会切换当前线上 Pages/);
  assert.match(releasingSrc, /手动执行 \*\*Rollback\*\*/);

  const osMod = await import("node:os");
  const cpMod = await import("node:child_process");
  const bashAvailable = cpMod.spawnSync("bash", ["-c", "exit 0"], { encoding: "utf8" }).status === 0;
  if (!bashAvailable) return;

  const tmpDir = fs.mkdtempSync(path.join(osMod.tmpdir(), "pages-hook-test-"));
  try {
    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const curlLog = path.join(tmpDir, "curl.log").replace(/\\/g, "/");
    fs.writeFileSync(
      path.join(binDir, "git"),
      [
        "#!/usr/bin/env bash",
        'if [ "$1" = "rev-parse" ]; then echo "$FAKE_TARGET_SHA"; exit 0; fi',
        'if [ "$1" = "ls-remote" ]; then',
        '  if [ -n "$FAKE_LS_REMOTE_FAIL" ]; then echo "fatal: could not read from remote repository" >&2; exit 128; fi',
        '  if [ -n "$FAKE_LS_REMOTE_EMPTY" ]; then exit 0; fi',
        '  echo "$FAKE_DEFAULT_SHA  refs/heads/main"; exit 0;',
        "fi",
        "exit 0"
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(binDir, "curl"),
      ["#!/usr/bin/env bash", `echo "$@" >> "${curlLog}"`, "exit 0"].join("\n"),
      { encoding: "utf8", mode: 0o755 }
    );
    const stepPath = path.join(tmpDir, "pages-hook.sh");
    fs.writeFileSync(stepPath, runBlock, "utf8");

    const env = {
      ...process.env,
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
      CF_PAGES_DEPLOY_HOOK: "https://pages.example/hook",
      DEFAULT_BRANCH: "main"
    };
    // 替身是否生效（Windows 下 PATH 替身可能不可用）：不生效就跳过行为断言
    const probe = cpMod.spawnSync("bash", ["-c", "git rev-parse HEAD"], {
      encoding: "utf8",
      env: { ...env, FAKE_TARGET_SHA: "probe-sha", FAKE_DEFAULT_SHA: "probe-sha" }
    });
    if ((probe.stdout || "").trim() !== "probe-sha") return;

    const runStep = (targetSha, defaultSha, extraEnv = {}) => {
      fs.writeFileSync(curlLog, "", "utf8");
      const r = cpMod.spawnSync("bash", [stepPath], {
        encoding: "utf8",
        env: { ...env, FAKE_TARGET_SHA: targetSha, FAKE_DEFAULT_SHA: defaultSha, ...extraEnv }
      });
      return {
        status: r.status,
        stdout: r.stdout || "",
        curlCalls: fs.readFileSync(curlLog, "utf8").trim()
      };
    };

    const mismatch = runStep("aaaa111", "bbbb222");
    assert.equal(mismatch.status, 0, "不一致时必须 exit 0，不阻塞发版");
    assert.match(mismatch.stdout, /::warning::目标 tag 指向的提交与默认分支最新提交不一致/);
    assert.match(mismatch.stdout, /不会切换当前线上 Pages/);
    assert.match(mismatch.stdout, /Rollback/);
    assert.equal(mismatch.curlCalls, "", "不一致时绝不得触发固定分支 Hook");

    // fail-closed：ls-remote 失败（网络/鉴权抖动）时同样跳过，绝不能触发默认分支构建
    const lsRemoteFailed = runStep("aaaa111", "bbbb222", { FAKE_LS_REMOTE_FAIL: "1" });
    assert.equal(lsRemoteFailed.status, 0, "读不到默认分支时必须 exit 0，不阻塞发版");
    assert.match(lsRemoteFailed.stdout, /::warning::无法读取默认分支最新提交/);
    assert.equal(lsRemoteFailed.curlCalls, "", "ls-remote 失败时绝不得触发固定分支 Hook");

    // fail-closed：ls-remote 成功但没有任何匹配 ref（空输出）时同样跳过
    const lsRemoteEmpty = runStep("aaaa111", "bbbb222", { FAKE_LS_REMOTE_EMPTY: "1" });
    assert.equal(lsRemoteEmpty.status, 0);
    assert.match(lsRemoteEmpty.stdout, /::warning::无法解析默认分支最新提交/);
    assert.equal(lsRemoteEmpty.curlCalls, "", "解析不出默认分支 SHA 时绝不得触发固定分支 Hook");

    const same = runStep("bbbb222", "bbbb222");
    assert.equal(same.status, 0);
    assert.match(same.curlCalls, /https:\/\/pages\.example\/hook/, "一致时照常触发 Hook");

    // 未配置 Hook：仍只提示并跳过
    fs.writeFileSync(curlLog, "", "utf8");
    const noHook = cpMod.spawnSync("bash", [stepPath], {
      encoding: "utf8",
      env: { ...env, CF_PAGES_DEPLOY_HOOK: "", FAKE_TARGET_SHA: "aaaa111", FAKE_DEFAULT_SHA: "bbbb222" }
    });
    assert.equal(noHook.status, 0);
    assert.match(noHook.stdout || "", /未配置 CF_PAGES_DEPLOY_HOOK/);
    assert.equal(fs.readFileSync(curlLog, "utf8").trim(), "");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("[AUDIT-R9-5] publish-release.sh：同 tag 多个残留草稿必须全部删除后再发布", async () => {
  const sh = fs.readFileSync(path.join(ROOT, ".github", "scripts", "publish-release.sh"), "utf8").replace(/\r\n/g, "\n");

  // 1) 源码契约：lookup_state 返回全部草稿 ID（含 published:* 与 draft:*），主循环逐个删除
  assert.match(
    sh,
    /\(\$matches \| map\(select\(\.draft == true\) \| \.id \| tostring\) \| join\(" "\)\) as \$draft_ids/
  );
  assert.match(sh, /draft_ids=\$\{state#published:\}/);
  assert.match(sh, /draft_ids=\$\{state#draft:\}/);
  assert.match(sh, /for draft_id in \$draft_ids; do/);

  // 2) 行为：真实执行 draft:* 分支，fake gh 记录 DELETE 次数
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-r9-release-"));
  try {
    const logFile = path.join(dir, "gh-calls.log");
    const fakeGh = path.join(dir, "gh");
    fs.writeFileSync(
      fakeGh,
      `#!/usr/bin/env sh\nprintf '%s\\n' "$*" >> "${logFile.replace(/\\/g, "/")}"\nexit 0\n`,
      { mode: 0o755 }
    );
    const branchStart = sh.indexOf("    draft:*)");
    const bodyStart = sh.indexOf("\n", branchStart) + 1;
    const branchEnd = sh.indexOf("      ;;", bodyStart);
    assert.ok(branchStart > 0 && branchEnd > bodyStart, "应能定位 draft:* 分支");
    // 只取分支体：case 标签本身在 case 语句之外是语法错误
    const branchSrc = sh.slice(bodyStart, branchEnd);
    const script = `state="draft:111 222"\ntag="v1.2.3"\n${branchSrc}\n`;
    const scriptFile = path.join(dir, "run.sh");
    fs.writeFileSync(scriptFile, script, "utf8");

    const { spawnSync } = await import("node:child_process");
    const shAvailable = spawnSync("sh", ["-c", "exit 0"], { encoding: "utf8" }).status === 0;
    if (!shAvailable) return;
    const res = spawnSync("sh", [scriptFile], {
      env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH || ""}` },
      encoding: "utf8"
    });
    assert.equal(res.status, 0, `draft 分支必须成功执行：${res.stderr || ""}`);
    const calls = fs.readFileSync(logFile, "utf8").trim().split("\n");
    assert.deepEqual(
      calls,
      [
        "api -X DELETE repos/{owner}/{repo}/releases/111",
        "api -X DELETE repos/{owner}/{repo}/releases/222"
      ],
      "两个残留草稿必须都被删除"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[CI] ci.yml 自动发现全部 scripts/*-regression.test.mjs", () => {
  const ciYml = read(".github/workflows/ci.yml");
  assert.match(ciYml, /run:\s*node --test scripts\/\*-regression\.test\.mjs/);
});
