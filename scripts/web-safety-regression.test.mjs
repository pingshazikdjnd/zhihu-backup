/**
 * Web 请求竞态 / 凭据边界 / Pages 安全头回归测试（纯静态 + vm 隔离 + worker 单测）
 *
 * 不启动 vite / worker / 浏览器，不 import 任何会执行副作用的页面组件；
 * api.ts 中的纯辅助函数通过源码提取后在 vm 里执行，页面只做源码约束断言。
 * _worker.js 无顶层副作用，用假的 ASSETS/API binding 直接调用 fetch 验证响应头。
 * 这些测试不能证明真实浏览器 UI 已通过，只覆盖可静态/纯逻辑验证的部分。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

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

/** 从 TS 源码中提取函数体（函数体本身必须是纯 JS，不含类型注解） */
function extractFunctionBody(src, name) {
  const header = new RegExp(`function\\s+${name}\\s*\\(([^)]*)\\)`).exec(src);
  assert.ok(header, `源码中缺少函数 ${name}`);
  const params = header[1]
    .split(",")
    .map(part => part.trim().split(":")[0].replace(/\?$/, "").trim())
    .filter(Boolean);
  const braceStart = src.indexOf("{", header.index + header[0].length);
  assert.ok(braceStart >= 0, `函数 ${name} 缺少函数体`);
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(end >= 0, `函数 ${name} 函数体未闭合`);
  return { params, body: src.slice(braceStart + 1, end) };
}

function loadFunctions(src, names, sandbox, prelude = "") {
  const declarations = names.map(name => {
    const { params, body } = extractFunctionBody(src, name);
    return `function ${name}(${params.join(", ")}) {${body}}`;
  });
  const context = vm.createContext(sandbox);
  vm.runInContext(
    [prelude, ...declarations, `globalThis.__fns = { ${names.join(", ")} };`].filter(Boolean).join("\n"),
    context
  );
  return sandbox.__fns;
}

const apiSrc = read("apps/web/src/lib/api.ts");
const aiAssessSrc = read("apps/web/src/lib/ai-assess.ts");
const contentsSrc = read("apps/web/src/pages/ContentsPage.tsx");
const questionsSrc = read("apps/web/src/pages/QuestionsPage.tsx");
const followingSrc = read("apps/web/src/pages/FollowingPage.tsx");
const recommendSrc = read("apps/web/src/pages/RecommendPage.tsx");
const collectionSrc = read("apps/web/src/pages/CollectionDetailPage.tsx");
const workerSrc = read("apps/web/public/_worker.js");
const indexHtml = read("apps/web/index.html");

// ---------------------------------------------------------------------------
// api.ts：同源口令边界 + URL 解析
// ---------------------------------------------------------------------------
test("api.ts：自动口令只对同源目标生效，跨源永不自动外发", () => {
  assert.match(
    apiSrc,
    /!headers\.has\("authorization"\)[\s\S]{0,220}isSameOriginRequest\(path, API_BASE, requestOrigin\)/,
    "自动附带 Authorization 必须同时满足调用方未传凭据且 isSameOriginRequest 为真"
  );
  assert.match(apiSrc, /const token = resolveWriteToken\(\);/, "同源分支内才读取 localStorage 口令");
  assert.doesNotMatch(apiSrc, /headers\.delete\("authorization"\)/i, "不得删除调用方显式传入的凭据");

  const fns = loadFunctions(apiSrc, ["joinApiBase", "resolveRequestUrl", "isSameOriginRequest"], { URL });
  const origin = "https://pages.example";
  assert.equal(fns.isSameOriginRequest("/api/contents?page=1", "", origin), true);
  assert.equal(fns.isSameOriginRequest("/api/contents", origin, origin), true);
  assert.equal(fns.isSameOriginRequest("/api/contents", "https://api.example.com", origin), false);
  assert.equal(fns.isSameOriginRequest("/api/contents", "https://api.example.com/", origin), false);
  assert.equal(fns.isSameOriginRequest("//api.example.com/x", "", origin), false);
  assert.equal(fns.isSameOriginRequest("/api/contents", "", "null"), false, "不可解析 origin 时不得发口令");
  assert.equal(fns.isSameOriginRequest("/api/contents", "https://[", origin), false);
});

test("api.ts：new URL 合并保留相对路径、末尾斜杠与查询参数", () => {
  const fns = loadFunctions(apiSrc, ["joinApiBase", "resolveRequestUrl"], { URL });
  const origin = "https://pages.example";
  assert.equal(fns.resolveRequestUrl("/api/contents?page=1&sort=time", "", origin), `${origin}/api/contents?page=1&sort=time`);
  assert.equal(fns.resolveRequestUrl("/api/x/", "https://api.example.com/", origin), "https://api.example.com/api/x/");
  assert.equal(fns.resolveRequestUrl("/api/x?q=a%20b", "https://api.example.com/base", origin), "https://api.example.com/base/api/x?q=a%20b");
  assert.equal(fns.resolveRequestUrl("api/items?page=1", "https://api.example.com/v1/", origin), "https://api.example.com/v1/api/items?page=1");
  assert.equal(fns.joinApiBase("/", "/api/images/a.png"), "/api/images/a.png");
  assert.equal(fns.resolveRequestUrl("/api/x", "", undefined), "/api/x", "无 window 时保留历史相对拼接");
});

function makeAbortHarness() {
  const timers = [];
  const cleared = [];
  const fakeAbortSignal = function () {};
  const sandbox = {
    URL,
    AbortController,
    AbortSignal: fakeAbortSignal,
    setTimeout: (fn, ms) => {
      const id = timers.length + 1;
      timers.push({ id, fn, ms });
      return id;
    },
    clearTimeout: id => {
      cleared.push(id);
    }
  };
  const fns = loadFunctions(
    apiSrc,
    ["createTimeoutAbort", "createRequestAbort"],
    sandbox,
    "const REQUEST_TIMEOUT_MS = 30000;\nconst ABORT_SIGNAL_STATICS = AbortSignal;"
  );
  return { fns, timers, cleared };
}

test("api.ts：30 秒超时降级会 clearTimeout，超时能中止请求", () => {
  const h = makeAbortHarness();
  const abort = h.fns.createRequestAbort(undefined);
  assert.equal(h.timers.length, 1, "无 AbortSignal.timeout 时应设置降级定时器");
  assert.equal(h.timers[0].ms, 30000);
  assert.equal(abort.signal.aborted, false);
  h.timers[0].fn();
  assert.equal(abort.signal.aborted, true, "30 秒后必须中止请求");
  abort.cleanup();
  assert.deepEqual(h.cleared, [h.timers[0].id], "请求结束必须清理定时器");
});

test("api.ts：options.signal 与超时信号都会生效，cleanup 移除监听器", () => {
  const h = makeAbortHarness();
  const external = new AbortController();
  const abort = h.fns.createRequestAbort(external.signal);
  assert.equal(abort.signal.aborted, false);
  external.abort();
  assert.equal(abort.signal.aborted, true, "调用方 signal 必须能中止组合信号");
  abort.cleanup();
  assert.deepEqual(h.cleared, [h.timers[0].id]);

  const h2 = makeAbortHarness();
  const external2 = new AbortController();
  const abort2 = h2.fns.createRequestAbort(external2.signal);
  abort2.cleanup();
  external2.abort();
  assert.equal(abort2.signal.aborted, false, "cleanup 后必须移除监听器，旧 signal 不再影响请求");
});

test("api.ts：优先使用 AbortSignal.any 组合两个 signal", () => {
  const anyCalls = [];
  let timeoutMs = 0;
  const fakeTimeout = { aborted: false };
  const fakeCombined = { aborted: false };
  const fakeAbortSignal = function () {};
  fakeAbortSignal.timeout = ms => {
    timeoutMs = ms;
    return fakeTimeout;
  };
  fakeAbortSignal.any = signals => {
    anyCalls.push(signals);
    return fakeCombined;
  };
  const fns = loadFunctions(
    apiSrc,
    ["createTimeoutAbort", "createRequestAbort"],
    { URL, AbortSignal: fakeAbortSignal },
    "const REQUEST_TIMEOUT_MS = 30000;\nconst ABORT_SIGNAL_STATICS = AbortSignal;"
  );
  const external = { aborted: false };
  const result = fns.createRequestAbort(external);
  assert.equal(timeoutMs, 30000);
  assert.equal(anyCalls.length, 1);
  assert.equal(anyCalls[0][0], external);
  assert.equal(anyCalls[0][1], fakeTimeout);
  assert.equal(result.signal, fakeCombined);
  result.cleanup();
});

test("api.ts：fetch 使用统一 URL 解析与组合 signal，并在 finally 清理", () => {
  assert.match(apiSrc, /fetch\(resolveRequestUrl\(path, API_BASE, requestOrigin\)/);
  assert.match(apiSrc, /signal: abort\.signal/);
  assert.match(apiSrc, /finally \{[\s\S]{0,160}abort\.cleanup\(\)/);
  assert.doesNotMatch(apiSrc, /options\?\.signal \?\? timeoutSignal\(\)/, "不得再用只取其一的旧逻辑");
});

// ---------------------------------------------------------------------------
// ContentsPage：双列表竞态 / 排序缓存 / 搜索与列表 loading 隔离
// ---------------------------------------------------------------------------
test("ContentsPage：answers/upvotes 独立序号且校验当前 tab", () => {
  assert.match(contentsSrc, /const answersReqRef = useRef\(0\)/);
  assert.match(contentsSrc, /const upvotesReqRef = useRef\(0\)/);
  assert.match(contentsSrc, /const activeTabRef = useRef</);
  assert.match(contentsSrc, /const seq = \+\+answersReqRef\.current/);
  assert.match(contentsSrc, /const seq = \+\+upvotesReqRef\.current/);
  assert.match(
    contentsSrc,
    /seq === ref\.current && activeTabRef\.current === tab/,
    "旧请求必须同时校验序号与当前 tab"
  );
  assert.match(contentsSrc, /answersReqRef\.current\+\+[\s\S]{0,80}upvotesReqRef\.current\+\+/, "切 tab / 换排序要作废两个列表的旧请求");
});

test("ContentsPage：排序切换同时失效两个 tab 的缓存并复位页码", () => {
  assert.match(contentsSrc, /contentsStore\.answersData = \[\]/);
  assert.match(contentsSrc, /contentsStore\.upvotesData = \[\]/);
  assert.match(contentsSrc, /contentsStore\.answersPage = 1/);
  assert.match(contentsSrc, /contentsStore\.upvotesPage = 1/);
  assert.match(contentsSrc, /setAnswersData\(\[\]\)[\s\S]{0,120}setUpvotesData\(\[\]\)/);
  assert.match(contentsSrc, /fetchAnswers\(1, nextSort\)[\s\S]{0,80}else \{[\s\S]{0,40}fetchUpvotes\(1, nextSort\)/);
});

test("ContentsPage：搜索与列表 loading 拆分，搜索输入不触发列表请求", () => {
  assert.match(contentsSrc, /const \[listLoading, setListLoading\] = useState\(false\)/);
  assert.match(contentsSrc, /const \[searchLoading, setSearchLoading\] = useState\(false\)/);
  assert.match(contentsSrc, /setSearchLoading\(true\)/);
  assert.match(contentsSrc, /if \(seq === searchSeqRef\.current\) setSearchLoading\(false\)/);
  assert.doesNotMatch(contentsSrc, /setIsLoading/);
  assert.match(contentsSrc, /\}, 300\);/, "搜索防抖语义保持不变");
  assert.match(
    contentsSrc,
    /if \(activeTab === "answers" && answersData\.length === 0\) fetchAnswers\(1\)[\s\S]{0,160}\}, \[activeTab\]\);/,
    "列表首载只依赖 activeTab，不能被 keyword 误触"
  );
});

test("ContentsPage：IntersectionObserver 用 inFlight 防同页重复请求，卸载断开", () => {
  assert.match(contentsSrc, /const inFlightRef = useRef<string \| null>\(null\)/);
  assert.match(contentsSrc, /const requestKey = \(tab: "answers" \| "upvotes", page: number, sort: "time" \| "vote"\)/);
  assert.match(contentsSrc, /inFlightRef\.current === requestKey\("answers", nextPage, sortBy\)/);
  assert.match(contentsSrc, /inFlightRef\.current === requestKey\("upvotes", nextPage, sortBy\)/);
  assert.match(contentsSrc, /if \(!node\) \{[\s\S]{0,120}observer\.current\?\.disconnect\(\)/);
});

test("ContentsPage：统一搜索态、防抖托管、排序清空与跨模式守卫隔离", () => {
  // 1) 统一 inSearch 驱动 currentItems、loadingVisible、空态及普通列表错误横幅隔离
  assert.match(contentsSrc, /const inSearch = keyword\.trim\(\) !== "" \|\| searchResults !== null;/);
  assert.match(
    contentsSrc,
    /const currentItems = inSearch \? \(searchResults \?\? \[\]\) : \(activeTab === "answers" \? answersData : upvotesData\);/
  );
  assert.match(contentsSrc, /const loadingVisible = inSearch \? searchLoading : listLoading;/);
  assert.match(contentsSrc, /\{!inSearch && error && \(/);
  assert.match(
    contentsSrc,
    /\{inSearch[\s\S]{0,120}!loadingVisible && !searchError && searchResults !== null && searchResults\.length === 0[\s\S]{0,160}: !loadingVisible && !error && sortedItems\.length === 0/
  );

  // 2) 初始加载 useEffect([activeTab]) 跳过非空 keyword
  assert.match(
    contentsSrc,
    /useEffect\(\(\) => \{\s*if \(keyword\.trim\(\)\) return;\s*if \(inFlightRef\.current\) return;[\s\S]{0,160}\}, \[activeTab\]\);/
  );

  // 3) searchTimerRef / clearSearchTimer 托管防抖清理
  assert.match(contentsSrc, /const searchTimerRef = useRef<ReturnType<typeof setTimeout> \| null>\(null\);/);
  assert.match(contentsSrc, /const clearSearchTimer = useCallback\(\(\) => \{[\s\S]{0,160}clearTimeout\(searchTimerRef\.current\)/);
  assert.match(contentsSrc, /const fetchSearch = useCallback\(async[\s\S]{0,120}clearSearchTimer\(\);/);
  assert.match(contentsSrc, /const handleTabChange =[\s\S]{0,120}if \(inSearch\) \{\s*clearSearchTimer\(\);/);
  assert.match(contentsSrc, /searchTimerRef\.current = setTimeout\(\(\) => \{\s*searchTimerRef\.current = null;\s*fetchSearch\(kw, 1, sortByRef\.current\);\s*\}, 300\);\s*return clearSearchTimer;/);
  assert.match(contentsSrc, /useEffect\(\(\) => \(\) => \{\s*clearSearchTimer\(\);\s*searchSeqRef\.current\+\+;\s*\}, \[clearSearchTimer\]\);/);

  // 4) lastElementRef 按搜索态/列表态隔离 loading 与 error 守卫，清空关键词过渡帧不穿透到普通列表翻页
  assert.match(contentsSrc, /const activeKw = keyword\.trim\(\);/);
  assert.match(
    contentsSrc,
    /const blocked = inSearch\s*\?\s*\(!activeKw \|\| searchLoading \|\| Boolean\(searchError\)\)\s*:\s*\(listLoading \|\| Boolean\(error\)\);/
  );
  assert.match(contentsSrc, /if \(blocked\) return;/);
  assert.match(contentsSrc, /if \(!entries\[0\]\?\.isIntersecting \|\| blocked\) return;/);
  assert.match(
    contentsSrc,
    /if \(inSearch\) \{\s*if \(activeKw && searchResults !== null && hasMoreSearch\) \{\s*fetchSearch\(activeKw, searchPage \+ 1, sortBy\);\s*\}\s*return;\s*\}/
  );
  assert.match(contentsSrc, /\}, \[inSearch, listLoading, searchLoading, error, searchError,/);

  // 5) handleSortChange 搜索分支同步清空 searchResults 与 searchTotal，第 1 页失败同步复位页码与总数
  assert.match(
    contentsSrc,
    /if \(kw\) \{[\s\S]{0,160}setSearchResults\(null\);[\s\S]{0,100}setSearchTotal\(0\);[\s\S]{0,60}fetchSearch\(kw, 1, nextSort\);/
  );
  assert.match(
    contentsSrc,
    /if \(page === 1\) \{[\s\S]{0,120}setSearchResults\(null\);[\s\S]{0,80}setSearchPage\(1\);[\s\S]{0,80}setSearchTotal\(0\);/
  );
});

// ---------------------------------------------------------------------------
// QuestionsPage：列表序号 / 卸载守卫
// ---------------------------------------------------------------------------
test("QuestionsPage：列表回包写 rows/page/total/store 前校验请求序号与卸载状态", () => {
  assert.match(questionsSrc, /const reqIdRef = useRef\(0\)/);
  assert.match(questionsSrc, /const aliveRef = useRef\(true\)/);
  assert.match(questionsSrc, /const seq = \+\+reqIdRef\.current/);
  assert.match(questionsSrc, /if \(!aliveRef\.current \|\| seq !== reqIdRef\.current\) return/);
  assert.match(questionsSrc, /aliveRef\.current = false;[\s\S]{0,80}reqIdRef\.current\+\+/, "卸载时必须作废在途请求");
  assert.match(questionsSrc, /questionsStore\.list = next/);
  assert.match(questionsSrc, /questionsStore\.page = p/);
  assert.match(questionsSrc, /questionsStore\.total = res\.total/);
  assert.match(questionsSrc, /if \(aliveRef\.current && seq === reqIdRef\.current\) setIsLoading\(false\)/);
  // 详情页已有的 alive 保护不能被删除
  assert.match(questionsSrc, /let alive = true;[\s\S]{0,600}if \(!alive\) return/);
});

// ---------------------------------------------------------------------------
// FollowingPage：详情加载错误/重试/竞态
// ---------------------------------------------------------------------------
test("FollowingPage：loadDetail 有 catch/loadError/重试，网络失败不再显示未找到", () => {
  assert.match(followingSrc, /const \[loadError, setLoadError\] = useState\(""\)/);
  assert.match(followingSrc, /const seq = \+\+seqRef\.current/);
  assert.match(followingSrc, /const requestToken = urlToken/);
  assert.match(followingSrc, /requestToken !== urlTokenRef\.current/);
  assert.match(followingSrc, /setLoadError\(e\?\.message \|\| "加载答主详情失败"\)/);
  assert.match(
    followingSrc,
    /if \(!res\?\.user\) \{[\s\S]{0,200}setLoadError\("未找到该答主"\)/,
    "只有接口明确无 user 才提示未找到"
  );
  assert.match(followingSrc, /if \(seq === seqRef\.current && requestToken === urlTokenRef\.current\) setLoading\(false\)/);
  assert.match(followingSrc, /onClick=\{\(\) => loadDetail\(onlyRisk\)\}/, "错误态需要重试按钮");
  assert.match(followingSrc, /finally \{[\s\S]{0,80}setLoading\(false\)/, "详情请求必须有 finally 收尾");
});

test("FollowingPage：onlyRisk 旧响应不覆盖，刷新失败由 loadDetail 自己展示", () => {
  const start = followingSrc.indexOf("const loadDetail = async");
  const end = followingSrc.indexOf("useEffect(() => {\n    loadDetail(onlyRisk);");
  assert.ok(start >= 0 && end > start, "未找到 loadDetail 代码块");
  const block = followingSrc.slice(start, end);
  assert.match(block, /seq !== seqRef\.current \|\| requestToken !== urlTokenRef\.current/);
  assert.match(block, /setLoadError/);
  assert.ok(!/\bthrow\b/.test(block), "loadDetail 必须自行吞掉刷新错误，避免 toggleFullMode 重复弹窗");
  assert.match(followingSrc, /await loadDetail\(onlyRisk\)/);
  assert.doesNotMatch(followingSrc, /alert\(`切换失败: \$\{e\?\.message \|\| e\}`\)[\s\S]{0,40}loadDetail/);
});

// ---------------------------------------------------------------------------
// RecommendPage：找相似错误与并行 loading
// ---------------------------------------------------------------------------
test("RecommendPage：handleFindSimilar 有 catch/独立错误态/每 pk 序号", () => {
  assert.match(recommendSrc, /const \[similarError, setSimilarError\] = useState<Record<string, string>>\(\{\}\)/);
  assert.match(recommendSrc, /const similarSeqRef = useRef<Record<string, number>>\(\{\}\)/);
  assert.match(recommendSrc, /const seq = \(similarSeqRef\.current\[pk\] \|\| 0\) \+ 1/);
  assert.match(recommendSrc, /catch \(err: any\) \{[\s\S]{0,200}setSimilarError/);
  assert.match(recommendSrc, /similarSeqRef\.current\[pk\] !== seq/);
  assert.match(recommendSrc, /prev === pk \? null : prev/, "finally 只能清当前 pk 的 loading");
  assert.match(
    recommendSrc,
    /recommendStore\.similarCache\[pk\] = res\.data \|\| \[\];\s*\n\s*setSimilarMap\(prev => \(\{ \.\.\.prev, \[pk\]: res\.data \|\| \[\] \}\)\);/,
    "store 写入必须在 updater 之外（updater 保持纯函数，StrictMode 双调用不重复写 store）"
  );
  assert.match(recommendSrc, /similarError\[item\.pk\]/, "错误需要在页内可见");
});

// ---------------------------------------------------------------------------
// CollectionDetailPage：id 切换 / alive / store 闭包
// ---------------------------------------------------------------------------
test("CollectionDetailPage：id 变化按 key 重建，请求带 alive 且只写闭包 id", () => {
  assert.match(collectionSrc, /<CollectionDetail key=\{id\} id=\{id\} \/>/);
  assert.match(collectionSrc, /function CollectionDetail\(\{ id \}: \{ id: string \}\)/);
  assert.match(collectionSrc, /let alive = true/);
  assert.match(collectionSrc, /if \(!alive\) return/g);
  assert.match(collectionSrc, /\}, \[id, retryKey\]\);/);
  assert.doesNotMatch(collectionSrc, /\[id, detail, retryKey\]/, "effect 不能再依赖 detail，否则 B 无法加载");
  assert.match(collectionSrc, /collectionsStore\[id\] = \{ data, scrollPosition: 0, visibleCount: 50 \}/);
  assert.match(collectionSrc, /setDetail\(null\)/, "切换收藏夹时必须先清掉旧 detail");
  assert.match(collectionSrc, /detail\?\.activeCount/, "优先展示后端聚合 activeCount");
  assert.match(collectionSrc, /detail\?\.removedCount/, "优先展示后端聚合 removedCount");
  assert.match(collectionSrc, /page=\$\{nextPage\}&limit=\$\{pageLimit\}&sort=\$\{activeSort\}/, "支持大收藏夹分页加载下一页");
  assert.match(collectionSrc, /hasUnloadedPages/, "存在未加载页时切换排序需重拉服务端第 1 页");
  assert.match(collectionSrc, /pendingSort/, "大收藏夹切换排序期间需维护 pendingSort 状态");
  assert.match(collectionSrc, /pendingSort\s*\?\s*\(\s*"正在切换排序\.\.\."/, "切换排序期间必须禁用或隐藏底部加载更多按钮");
  assert.match(collectionSrc, /重试切换排序/, "切换排序失败必须在排序栏下方直接展示重试按钮");
  // 验证 hasUnloadedPages 分支在请求发起前绝不提前写 sortByRef.current 或 collectionsStore[id].sortBy
  const sortFnMatch = collectionSrc.match(/const handleSortChange = [\s\S]*?\n  \};/);
  assert.ok(sortFnMatch, "应能匹配 handleSortChange");
  const afterUnloadedBranch = sortFnMatch[0].split("if (!hasUnloadedPages)")[1] || "";
  const beforeApiCall = afterUnloadedBranch.split("api<CollectionDetailResponse>")[0] || "";
  const firstReturnIdx = beforeApiCall.indexOf("return;");
  assert.ok(firstReturnIdx >= 0, "if (!hasUnloadedPages) 分支应包含提前 return;");
  const unloadedBeforeApi = beforeApiCall.slice(firstReturnIdx + "return;".length);
  assert.ok(unloadedBeforeApi.includes("reqSeqRef.current"), "提取的请求前代码段必须覆盖请求准备区");
  assert.doesNotMatch(unloadedBeforeApi, /sortByRef\.current\s*=/, "存在未加载页时请求成功前不得修改 sortByRef.current");
  assert.doesNotMatch(unloadedBeforeApi, /collectionsStore\[id\]\.sortBy\s*=/, "存在未加载页时请求成功前不得修改 collectionsStore[id].sortBy");
});

// ---------------------------------------------------------------------------
// _worker.js：仅 HTML 安全头 + ingest 404
// ---------------------------------------------------------------------------
const workerModule = await import(pathToFileURL(path.join(ROOT, "apps/web/public/_worker.js")).href);
const worker = workerModule.default;

function htmlResponse(body = "<html><body>ok</body></html>") {
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
}

function makeEnv(assetFetch, apiFetch) {
  const calls = { assets: 0, api: 0 };
  const env = {
    ASSETS: {
      fetch: async request => {
        calls.assets++;
        return assetFetch(request);
      }
    },
    API: {
      fetch: async request => {
        calls.api++;
        return apiFetch(request);
      }
    }
  };
  return { env, calls };
}

test("_worker.js：HTML 响应附加 CSP 与安全头，且兼容 Vite/本地图片", async () => {
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i.test(indexHtml), "index.html 不得有 inline script，否则 script-src 'self' 会白屏");
  const { env } = makeEnv(async () => htmlResponse(), async () => new Response("{}"));
  const res = await worker.fetch(new Request("https://pages.example/"), env);
  const csp = res.headers.get("content-security-policy") || "";
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /img-src 'self' data: https:/);
  assert.match(csp, /style-src 'self' 'unsafe-inline'/);
  assert.match(csp, /connect-src 'self' https:/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe-eval/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.match(res.headers.get("referrer-policy") || "", /strict-origin/);
  assert.equal(await res.text(), "<html><body>ok</body></html>");
});

test("_worker.js：二进制响应原样透传，不强制 CSP 也不做字符串转换", async () => {
  const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10]);
  const { env } = makeEnv(
    async () => new Response(bytes, { headers: { "content-type": "image/png" } }),
    async () => new Response("{}")
  );
  const res = await worker.fetch(new Request("https://pages.example/logo.png"), env);
  assert.equal(res.headers.get("content-security-policy"), null);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
});

test("_worker.js：API JSON 不追加 CSP，仍正常转发 /api/*", async () => {
  const { env, calls } = makeEnv(
    async () => {
      throw new Error("assets must not be called for /api/*");
    },
    async () => new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } })
  );
  const res = await worker.fetch(new Request("https://pages.example/api/contents"), env);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(res.headers.get("content-security-policy"), null);
  assert.equal(calls.api, 1);
  assert.equal(calls.assets, 0);
});

test("_worker.js：/ingest/* 仅对携带非空 Bearer 的请求转发到 Service Binding，其余返回 404", async () => {
  const { env, calls } = makeEnv(
    async () => htmlResponse(),
    async request => {
      assert.equal(request.headers.get("authorization"), "Bearer secret-123");
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
  );

  // 1) 无 Authorization 头：直接 404 且不转发 Service Binding
  const noAuthRes = await worker.fetch(
    new Request("https://pages.example/ingest/sync-state", { method: "GET" }),
    env
  );
  assert.equal(noAuthRes.status, 404);
  assert.equal(calls.api, 0);
  assert.equal(calls.assets, 0);

  // 2) 空 Bearer：同样返回 404
  const emptyBearerRes = await worker.fetch(
    new Request("https://pages.example/ingest/abc", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer   " },
      body: "{}"
    }),
    env
  );
  assert.equal(emptyBearerRes.status, 404);
  assert.equal(calls.api, 0);

  // 3) 携带有效 Bearer 头：透传至 env.API 并返回 200
  const okRes = await worker.fetch(
    new Request("https://pages.example/ingest/sync-state", {
      method: "GET",
      headers: { authorization: "Bearer secret-123" }
    }),
    env
  );
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { ok: true });
  assert.equal(calls.api, 1);
  assert.equal(calls.assets, 0);

  // 4) env.API 缺失时 fail-closed 返回 404
  const noBindingRes = await worker.fetch(
    new Request("https://pages.example/ingest/sync-state", {
      headers: { authorization: "Bearer secret-123" }
    }),
    { ASSETS: env.ASSETS }
  );
  assert.equal(noBindingRes.status, 404);
});

test("_worker.js：SPA fallback 返回 index.html 并补安全头，非 HTML 404 不强制 CSP", async () => {
  const { env, calls } = makeEnv(
    async request => {
      const pathname = request instanceof URL ? request.pathname : new URL(request.url).pathname;
      if (pathname === "/index.html") return htmlResponse("<html>spa</html>");
      return new Response("missing", { status: 404, headers: { "content-type": "text/plain" } });
    },
    async () => new Response("{}")
  );
  const res = await worker.fetch(
    new Request("https://pages.example/contents/123", { headers: { accept: "text/html,application/xhtml+xml" } }),
    env
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "<html>spa</html>");
  assert.match(res.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(calls.assets, 2);

  const { env: env2 } = makeEnv(
    async () => new Response("missing", { status: 404, headers: { "content-type": "application/json" } }),
    async () => new Response("{}")
  );
  const res2 = await worker.fetch(
    new Request("https://pages.example/missing", { headers: { accept: "application/json" } }),
    env2
  );
  assert.equal(res2.status, 404);
  assert.equal(res2.headers.get("content-security-policy"), null);
});

test("_worker.js：源码只允许 HTML 分支设置 CSP，/ingest/* 校验 Bearer", () => {
  assert.match(workerSrc, /contentType\.toLowerCase\(\)\.includes\("text\/html"\)/);
  assert.match(workerSrc, /new Response\(res\.body, \{/);
  assert.match(workerSrc, /headers\.set\("content-security-policy", HTML_CSP\)/);
  assert.doesNotMatch(workerSrc, /text\(\)|textContent|String\(res\.body\)/, "不得把二进制 body 转成字符串");
  assert.match(workerSrc, /url\.pathname\.startsWith\("\/ingest\/"\)[\s\S]{0,220}status: 404/);
  assert.match(workerSrc, /if \(!\/\^Bearer\\s\+\\S\+\/i\.test\(auth\) \|\| !env\.API\)/);
  assert.match(workerSrc, /return env\.API\.fetch\(request\);/);
});

test("前端边界与安全增强：ErrorBoundary 路由复位、sanitize 防御大小写与 //、存储/标签页/查询原子更新", () => {
  const appSrc = read("apps/web/src/App.tsx");
  const sanitizeSrc = read("apps/web/src/lib/sanitize.ts");
  const collectionsSrc = read("apps/web/src/pages/CollectionsPage.tsx");
  const authSrc = read("apps/web/src/pages/AuthPage.tsx");
  const storeSrc = read("apps/web/src/lib/store.ts");

  assert.match(appSrc, /<ErrorBoundary key=\{location\.pathname\}>/);
  assert.match(sanitizeSrc, /\/\^\(https\?:\)\?\\\/\\\/\/i\.test\(href\)/);
  assert.match(sanitizeSrc, /node\.getAttribute\("target"\) === "_blank"/);

  assert.match(storeSrc, /answersTotal:\s*null as number \| null/);
  assert.match(contentsSrc, /contentsStore\.answersTotal = res\.total/);
  assert.match(contentsSrc, /contentsStore\.answersData = nextAnswers;\s*contentsStore\.answersPage = page;/);
  assert.match(contentsSrc, /contentsStore\.upvotesData = nextUpvotes;\s*contentsStore\.upvotesPage = page;/);
  assert.match(contentsSrc, /useEffect\(\(\) => \(\) => \{\s*answersReqRef\.current\+\+;\s*upvotesReqRef\.current\+\+;\s*\}, \[\]\)/);

  assert.match(collectionsSrc, /itemsSeqRef\.current\+\+;/);
  assert.match(collectionsSrc, /if \(!aliveRef\.current \|\| seq !== itemsSeqRef\.current\) return;/);
  assert.match(collectionsSrc, /allCollectionsStore\.items = nextItems;\s*allCollectionsStore\.itemsPage = page;/);
  assert.match(collectionsSrc, /setError\(""\); setActiveTab\("collections"\)/);
  assert.match(collectionsSrc, /setError\(""\); setActiveTab\("items"\)/);

  assert.match(authSrc, /function safeGetStorage\(/);
  assert.match(authSrc, /function safeSetStorage\(/);
  assert.match(authSrc, /dirtySectionsRef = useRef<Set<CfgSection>>\(new Set\(\)\)/);
  assert.match(authSrc, /if \(s\.syncConfig && \(!cfgInitRef\.current \|\| syncForm\)\)/);
  assert.match(authSrc, /resetTimerRef\.current/);

  assert.match(questionsSrc, /questionsStore\.list = nextRows;/);
  assert.match(questionsSrc, /setActiveQ\(committedQ\);\s*questionsStore\.page = p;\s*questionsStore\.q = committedQ;/);
  assert.doesNotMatch(questionsSrc, /const handleSearch[\s\S]{0,160}questionsStore\.q = trimmed;/);
});

test("前端 P2-1 / P2-6 / P1-1 / P2-5 回归：跨源不外泄口令、同页去重、筛选切 Tab 重拉与空格/双击防护", async () => {
  const commentTreeSrc = read("apps/web/src/components/CommentTree.tsx");

  // 1) FollowingPage & RecommendPage & ai-assess.ts：首次请求不主动读 localStorage 传 Authorization，
  //    交由 api() 同源策略控制；仅 401/403 弹窗输入非空/非纯空格口令重试后，才传入 Authorization 并 safeSetWriteToken（保留 try/catch 保护）
  for (const [label, src] of [["FollowingPage", followingSrc], ["RecommendPage", recommendSrc]]) {
    assert.doesNotMatch(src, /safeGetWriteToken/, `${label} 首次请求不得自行读取 localStorage 口令`);
    const directLsCalls = src.match(/\blocalStorage\.(getItem|setItem)/g) || [];
    assert.equal(directLsCalls.length, 0, `${label} 不得直接调用 localStorage，应复用 ai-assess.ts 的 safeSetWriteToken`);
    assert.match(src, /from ["']\.\.\/lib\/ai-assess\.js["']/, `${label} 必须复用共享 ai-assess.ts 模块`);
    assert.match(src, /await assessContentRisk\(/, `${label} handleAiAssess 必须调用共享 assessContentRisk`);
  }
  assert.doesNotMatch(aiAssessSrc, /safeGetWriteToken/, "ai-assess.ts 首次请求不得自行读取 localStorage 口令");
  assert.doesNotMatch(aiAssessSrc, /\bwindow\.prompt\b/, "ai-assess.ts 不得再使用明文 window.prompt");
  assert.doesNotMatch(followingSrc, /\bwindow\.prompt\b/, "FollowingPage 不得再使用明文 window.prompt");
  assert.match(aiAssessSrc, /export function safeSetWriteToken\(/, "ai-assess.ts 必须导出 safeSetWriteToken");
  const aiLsCalls = aiAssessSrc.match(/\blocalStorage\.(getItem|setItem)/g) || [];
  assert.equal(aiLsCalls.length, 1, "ai-assess.ts 只允许在 safeSetWriteToken 中调用 localStorage.setItem");
  assert.match(aiAssessSrc, /if \(tokenStr && tokenStr\.trim\(\)\) headers\.authorization = `Bearer \$\{tokenStr\.trim\(\)\}`/);
  assert.match(aiAssessSrc, /await requestWriteToken\("AI 风险鉴定需验证操作密码/);
  assert.match(aiAssessSrc, /if \(aiResults\[pk\] \|\| aiLoadingSetRef\.current\.has\(pk\)\) return;/, "assessContentRisk 必须拦截正在加载中的双击");
  assert.match(aiAssessSrc, /const trimmed = input\?\.trim\(\) \|\| "";\s*if \(!trimmed\)/, "ai-assess.ts prompt 必须拦截纯空格输入");
  assert.match(aiAssessSrc, /await callAssess\(\);/, "assessContentRisk 首次请求必须无参调用 callAssess()");
  assert.match(followingSrc, /await doCall\(\);/, "postUserModeWithAuth 首次请求必须无参调用 doCall()");

  // 1b) 行为验证 [P1-1]：跨源 VITE_API_BASE + 预置 localStorage.cookie_write_token 时，
  //     postUserModeWithAuth 首次请求不携带 Authorization；prompt 纯空格取消不发请求；输入口令重试才携带
  const { createRequire } = await import("node:module");
  const webRequire = createRequire(path.join(ROOT, "apps", "web", "package.json"));
  const tsMod = await import(pathToFileURL(webRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const transpile = src =>
    ts.transpileModule(src, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        jsx: ts.JsxEmit.ReactJSX
      }
    }).outputText;

  const apiJs = transpile(apiSrc);
  const aiAssessJs = transpile(aiAssessSrc)
    .replace(/^\s*import\s+[^;]+;\s*$/gm, "")
    .replace(/\bexport\s+/g, "");
  const followingJs = transpile(followingSrc);

  const localStore = new Map([["cookie_write_token", "local-secret-token"]]);
  const fetchCalls = [];
  let promptQueue = [];
  const lsMock = {
    getItem: k => localStore.get(k) ?? null,
    setItem: (k, v) => { localStore.set(k, String(v)); }
  };
  const sharedSandbox = {
    URL,
    Headers,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    Response,
    window: {
      location: { origin: "https://pages.example" },
      localStorage: lsMock
    },
    requestWriteToken: async () => promptQueue.shift() ?? null,
    localStorage: lsMock,
    fetch: async (url, init) => {
      const headersObj = Object.fromEntries(new Headers(init?.headers).entries());
      fetchCalls.push({ url: String(url), headers: headersObj });
      if (!headersObj.authorization) {
        return { ok: false, status: 401, text: async () => "Unauthorized" };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
  };
  const syncDecls = [
    ...["joinApiBase", "resolveRequestUrl", "isSameOriginRequest", "createTimeoutAbort", "createRequestAbort", "resolveWriteToken"].map(name => {
      const { params, body } = extractFunctionBody(apiJs, name);
      return `function ${name}(${params.join(", ")}) {${body}}`;
    }),
    (() => {
      const { params, body } = extractFunctionBody(aiAssessJs, "safeSetWriteToken");
      return `function safeSetWriteToken(${params.join(", ")}) {${body}}`;
    })(),
    (() => {
      const { params, body } = extractFunctionBody(apiJs, "api");
      return `async function api(${params.join(", ")}) {${body}}`;
    })(),
    (() => {
      const { params, body } = extractFunctionBody(followingJs, "postUserModeWithAuth");
      return `async function postUserModeWithAuth(${params.join(", ")}) {${body}}`;
    })()
  ];
  const modeCtx = vm.createContext(sharedSandbox);
  vm.runInContext(
    [
      `const API_BASE = "https://third-party-api.example";`,
      `const REQUEST_TIMEOUT_MS = 30000;`,
      `const ABORT_SIGNAL_STATICS = AbortSignal;`,
      ...syncDecls,
      `globalThis.__postUserModeWithAuth = postUserModeWithAuth;`
    ].join("\n"),
    modeCtx
  );

  // 纯空格 prompt：首次跨源请求无 authorization，收到 401 后纯空格输入被拦截且不覆盖 localStorage
  promptQueue = ["   "];
  await assert.rejects(
    () => modeCtx.__postUserModeWithAuth("alice", "full"),
    /已取消密码验证/
  );
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].headers.authorization, undefined, "跨源首次请求绝不可外发本地 cookie_write_token");
  assert.equal(localStore.get("cookie_write_token"), "local-secret-token");

  // 输入有效口令重试：首次仍无 authorization，第二次携带输入口令并保存 trimmed
  fetchCalls.length = 0;
  promptQueue = ["  new-token-123  "];
  const modeRes = await modeCtx.__postUserModeWithAuth("alice", "full");
  assert.deepEqual(Array.from([modeRes.ok]), [true]);
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[0].headers.authorization, undefined);
  assert.equal(fetchCalls[1].headers.authorization, "Bearer new-token-123");
  assert.equal(localStore.get("cookie_write_token"), "new-token-123");

  // 1c) 行为验证 [P1-1][P2-6]：共享 assessContentRisk 跨源首次请求不外泄口令，
  //     401 后 prompt 输入才带 Bearer 重试；双击正在加载中的 pk 直接忽略
  localStore.set("cookie_write_token", "local-secret-token");
  fetchCalls.length = 0;
  promptQueue = ["  rec-secret  "];
  let aiLoadingPksVal = {};
  const aiLoadingSet = new Set();
  let aiResultsVal = {};
  const alertMsgs = [];
  // 代次：assessContentRisk 开头捕获、写入/弹窗前复核；clearAllStores 后旧响应不得回灌
  let recGeneration = 0;
  let apiHandler = async (p, opts) => {
    const headersObj = Object.fromEntries(new Headers(opts?.headers).entries());
    fetchCalls.push({ url: p, headers: headersObj });
    if (!headersObj.authorization) throw new Error("401 Unauthorized");
    return { ai: { model: "m", analysis: "ok" } };
  };
  const recCtx = vm.createContext({
    api: (p, opts) => apiHandler(p, opts),
    requestWriteToken: async () => promptQueue.shift() ?? null,
    localStorage: lsMock,
    alert: msg => { alertMsgs.push(String(msg)); },
    recommendStore: { aiCache: {} },
    getStoreGeneration: () => recGeneration
  });
  vm.runInContext(
    `${aiAssessJs}\nglobalThis.__assessContentRisk = assessContentRisk;`,
    recCtx
  );
  const callSharedAssess = (pk, errorPrefix = "AI 风险鉴定失败") =>
    recCtx.__assessContentRisk({
      pk,
      aiResults: aiResultsVal,
      aiLoadingSetRef: { current: aiLoadingSet },
      setAiLoadingPks: fn => { aiLoadingPksVal = typeof fn === "function" ? fn(aiLoadingPksVal) : fn; },
      setAiResults: fn => { aiResultsVal = typeof fn === "function" ? fn(aiResultsVal) : fn; },
      errorPrefix
    });
  // 模拟加载中双击：aiLoadingSet 已含 answer:1 时必须直接返回
  aiLoadingSet.add("answer:1");
  await callSharedAssess("answer:1");
  assert.equal(fetchCalls.length, 0, "加载中重复点击不得发起请求");
  aiLoadingSet.delete("answer:1");
  await callSharedAssess("answer:1");
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[0].headers.authorization, undefined, "assessContentRisk 首次请求不得带本地口令");
  assert.equal(fetchCalls[1].headers.authorization, "Bearer rec-secret");
  assert.equal(localStore.get("cookie_write_token"), "rec-secret");
  assert.equal(alertMsgs.length, 0);

  // 1d) 并发点击 A、B：重复点 A 被拦截，B 结束后 A 仍保持锁定直到 A 完成
  fetchCalls.length = 0;
  aiResultsVal = {};
  aiLoadingPksVal = {};
  aiLoadingSet.clear();
  const deferredByPk = new Map();
  apiHandler = (p, opts) => {
    const body = JSON.parse(opts.body);
    fetchCalls.push({ url: p, pk: body.pk });
    return new Promise(resolve => { deferredByPk.set(body.pk, resolve); });
  };
  const pA = callSharedAssess("answer:A");
  const pB = callSharedAssess("answer:B");
  assert.equal(fetchCalls.length, 2);
  assert.equal(aiLoadingSet.has("answer:A"), true);
  assert.equal(aiLoadingSet.has("answer:B"), true);
  assert.equal(aiLoadingPksVal["answer:A"], true);
  assert.equal(aiLoadingPksVal["answer:B"], true);
  await callSharedAssess("answer:A");
  assert.equal(fetchCalls.length, 2, "A 加载中再次点击 A 必须被拦截");
  deferredByPk.get("answer:B")({ ai: { model: "m", analysis: "B ok" } });
  await pB;
  assert.equal(aiLoadingSet.has("answer:B"), false);
  assert.equal(aiLoadingPksVal["answer:B"], undefined);
  assert.equal(aiLoadingSet.has("answer:A"), true, "B 结束后不得清除 A 的锁定状态");
  assert.equal(aiLoadingPksVal["answer:A"], true);
  deferredByPk.get("answer:A")({ ai: { model: "m", analysis: "A ok" } });
  await pA;
  assert.equal(aiLoadingSet.size, 0);
  assert.equal(Object.keys(aiLoadingPksVal).length, 0);

  // 1e) 行为验证：RecommendPage 与 FollowingPage 各自 handleAiAssess 包装函数均调用 preventDefault/stopPropagation，
  //     并把全部 state/ref 与各自 errorPrefix 透传给 assessContentRisk
  for (const [label, pageSrc, expectedErrPrefix] of [
    ["RecommendPage", recommendSrc, "AI 风险鉴定失败"],
    ["FollowingPage", followingSrc, "AI 评估失败"]
  ]) {
    const pageJs = transpile(pageSrc);
    const assessIdx = pageJs.indexOf("const handleAiAssess = async (e, pk) => {");
    assert.ok(assessIdx >= 0, `${label} transpiled 源码缺少 handleAiAssess`);
    const openIdx = pageJs.indexOf("{", assessIdx);
    let depth = 0;
    let closeIdx = -1;
    for (let i = openIdx; i < pageJs.length; i++) {
      if (pageJs[i] === "{") depth++;
      else if (pageJs[i] === "}") {
        depth--;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    assert.ok(closeIdx > openIdx, `${label} handleAiAssess 花括号未闭合`);
    const body = pageJs.slice(openIdx + 1, closeIdx);
    const sentinelResults = { existing: true };
    const sentinelLoadingRef = { current: new Set() };
    const sentinelSetLoading = () => {};
    const sentinelSetResults = () => {};
    let capturedArgs = null;
    const pageCtx = vm.createContext({
      aiResults: sentinelResults,
      aiLoadingSetRef: sentinelLoadingRef,
      setAiLoadingPks: sentinelSetLoading,
      setAiResults: sentinelSetResults,
      assessContentRisk: async arg => {
        capturedArgs = arg;
      }
    });
    vm.runInContext(
      `async function handleAiAssess(e, pk) {${body}}\nglobalThis.__handleAiAssess = handleAiAssess;`,
      pageCtx
    );
    let prevented = 0;
    let stopped = 0;
    await pageCtx.__handleAiAssess(
      { preventDefault() { prevented++; }, stopPropagation() { stopped++; } },
      "answer:42"
    );
    assert.equal(prevented, 1, `${label} handleAiAssess 必须调用 preventDefault`);
    assert.equal(stopped, 1, `${label} handleAiAssess 必须调用 stopPropagation`);
    assert.ok(capturedArgs, `${label} handleAiAssess 必须调用 assessContentRisk`);
    assert.equal(capturedArgs.pk, "answer:42");
    assert.equal(capturedArgs.aiResults, sentinelResults);
    assert.equal(capturedArgs.aiLoadingSetRef, sentinelLoadingRef);
    assert.equal(capturedArgs.setAiLoadingPks, sentinelSetLoading);
    assert.equal(capturedArgs.setAiResults, sentinelSetResults);
    assert.equal(capturedArgs.errorPrefix, expectedErrPrefix);
  }

  // 2) FollowingPage 切回已缓存 Tab 时递增 listReqRef 并清零 loading/error，且按筛选条件变更重拉
  assert.match(
    followingSrc,
    /const lastLoadedUsersKeyRef = useRef<string \| null>\(/
  );
  assert.match(
    followingSrc,
    /lastLoadedUsersKeyRef\.current = `\$\{q\}\\0\$\{mode\}`;/
  );
  assert.match(
    followingSrc,
    /if \(users\.length === 0 \|\| lastLoadedUsersKeyRef\.current !== `\$\{userQ\}\\0\$\{modeFilter\}`\)/
  );
  assert.match(
    followingSrc,
    /\/\/ 切回已缓存 Tab 时作废前 Tab 在途请求并清空残留 loading\/error\s*listReqRef\.current\+\+;\s*setLoading\(false\);\s*setError\(""\);/
  );

  // 3) CommentTree RootCommentList 同 pk 翻页序号作废与同页+跨页 id 去重
  //    （分页进度与去重已抽到 root-comment-pager.ts 纯函数，这里直接执行它）
  assert.match(commentTreeSrc, /const loadMoreSeqRef = useRef\(0\);/);
  assert.match(
    commentTreeSrc,
    /loadMoreSeqRef\.current\+\+;\s*setPager\(createRootCommentPagerState\(/,
    "换 pk / 换初始数据时必须作废旧请求并重置 pager"
  );
  assert.match(commentTreeSrc, /const reqSeq = \+\+loadMoreSeqRef\.current;/);
  assert.match(commentTreeSrc, /reqPk !== resolvedPkRef\.current \|\| reqSeq !== loadMoreSeqRef\.current/);
  const pagerFns = loadFunctions(read("apps/web/src/lib/root-comment-pager.ts"), [
    "createRootCommentPagerState",
    "applyRootCommentsPage"
  ], {});
  const deduped = pagerFns.applyRootCommentsPage(
    pagerFns.createRootCommentPagerState([{ id: "c1" }], true, undefined, false),
    { data: [{ id: "c1" }, { id: "c2" }, { id: "c2" }, { id: "c3" }], hasMore: false },
    20
  );
  assert.deepEqual([...deduped.items].map(x => x.id), ["c1", "c2", "c3"], "同页与跨页重复 id 均只保留一条");

  // 4) [防删归档] CommentTree 为已删除根评论、预览回复、展开子评论渲染「已删除」徽标
  assert.match(commentTreeSrc, /comment\.is_deleted === 1[\s\S]{0,200}已删除/);
  assert.match(commentTreeSrc, /\{reply\.isDeleted\s*&&\s*<span[^>]*>已删除<\/span>\}/);
  assert.match(commentTreeSrc, /child\.isDeleted[\s\S]{0,200}已删除/);
});

// ---------------------------------------------------------------------------
// 全链路修复回归（批次 2~4）：编码、分页联动、语义 DOM、设置页与布局/TTL
// ---------------------------------------------------------------------------
test("全链路前端回归：收藏夹编码/排序闭包、内容搜索分页与 Tab 联动、关注分页与搜索恢复、语义 DOM、设置页与布局", () => {
  const collectionsSrc = read("apps/web/src/pages/CollectionsPage.tsx");
  const authSrc = read("apps/web/src/pages/AuthPage.tsx");
  const layoutSrc = read("apps/web/src/components/Layout.tsx");
  const cssSrc = read("apps/web/src/index.css");
  const dashboardSrc = read("apps/web/src/pages/DashboardPage.tsx");
  const storeSrc = read("apps/web/src/lib/store.ts");
  const contentDetailSrc = read("apps/web/src/pages/ContentDetailPage.tsx");
  const commentTreeSrc = read("apps/web/src/components/CommentTree.tsx");

  // 1) 收藏夹 ID 特殊字符编码 & 无限滚动 sortBy 依赖
  assert.match(collectionsSrc, /to=\{`\/collections\/\$\{encodeURIComponent\(item\.id\)\}`\}/);
  assert.match(collectionSrc, /\/api\/collections\/\$\{encodeURIComponent\(id\)\}/);
  assert.match(collectionsSrc, /fetchItems\(nextPage, sortBy\)/);
  assert.match(collectionsSrc, /\}, \[isLoading, error, hasMoreItems, itemsPage, sortBy\]\);/);

  // 2) ContentsPage 搜索分页、排序透传、Tab 退出搜索态、分页失败可重试
  assert.match(contentsSrc, /\/api\/contents\?q=\$\{encodeURIComponent\(trimmed\)\}&page=\$\{page\}&sort=\$\{sort\}/);
  assert.match(contentsSrc, /setHasMoreSearch\(nextResults\.length < total && incoming\.length > 0\)/);
  assert.match(contentsSrc, /const inSearch = keyword\.trim\(\) !== "" \|\| searchResults !== null;/);
  assert.match(contentsSrc, /fetchSearch\(kw, 1, nextSort\)/);
  assert.match(contentsSrc, /fetchSearch\(kw, failedSearchPageRef\.current, sortBy\)/);
  assert.match(contentsSrc, /!loadingVisible && searchResults !== null && hasMoreSearch && \(/);
  assert.doesNotMatch(contentsSrc, /hasMoreSearch && !searchError/);

  // 3) FollowingPage 动态流/详情分页与搜索清空自动恢复
  assert.match(followingSrc, /\/api\/following\/feed\?page=\$\{page\}/);
  assert.match(followingSrc, /nextItems\.length < nextTotal && incoming\.length > 0/);
  assert.match(followingSrc, /\/api\/following\/users\/\$\{encodeURIComponent\(requestToken\)\}\?page=\$\{targetPage\}/);
  assert.match(followingSrc, /nextList\.length < nextTotal && incoming\.length > 0/);
  assert.match(followingSrc, /if \(val\.trim\(\) === ""\)[\s\S]{0,160}loadUsers\("", modeFilter\)/);

  // 4) 语义 DOM：RecommendPage 与 FollowingPage 卡片外层为 <article className="card">，无 <div role="link">
  assert.match(recommendSrc, /<article className="card" key=\{item\.pk\}>/);
  assert.match(recommendSrc, /<Link className="card-main-link"/);
  assert.doesNotMatch(recommendSrc, /role=["']link["']/);
  assert.match(followingSrc, /<article className="card" key=\{item\.pk\}>/);
  assert.match(followingSrc, /<Link className="card-main-link"/);
  assert.doesNotMatch(followingSrc, /role=["']link["']/);

  // 5) 替补 AI 失败与降级提示
  assert.match(aiAssessSrc, /AI 服务未返回有效鉴定结果/);
  assert.match(recommendSrc, /AI 引擎暂不可用（已降级为本地规则分析）/);
  assert.match(followingSrc, /AI 引擎暂不可用（已降级为本地规则分析）/);

  // 6) 根评论精确 hasMore（回退逻辑已抽到 root-comment-pager.ts 纯函数）
  assert.match(contentDetailSrc, /initialHasMore=\{commentsHasMore\}/);
  const pagerForHasMore = loadFunctions(read("apps/web/src/lib/root-comment-pager.ts"), [
    "createRootCommentPagerState",
    "applyRootCommentsPage"
  ], {});
  const fullPage = pagerForHasMore.applyRootCommentsPage(
    pagerForHasMore.createRootCommentPagerState([], true, undefined, false),
    { data: [{ id: "h1" }, { id: "h2" }] },
    2
  );
  assert.equal(fullPage.hasMore, true, "未给 hasMore 时按「返回条数 >= limit」回退为 true");
  const shortPage = pagerForHasMore.applyRootCommentsPage(
    pagerForHasMore.createRootCommentPagerState([], true, undefined, false),
    { data: [{ id: "h1" }] },
    2
  );
  assert.equal(shortPage.hasMore, false, "未给 hasMore 且不满页时回退为 false");
  const explicitPage = pagerForHasMore.applyRootCommentsPage(
    pagerForHasMore.createRootCommentPagerState([], true, undefined, false),
    { data: [{ id: "h1" }], hasMore: true },
    2
  );
  assert.equal(explicitPage.hasMore, true, "后端显式 hasMore 必须优先");

  // 7) AuthPage 真伪校验、清除密码、分区提示、动态统计（无硬编码 562 / 1,099）
  assert.match(authSrc, /\/api\/auth\/verify-token/);
  assert.match(authSrc, /clearSavedToken/);
  assert.match(authSrc, /cfgMsg\?\.section === "comments"/);
  assert.match(authSrc, /cfgMsg\?\.section === "image"/);
  assert.match(authSrc, /cfgMsg\?\.section === "ai"/);
  assert.doesNotMatch(authSrc, /共 562 篇|收藏的 1,099 篇/);
  assert.match(authSrc, /页面顶部【管理员操作密码验证】框/);
  assert.match(authSrc, /from "\.\.\/lib\/settings-sections\.js"/);
  assert.match(authSrc, /getDirtySectionsFromPatch\(patch\)/);
  assert.match(authSrc, /dirtySectionsRef\.current\.delete\(section\)/);
  assert.match(authSrc, /setCfg\(prev => mergeCleanSections\(prev, res\.syncConfig, \[section\]\)\)/);
  assert.doesNotMatch(authSrc, /setCfg\(res\.syncConfig\)/);
  assert.match(authSrc, /const tokenRef = useRef\(token\)/);
  assert.match(authSrc, /tokenRef\.current\.trim\(\) === reqToken/);
  assert.match(authSrc, /nextPwd\.length < 8/);
  assert.match(authSrc, /新密码长度至少 8 位/);

  // 8) Layout、CSS 导航与移动端、Dashboard 空状态、Store TTL
  assert.match(layoutSrc, /aria-expanded=\{syncInfoOpen\}/);
  assert.match(layoutSrc, /aria-controls="sync-info-panel"/);
  assert.doesNotMatch(layoutSrc, /aria-haspopup="true"/);
  assert.match(layoutSrc, /scrollIntoView\(\{ inline: "nearest", block: "nearest" \}\)/);
  assert.doesNotMatch(cssSrc, /\.sync-dropdown:hover \.sync-dropdown-content/);
  assert.match(cssSrc, /\.zhihu-header-inner \{[\s\S]{0,120}max-width:\s*1160px/);
  assert.match(cssSrc, /\.zhihu-nav a \{[\s\S]{0,260}white-space:\s*nowrap/);
  assert.match(cssSrc, /\.timeline \.event-summary/);
  assert.match(dashboardSrc, /className="event-summary"/);
  assert.match(dashboardSrc, /!changesLoading && !changesError && changes\.length === 0/);
  assert.match(storeSrc, /export const STORE_TTL_MS = 3 \* 60 \* 1000/);
  assert.match(storeSrc, /export function isStoreFresh\(/);
});

test("AuthPage 分区脏状态追踪与局部合并纯函数真实行为回归 (settings-sections.ts)", async () => {
  const settingsSectionsSrc = read("apps/web/src/lib/settings-sections.ts");
  const { createRequire } = await import("node:module");
  const webRequire = createRequire(path.join(ROOT, "apps", "web", "package.json"));
  const tsMod = await import(pathToFileURL(webRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const transpiled = ts.transpileModule(settingsSectionsSrc, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext
    }
  }).outputText.replace(/\bexport\s+/g, "");

  const sandbox = {};
  const ctx = vm.createContext(sandbox);
  vm.runInContext(
    `${transpiled}\nglobalThis.__sections = { DEFAULT_CFG, CFG_SECTION_FIELDS, ALL_CFG_SECTIONS, getDirtySectionsFromPatch, mergeCleanSections };`,
    ctx
  );
  const { DEFAULT_CFG, getDirtySectionsFromPatch, mergeCleanSections } = sandbox.__sections;

  // 1) 仅修改 image 分区时只返回 ["image"]
  assert.deepEqual(Array.from(getDirtySectionsFromPatch({ imageQuality: "compressed" })), ["image"]);

  // 2) 保存 comments 分区回包时：comments 字段与 updatedAt 更新为服务端值，未保存的 localCfg.imageQuality 完整保留
  const localCfg = {
    ...DEFAULT_CFG,
    commentsMyAnswers: "hot",
    imageQuality: "compressed",
    fallbackAiModel: "local-draft-model"
  };
  const serverCfg = {
    ...DEFAULT_CFG,
    commentsMyAnswers: "none",
    commentsUpvotes: "full",
    imageQuality: "original",
    fallbackAiModel: "server-model",
    hasFallbackAiKey: true,
    updatedAt: "2026-12-11T12:00:00Z"
  };
  const afterSaveComments = mergeCleanSections(localCfg, serverCfg, ["comments"]);
  assert.equal(afterSaveComments.commentsMyAnswers, "none");
  assert.equal(afterSaveComments.commentsUpvotes, "full");
  assert.equal(afterSaveComments.updatedAt, "2026-12-11T12:00:00Z");
  assert.equal(afterSaveComments.imageQuality, "compressed", "保存 comments 分区不得覆盖未保存的 imageQuality");
  assert.equal(afterSaveComments.fallbackAiModel, "local-draft-model", "保存 comments 分区不得覆盖未保存的 ai 分区");

  // 3) 轮询同步仅传入干净分区 ["comments", "ai"] 时：脏分区 image 保留本地编辑，干净分区接受服务端新值
  const afterPollSync = mergeCleanSections(localCfg, serverCfg, ["comments", "ai"]);
  assert.equal(afterPollSync.imageQuality, "compressed", "脏分区 image 必须保留本地编辑值");
  assert.equal(afterPollSync.commentsMyAnswers, "none");
  assert.equal(afterPollSync.fallbackAiModel, "server-model");
  assert.equal(afterPollSync.hasFallbackAiKey, true);
});

test("[P2-2] _worker.js：非 HTML 静态资源补全安全头，/assets/* 200 响应附加 immutable 缓存头", async () => {
  const { env } = makeEnv(
    async request => {
      const p = new URL(request.url).pathname;
      if (p === "/assets/index-123.js") {
        return new Response("console.log(1);", {
          status: 200,
          headers: { "content-type": "application/javascript; charset=utf-8" }
        });
      }
      if (p === "/assets/missing.js") {
        return new Response("not found", {
          status: 404,
          headers: { "content-type": "text/plain" }
        });
      }
      return new Response(Uint8Array.from([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/png" }
      });
    },
    async () => new Response("{}")
  );

  // 1) /assets/* 正常 200 响应：安全头 + immutable 长缓存，无 CSP
  const jsRes = await worker.fetch(new Request("https://pages.example/assets/index-123.js"), env);
  assert.equal(jsRes.headers.get("content-security-policy"), null);
  assert.equal(jsRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(jsRes.headers.get("x-frame-options"), "DENY");
  assert.equal(jsRes.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal(jsRes.headers.get("cache-control"), "public, max-age=31536000, immutable");

  // 2) 非 /assets/* 二进制资源：安全头全齐，但不强加 immutable
  const pngRes = await worker.fetch(new Request("https://pages.example/favicon.png"), env);
  assert.equal(pngRes.headers.get("content-security-policy"), null);
  assert.equal(pngRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(pngRes.headers.get("x-frame-options"), "DENY");
  assert.equal(pngRes.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal(pngRes.headers.get("cache-control"), null);

  // 3) /assets/* 404 不应加 immutable 长缓存，但必须保留非 CSP 安全头
  const missRes = await worker.fetch(new Request("https://pages.example/assets/missing.js"), env);
  assert.equal(missRes.status, 404);
  assert.equal(missRes.headers.get("content-security-policy"), null);
  assert.equal(missRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(missRes.headers.get("x-frame-options"), "DENY");
  assert.equal(missRes.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal(missRes.headers.get("cache-control"), null);
});

test("评论分页游标贯穿：真实执行分页状态机与 URL 构造（loadFunctions + 模拟响应）", () => {
  const commentTreeSrc = read("apps/web/src/components/CommentTree.tsx");
  const detailSrc = read("apps/web/src/pages/ContentDetailPage.tsx");
  const pagerSrc = read("apps/web/src/lib/root-comment-pager.ts");

  // ---------- 1) 真正执行纯函数（vm 隔离），而非只做源码文本匹配 ----------
  const fns = loadFunctions(pagerSrc, [
    "buildRootCommentsQueryPath",
    "createRootCommentPagerState",
    "buildNextRootCommentsRequest",
    "applyRootCommentsPage"
  ], {});
  const {
    buildRootCommentsQueryPath,
    createRootCommentPagerState,
    buildNextRootCommentsRequest,
    applyRootCommentsPage
  } = fns;

  // vm 内创建的对象/数组原型与外层不同，deepStrictEqual 会因原型不等失败，
  // 所以统一拷到外层 realm 再比较。
  const ids = state => [...state.items].map(item => item.id);
  const plain = obj => ({ ...obj });

  // ---------- 2) URL 构造：无 cursor / 空串 cursor / 含 +/= 特殊字符 ----------
  assert.equal(
    buildRootCommentsQueryPath("answer:1", { limit: 20, offset: 0 }),
    "/api/contents/answer%3A1/root-comments?limit=20&offset=0",
    "无 cursor 时不得追加 cursor 查询串"
  );
  assert.equal(
    buildRootCommentsQueryPath("answer:1", { limit: 20, offset: 0, cursor: "" }),
    "/api/contents/answer%3A1/root-comments?limit=20&offset=0",
    "空串 cursor 不得追加"
  );
  assert.equal(
    buildRootCommentsQueryPath("answer:1", { limit: 20, offset: 0, cursor: "a+b/c=" }),
    "/api/contents/answer%3A1/root-comments?limit=20&offset=0&cursor=a%2Bb%2Fc%3D",
    "特殊字符必须 encodeURIComponent"
  );

  // ---------- 3) 正常连续翻页 + 扫描护栏空页续扫 ----------
  let state = createRootCommentPagerState(
    [{ id: "a", likes: 30 }, { id: "b", likes: 20 }],
    true,
    undefined,
    false
  );
  assert.equal(state.committedCount, 2);
  assert.equal(state.offset, 2);
  assert.equal(state.cursor, undefined);
  assert.deepEqual(plain(buildNextRootCommentsRequest(state, 20)), { limit: 20, offset: 2 });

  // 护栏截断：空页 + nextCursor，offset 不得前进但游标必须更新
  state = applyRootCommentsPage(state, { data: [], hasMore: true, nextCursor: "c_resume" }, 20);
  assert.deepEqual(ids(state), ["a", "b"], "空页不得改变可见行");
  assert.equal(state.offset, 2, "空页 offset 不前进");
  assert.equal(state.cursor, "c_resume", "必须接住 nextCursor");
  assert.equal(state.hasMore, true);

  const resumeReq = buildNextRootCommentsRequest(state, 20);
  assert.deepEqual(plain(resumeReq), { limit: 20, offset: 2, cursor: "c_resume" }, "下一请求必须带上续扫游标");
  assert.equal(
    buildRootCommentsQueryPath("answer:1", resumeReq),
    "/api/contents/answer%3A1/root-comments?limit=20&offset=2&cursor=c_resume"
  );

  // 带游标成功拉回深页数据
  state = applyRootCommentsPage(state, { data: [{ id: "c", likes: 10 }, { id: "d", likes: 5 }], hasMore: false }, 20);
  assert.deepEqual(ids(state), ["a", "b", "c", "d"], "深页数据必须完整接上");
  assert.equal(state.committedCount, 4);
  assert.equal(state.offset, 4);
  assert.equal(state.cursor, undefined);
  assert.equal(state.hasMore, false);

  // ---------- 4) 降级页 + 恢复页：临时展示、进度不推进、恢复后权威替换 ----------
  let degraded = createRootCommentPagerState([{ id: "p1", likes: 30 }], true, undefined, false);
  assert.equal(degraded.committedCount, 1);
  assert.equal(degraded.offset, 1);

  // 降级页返回主库陈旧副本 r1(likes=10)
  degraded = applyRootCommentsPage(degraded, { data: [{ id: "r1", likes: 10 }], hasMore: true, degraded: true }, 20);
  assert.deepEqual(ids(degraded), ["p1", "r1"], "降级行必须临时展示");
  assert.equal(degraded.items.find(i => i.id === "p1").likes, 30, "已确认行不得被降级页覆盖");
  assert.equal(degraded.committedCount, 1, "降级页不得推进 committedCount");
  assert.equal(degraded.offset, 1, "降级页不得推进 offset");
  assert.equal(degraded.cursor, undefined, "降级页不得推进 cursor");
  assert.equal(degraded.hasMore, true);

  // 恢复页返回权威的 [ext_top(999), r1(50)]
  const recovered = applyRootCommentsPage(
    degraded,
    { data: [{ id: "ext_top", likes: 999 }, { id: "r1", likes: 50 }], hasMore: false },
    20
  );
  assert.ok(!recovered.items.some(i => i.id === "r1" && i.likes === 10), "陈旧 r1(10) 必须被权威副本替换");
  const r1 = recovered.items.find(i => i.id === "r1");
  assert.equal(r1.likes, 50, "r1 必须是恢复回来的权威副本");
  const extTopIdx = recovered.items.findIndex(i => i.id === "ext_top");
  const r1Idx = recovered.items.findIndex(i => i.id === "r1");
  assert.ok(extTopIdx >= 0, "ext_top 必须出现");
  assert.ok(extTopIdx < r1Idx, "ext_top 必须排在 r1 前面");
  assert.equal(new Set(ids(recovered)).size, ids(recovered).length, "不得出现重复 id");
  assert.equal(recovered.committedCount, 3, "恢复页必须把临时尾巴转正");
  assert.equal(recovered.offset, 3);
  assert.equal(recovered.cursor, undefined);
  assert.equal(recovered.hasMore, false);

  // 恢复页里若命中「已确认行」的 id，必须就地替换并保持原位置
  const inPlace = applyRootCommentsPage(
    createRootCommentPagerState([{ id: "x", likes: 1 }, { id: "y", likes: 2 }], true, undefined, false),
    { data: [{ id: "x", likes: 100 }], hasMore: false },
    20
  );
  assert.deepEqual(ids(inPlace), ["x", "y"], "已确认行的位置必须保持");
  assert.equal(inPlace.items[0].likes, 100, "已确认行必须被权威新行就地替换");

  // ---------- 5) 首页本身降级：首屏可读，恢复后无损替换为权威首页 ----------
  let firstDegraded = createRootCommentPagerState([{ id: "m1", likes: 5 }], true, undefined, true);
  assert.deepEqual(ids(firstDegraded), ["m1"], "首页降级时主库行仍要可读");
  assert.equal(firstDegraded.committedCount, 0, "首页降级行一条都不能算已确认");
  assert.equal(firstDegraded.offset, 0);
  assert.deepEqual(
    plain(buildNextRootCommentsRequest(firstDegraded, 20)),
    { limit: 20, offset: 0 },
    "恢复后必须从 offset=0 重拉"
  );

  firstDegraded = applyRootCommentsPage(
    firstDegraded,
    { data: [{ id: "ext_top", likes: 999 }, { id: "m1", likes: 50 }], hasMore: false },
    20
  );
  assert.deepEqual(ids(firstDegraded), ["ext_top", "m1"], "恢复后必须无损替换为权威首页");
  assert.ok(!firstDegraded.items.some(i => i.id === "m1" && i.likes === 5), "临时降级首页不得残留");
  assert.equal(firstDegraded.committedCount, 2);
  assert.equal(firstDegraded.offset, 2);

  // ---------- 6) 接线检查：三个文件确实调用纯函数并保留竞态保护 ----------
  assert.match(apiSrc, /from "\.\/root-comment-pager\.js"/);
  assert.match(apiSrc, /buildRootCommentsQueryPath\(contentPk, opts\)/);
  assert.match(detailSrc, /const \[commentsDegraded, setCommentsDegraded\] = useState\(false\)/);
  assert.match(detailSrc, /setCommentsNextCursor\(undefined\);\s*setCommentsDegraded\(false\);/);
  assert.match(detailSrc, /setCommentsDegraded\(Boolean\(res\.degraded\)\);/);
  assert.match(detailSrc, /initialDegraded=\{commentsDegraded\}/);

  assert.match(commentTreeSrc, /from "\.\.\/lib\/root-comment-pager\.js"/);
  assert.match(commentTreeSrc, /createRootCommentPagerState\(initialComments, initialHasMore, initialNextCursor, initialDegraded\)/);
  assert.match(commentTreeSrc, /buildNextRootCommentsRequest\(pager, limit\)/);
  assert.match(commentTreeSrc, /setPager\(prev => applyRootCommentsPage\(prev, res, limit\)\)/);
  assert.match(
    commentTreeSrc,
    /\}, \[initialComments, initialHasMore, initialNextCursor, initialDegraded\]\);/,
    "重置副作用必须依赖 initialDegraded"
  );
  assert.match(
    commentTreeSrc,
    /if \(reqPk !== resolvedPkRef\.current \|\| reqSeq !== loadMoreSeqRef\.current\) return;/,
    "竞态保护必须保留"
  );
});

test("[AUDIT-R5] CI/CD 发版阻断修复与 Node 22 / --yes 对齐", async () => {
  const syncVerSrc = read(".github/scripts/sync-version.mjs");
  const publishShSrc = read(".github/scripts/publish-release.sh");
  const deployYmlSrc = read(".github/workflows/deploy.yml");
  const ciYmlSrc = read(".github/workflows/ci.yml");
  const workerPkgJson = JSON.parse(read("apps/worker/package.json"));

  // 1) publish-release.sh 通过 release ID 删除 draft（全部残留草稿），不再对 draft 调 gh release delete
  assert.match(
    publishShSrc,
    /"draft:" \+ \(\(\$matches \| map\(select\(\.draft == true\) \| \.id \| tostring\) \| join\(" "\)\)\)/
  );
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
        return { status: r.status, output: fs.readFileSync(outFile, "utf8"), stderr: r.stderr || "" };
      };
      const lfInjected = runStep("v0.1.2\nref=refs/heads/evil");
      assert.notEqual(lfInjected.status, 0, "含 LF 的 tag 必须被拒绝");
      assert.equal(lfInjected.output, "", "被拒绝时不得向 GITHUB_OUTPUT 写入任何记录");
      assert.doesNotMatch(lfInjected.stderr, /refs\/heads\/evil/, "错误提示不得回显注入内容");
      const crInjected = runStep("v0.1.2\rref=refs/heads/evil");
      assert.notEqual(crInjected.status, 0, "含 CR 的 tag 必须被拒绝");
      assert.equal(crInjected.output, "");
      assert.notEqual(runStep("main").status, 0, "非 v 开头语义化版本必须被拒绝");
      assert.notEqual(runStep("v0.1.2 --inject").status, 0, "带空格/额外参数必须被拒绝");
      const okTag = runStep("v0.1.2");
      assert.equal(okTag.status, 0, `合法 tag 应通过: ${okTag.stderr}`);
      assert.match(okTag.output, /tag=v0\.1\.2/);
      assert.match(okTag.output, /ref=refs\/tags\/v0\.1\.2/);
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

test("[AUDIT-R5] 前端契约、CommentTree 防环与双控、AuthPage 轮询竞态、store 有界与 sanitize 收紧", async () => {
  const { createRequire } = await import("node:module");
  const webRequire = createRequire(path.join(ROOT, "apps", "web", "package.json"));
  const tsMod = await import(pathToFileURL(webRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const transpile = src =>
    ts.transpileModule(src, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        jsx: ts.JsxEmit.ReactJSX
      }
    }).outputText;

  // 1) CollectionDetailPage 不再裸调 detail.items.filter / detail.items.length，支持翻页与 id 去重
  assert.doesNotMatch(collectionSrc, /\bdetail\.items\.(filter|some|length|map)\b/, "CollectionDetailPage 必须统一使用防御后的 rawItems");
  assert.match(collectionSrc, /\/api\/collections\/\$\{encodeURIComponent\(id\)\}\?page=\$\{nextPage\}&limit=\$\{pageLimit\}&sort=\$\{activeSort\}/);
  assert.match(collectionSrc, /detail\?\.activeCount/);

  // 2) CommentTree：LegacyCommentTreeView 环路 A↔B 与深链条不栈溢出 + RootCommentItemView 双击防并发
  const commentTreeSrc = read("apps/web/src/components/CommentTree.tsx");
  assert.match(commentTreeSrc, /MAX_LEGACY_COMMENT_DEPTH\s*=\s*20/);
  assert.match(commentTreeSrc, /if \(visited\.has\(item\.id\)\) continue;/);
  const commentTreeJs = transpile(commentTreeSrc);
  const flatStart = commentTreeJs.indexOf("const map = new Map");
  const flatEnd = commentTreeJs.indexOf("return result;", flatStart);
  assert.ok(flatStart >= 0 && flatEnd > flatStart);
  const flatFnBody = commentTreeJs.slice(flatStart, flatEnd + "return result;".length);
  const runFlatten = vm.runInNewContext(`(function(comments) { ${flatFnBody} })`);
  const cyclic = runFlatten([
    { id: "A", parent_comment_id: "B" },
    { id: "B", parent_comment_id: "A" },
    { id: "R", parent_comment_id: null },
    { id: "S", parent_comment_id: "S" }
  ]);
  assert.equal(cyclic.length, 4);
  assert.deepEqual(Array.from(cyclic, x => x.item.id).sort(), ["A", "B", "R", "S"]);
  const deepChain = Array.from({ length: 25 }, (_, i) => ({
    id: `d${i}`,
    parent_comment_id: i === 0 ? null : `d${i - 1}`
  }));
  const flattenedDeep = runFlatten(deepChain);
  assert.equal(flattenedDeep.length, 25);
  assert.ok(flattenedDeep.every(x => x.depth <= 20));

  // Double click + empty [] children guard on RootCommentItemView
  const rootStart = commentTreeJs.indexOf("function RootCommentItemView");
  const rootRet = commentTreeJs.indexOf("\n    return (", rootStart);
  const rootBodyMarker = commentTreeJs.indexOf(") {", rootStart);
  assert.ok(rootStart >= 0 && rootBodyMarker > rootStart && rootRet > rootBodyMarker);
  const rootLogic = commentTreeJs.slice(rootBodyMarker + 3, rootRet);
  let childFetchCalls = 0;
  let resolveChildren;
  const hookStates = [];
  const hookRefs = [];
  let stateIdx = 0;
  let refIdx = 0;
  const resetHookCursor = () => { stateIdx = 0; refIdx = 0; };
  const hookApi = {
    useState: init => {
      const idx = stateIdx++;
      if (!(idx in hookStates)) hookStates[idx] = init;
      return [hookStates[idx], v => { hookStates[idx] = typeof v === "function" ? v(hookStates[idx]) : v; }];
    },
    useRef: init => {
      const idx = refIdx++;
      if (!(idx in hookRefs)) hookRefs[idx] = { current: init };
      return hookRefs[idx];
    },
    useEffect: () => {}
  };
  const rootCtx = vm.createContext({
    ...hookApi,
    INITIAL_CHILD_COUNT: 5,
    fetchChildComments: async () => {
      childFetchCalls++;
      return new Promise(r => { resolveChildren = r; });
    }
  });
  vm.runInContext(
    `function runRoot(comment, contentPk) { ${rootLogic} return { toggleExpand }; }\nglobalThis.__runRoot = runRoot;`,
    rootCtx
  );
  resetHookCursor();
  const view1 = rootCtx.__runRoot({ id: "c1", child_count: 2 }, "answer:1");
  view1.toggleExpand();
  view1.toggleExpand(); // 并发双击触发第二次不应再发请求
  assert.equal(childFetchCalls, 1, "双击展开楼中楼只能触发 1 次请求");
  resolveChildren({ data: [] });
  await Promise.resolve();
  await Promise.resolve();
  resetHookCursor();
  const view2 = rootCtx.__runRoot({ id: "c1", child_count: 2 }, "answer:1");
  assert.equal(hookStates[0], true);
  view2.toggleExpand(); // 收起
  resetHookCursor();
  const view3 = rootCtx.__runRoot({ id: "c1", child_count: 2 }, "answer:1");
  assert.equal(hookStates[0], false);
  view3.toggleExpand(); // 对已知空 [] 的楼中楼再次展开，不得重发请求
  assert.equal(childFetchCalls, 1, "已加载为空数组 [] 后收起再展开不得重复请求");

  // 3) store.ts：50 条有界淘汰 + appendUniqueByKey 主键去重 + clearAllStores
  const storeSrc = read("apps/web/src/lib/store.ts");
  const storeJs = transpile(storeSrc).replace(/\bexport\s+/g, "");
  const storeSandbox = { Date, Set, Object, Array, Proxy, String };
  const storeCtx = vm.createContext(storeSandbox);
  vm.runInContext(
    `${storeJs}\nglobalThis.__store = { MAX_STORE_CACHE_ENTRIES, appendUniqueByKey, collectionsStore, questionsStore, followingStore, recommendStore, clearAllStores, contentsStore, allCollectionsStore };`,
    storeCtx
  );
  const st = storeSandbox.__store;
  for (let i = 0; i < 55; i++) {
    st.collectionsStore[`c${i}`] = { data: i, scrollPosition: 0, visibleCount: 50 };
    st.questionsStore.detailCache[`q${i}`] = { data: i, scrollPosition: 0 };
    st.followingStore.userDetailCache[`u${i}`] = { data: i, page: 1, total: 1, hasMore: false, scrollPosition: 0 };
  }
  assert.equal(Object.keys(st.collectionsStore).length, 50);
  assert.equal("c0" in st.collectionsStore, false);
  assert.equal("c54" in st.collectionsStore, true);
  assert.equal(Object.keys(st.questionsStore.detailCache).length, 50);
  assert.equal(Object.keys(st.followingStore.userDetailCache).length, 50);

  let bigObj = {};
  for (let i = 0; i < 55; i++) bigObj[`p${i}`] = { model: "m" };
  st.recommendStore.aiCache = bigObj;
  st.recommendStore.similarCache = bigObj;
  assert.equal(Object.keys(st.recommendStore.aiCache).length, 50);
  assert.equal(Object.keys(st.recommendStore.similarCache).length, 50);
  assert.equal("p0" in st.recommendStore.aiCache, false);
  assert.equal("p54" in st.recommendStore.aiCache, true);

  const dedupedPages = st.appendUniqueByKey(
    [{ pk: "a1" }, { pk: "a2" }],
    [{ pk: "a2" }, { pk: "a3" }],
    x => x.pk
  );
  assert.deepEqual(Array.from(dedupedPages, x => x.pk), ["a1", "a2", "a3"]);

  st.contentsStore.answersData = [{ pk: "a1" }];
  st.clearAllStores();
  assert.equal(st.contentsStore.answersData.length, 0);
  assert.equal(Object.keys(st.collectionsStore).length, 0);
  assert.equal(Object.keys(st.questionsStore.detailCache).length, 0);
  assert.equal(Object.keys(st.followingStore.userDetailCache).length, 0);
  assert.equal(Object.keys(st.recommendStore.aiCache).length, 0);
  assert.equal(Object.keys(st.recommendStore.similarCache).length, 0);

  // 4) AuthPage 慢轮询回包不覆写外部目标、document.hidden 跳过轮询、轮询失败保留 status、clearSavedToken 清空缓存
  const authSrc = read("apps/web/src/pages/AuthPage.tsx");
  assert.match(authSrc, /targetsReqSeqRef = useRef\(0\)/);
  assert.match(authSrc, /statusReqSeqRef = useRef\(0\)/);
  assert.match(authSrc, /if \(typeof document !== "undefined" && document\.hidden\) return;/);
  assert.doesNotMatch(authSrc, /\.catch\(\(\) => setStatus\(null\)\)/);
  assert.match(authSrc, /clearAllStores\(\);/);
  assert.match(authSrc, /await api\("\/api\/auth\/write-token",\s*\{\s*method:\s*"POST",\s*headers:\s*buildHeaders\(curPwd\)/);

  const authJs = transpile(authSrc);
  const authHelpersStart = authJs.indexOf("function safeGetStorage");
  const authStart = authJs.indexOf("export default function AuthPage()");
  const authRet = authJs.indexOf("const ok = !!status?.hasCookie", authStart);
  const authBodyStart = authJs.indexOf("{", authStart);
  const authHelpers = authJs.slice(authHelpersStart, authStart);
  const authLogic = authJs.slice(authBodyStart + 1, authRet);
  const aStates = [];
  const aRefs = [];
  const effectCleanups = [];
  const intervals = [];
  let clearedStores = 0;
  let hiddenFlag = false;
  let resolveSlowPoll;
  let resolveHangStatus;
  let rejectStatusPoll = false;
  let apiMode = "normal";
  const apiCalls = { status: 0, targets: 0 };
  let curHookState = 0;
  let curHookRef = 0;
  let effectsRan = false;
  const authSandbox = {
    Set,
    Math,
    Number,
    String,
    Object,
    Array,
    JSON,
    DEFAULT_CFG: {},
    ALL_CFG_SECTIONS: ["comments", "image", "ai"],
    DEFAULT_OVERFLOW_THRESHOLD_ROWS: 1500000,
    getDirtySectionsFromPatch: () => [],
    mergeCleanSections: prev => prev,
    clearAllStores: () => { clearedStores++; },
    document: { get hidden() { return hiddenFlag; } },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    alert: () => {},
    window: { confirm: () => true },
    setTimeout,
    clearTimeout,
    setInterval: fn => {
      intervals.push(fn);
      return intervals.length;
    },
    clearInterval: () => {},
    useState: init => {
      const idx = curHookState++;
      if (!(idx in aStates)) aStates[idx] = typeof init === "function" ? init() : init;
      return [aStates[idx], v => { aStates[idx] = typeof v === "function" ? v(aStates[idx]) : v; }];
    },
    useRef: init => {
      const idx = curHookRef++;
      if (!(idx in aRefs)) aRefs[idx] = { current: init };
      return aRefs[idx];
    },
    useEffect: fn => {
      if (effectsRan) return;
      effectsRan = true;
      const cleanup = fn();
      if (cleanup) effectCleanups.push(cleanup);
    },
    api: async url => {
      if (url === "/api/auth/zhihu-status") apiCalls.status++;
      if (url === "/api/auth/external-targets") apiCalls.targets++;
      if (url === "/api/auth/zhihu-status" && apiMode === "hang-status") {
        return new Promise(r => { resolveHangStatus = r; });
      }
      if (url === "/api/auth/external-targets" && apiMode === "hang-targets") {
        return new Promise(() => {});
      }
      if (url === "/api/auth/external-targets" && apiMode === "slow-poll") {
        return new Promise(r => { resolveSlowPoll = r; });
      }
      if (url === "/api/auth/external-targets" && apiMode === "save-target") {
        return { ok: true, targets: [{ id: "t-new", name: "NewTarget" }] };
      }
      if (url === "/api/auth/zhihu-status" && rejectStatusPoll) {
        throw new Error("poll failed");
      }
      if (url === "/api/auth/zhihu-status") {
        return { hasCookie: true, hasZC0: true, writeTokenRequired: false, cookieCount: 5, updatedAt: null, ageHours: 1 };
      }
      if (url === "/api/auth/external-targets") {
        return { targets: [{ id: "t-old", name: "OldTarget" }] };
      }
      return { ok: true };
    }
  };
  const authCtx = vm.createContext(authSandbox);
  vm.runInContext(
    `${authHelpers}\nfunction runAuth() { ${authLogic} return { load, loadTargets, saveTarget, clearSavedToken, setTargetName, setTargetEndpoint, setNeedToken, getState: () => ({ status, targets, loadingTargets }) }; }\nglobalThis.__runAuth = runAuth;`,
    authCtx
  );
  const renderAuth = () => {
    curHookState = 0;
    curHookRef = 0;
    return authCtx.__runAuth();
  };
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  renderAuth();
  await flushMicrotasks();
  assert.equal(renderAuth().getState().status.cookieCount, 5);

  // document.hidden === true 时跳过轮询
  hiddenFlag = true;
  rejectStatusPoll = true;
  intervals[0]();
  await flushMicrotasks();
  assert.equal(renderAuth().getState().status.cookieCount, 5);

  // document.hidden === false 且轮询报错时保留既有 status（不清空成 null）
  hiddenFlag = false;
  intervals[0]();
  await flushMicrotasks();
  assert.equal(renderAuth().getState().status.cookieCount, 5, "轮询报错不得清空已有 status");

  // 慢轮询回包不得覆写较新的外部目标保存结果
  apiMode = "slow-poll";
  rejectStatusPoll = false;
  const authForEdit = renderAuth();
  const slowTargetsPromise = authForEdit.loadTargets();
  authForEdit.setTargetName("Name");
  authForEdit.setTargetEndpoint("https://db.example.com");
  authForEdit.setNeedToken(false);
  const authForSave = renderAuth();
  apiMode = "save-target";
  await authForSave.saveTarget();
  resolveSlowPoll({ targets: [{ id: "t-stale", name: "StaleTarget" }] });
  await slowTargetsPromise;
  await flushMicrotasks();
  assert.equal(renderAuth().getState().targets[0].id, "t-new", "慢轮询回包不得覆盖保存后的新目标");

  renderAuth().clearSavedToken();
  assert.equal(clearedStores, 1, "clearSavedToken 必须清空内存 store");

  // 4b) 轮询防重入：慢网（单次 > 8s）下仍在执行的读取不得被新一轮轮询作废
  apiMode = "hang-status";
  rejectStatusPoll = false;
  renderAuth().load(false);
  await flushMicrotasks();
  const statusCallsWhileHanging = apiCalls.status;
  intervals[0]();
  await flushMicrotasks();
  assert.equal(apiCalls.status, statusCallsWhileHanging, "仍在执行的 status 读取不得被轮询重复发起");
  resolveHangStatus({
    hasCookie: true,
    hasZC0: true,
    writeTokenRequired: false,
    cookieCount: 9,
    updatedAt: null,
    ageHours: 1
  });
  await flushMicrotasks();
  assert.equal(renderAuth().getState().status.cookieCount, 9, "慢网下成功响应不得被轮询作废");

  // 4c) clearSavedToken 必须同步复位 in-flight 标记与加载态，否则页面停在「加载外部存储列表中…」
  apiMode = "hang-targets";
  const authForClear = renderAuth();
  authForClear.loadTargets();
  await flushMicrotasks();
  assert.equal(renderAuth().getState().loadingTargets, true, "读取进行中应处于加载态");
  const targetsCallsWhileHanging = apiCalls.targets;
  intervals[0]();
  await flushMicrotasks();
  assert.equal(apiCalls.targets, targetsCallsWhileHanging, "仍在执行的 targets 读取不得被轮询重复发起");
  authForClear.clearSavedToken();
  assert.equal(renderAuth().getState().loadingTargets, false, "清除密码后必须清掉加载态");
  apiMode = "normal";
  const targetsBeforePoll = apiCalls.targets;
  intervals[0]();
  await flushMicrotasks();
  assert.equal(apiCalls.targets, targetsBeforePoll + 1, "清除密码后轮询不得被永久跳过");

  // 5) sanitizeHtml：剥离未知 class 与 data:image/svg+xml，保留 https:// 与 /api/images/
  const sanitizeSrc = read("apps/web/src/lib/sanitize.ts");
  assert.doesNotMatch(sanitizeSrc, /"class"/, "ALLOWED_ATTR 不得放行任意 class");
  const sanitizeJs = transpile(sanitizeSrc).replace(/^\s*import\s+[^;]+;\s*$/gm, "").replace(/\bexport\s+/g, "");
  let capturedConfig = null;
  let registeredHook = null;
  let capturedSanitizeInput = "";
  const sanitizeSandbox = {
    DOMPurify: {
      addHook: (name, fn) => {
        if (name === "afterSanitizeAttributes") registeredHook = fn;
      },
      sanitize: (str, cfg) => {
        capturedSanitizeInput = str;
        capturedConfig = cfg;
        return str;
      }
    }
  };
  const sanitizeCtx = vm.createContext(sanitizeSandbox);
  vm.runInContext(`${sanitizeJs}\nglobalThis.__sanitizeHtml = sanitizeHtml;`, sanitizeCtx);
  assert.equal(capturedConfig, null);
  sanitizeCtx.__sanitizeHtml("<p>\u202Ehello</p>");
  assert.equal(capturedSanitizeInput, "<p>hello</p>");
  assert.equal(capturedConfig.ALLOWED_ATTR.includes("class"), false, "ALLOWED_ATTR 必须移除 class");
  assert.ok(typeof registeredHook === "function");

  const makeMockEl = (tagName, attrs) => {
    const map = new Map(Object.entries(attrs));
    return {
      tagName,
      getAttribute: k => map.get(k) ?? null,
      setAttribute: (k, v) => map.set(k, v),
      removeAttribute: k => map.delete(k)
    };
  };
  const svgImg = makeMockEl("IMG", { src: "data:image/svg+xml;base64,PHN2Zz4=" });
  registeredHook(svgImg);
  assert.equal(svgImg.getAttribute("src"), null, "data:image/svg+xml 图片 src 必须被移除");

  const jsImg = makeMockEl("IMG", { src: "javascript:alert(1)" });
  registeredHook(jsImg);
  assert.equal(jsImg.getAttribute("src"), null, "非常规协议图片 src 必须被移除");

  const httpsImg = makeMockEl("IMG", { src: "https://pic1.zhimg.com/abc.jpg" });
  registeredHook(httpsImg);
  assert.equal(httpsImg.getAttribute("src"), "https://pic1.zhimg.com/abc.jpg");
  assert.equal(httpsImg.getAttribute("referrerpolicy"), "no-referrer");

  const localImg = makeMockEl("IMG", { src: "/api/images/abc.png" });
  registeredHook(localImg);
  assert.equal(localImg.getAttribute("src"), "/api/images/abc.png");

  // 协议相对地址（图片管线支持的既有形态）必须归一化为 https: 而不是被删掉
  const protoRelImg = makeMockEl("IMG", { src: "//picx.zhimg.com/a" });
  registeredHook(protoRelImg);
  assert.equal(protoRelImg.getAttribute("src"), "https://picx.zhimg.com/a", "协议相对图片必须归一化为 https:");
  const emptyProtoRel = makeMockEl("IMG", { src: "//" });
  registeredHook(emptyProtoRel);
  assert.equal(emptyProtoRel.getAttribute("src"), null, "空协议相对地址不得放行");
  const slashProtoRel = makeMockEl("IMG", { src: "///evil.example.com/x.png" });
  registeredHook(slashProtoRel);
  assert.equal(slashProtoRel.getAttribute("src"), null, "三斜杠地址不得被归一化放行");

  // 6) 页面翻页去重 + 定时器清理 + Dashboard 401 私有读引导 + 掩码弹窗组件
  const collectionsPageSrc = read("apps/web/src/pages/CollectionsPage.tsx");
  const contentDetailSrc = read("apps/web/src/pages/ContentDetailPage.tsx");
  const dashboardSrc = read("apps/web/src/pages/DashboardPage.tsx");
  const pwdModalSrc = read("apps/web/src/components/PasswordPromptModal.tsx");
  assert.match(contentsSrc, /appendUniqueByKey\(contentsStore\.answersData/);
  assert.match(contentsSrc, /appendUniqueByKey\(contentsStore\.upvotesData/);
  assert.match(contentsSrc, /fetchAnswersRef\.current\(1, sortByRef\.current\)/);
  assert.match(collectionsPageSrc, /appendUniqueByKey\(allCollectionsStore\.items/);
  assert.match(questionsSrc, /appendUniqueByKey\(questionsStore\.list/);
  assert.match(contentDetailSrc, /if \(!id\.startsWith\("comment-"\)\) return;/);
  assert.match(contentDetailSrc, /clearTimeout\(timer\)/);
  assert.match(contentsSrc, /clearTimeout\(scrollTimer\)/);
  assert.match(collectionsPageSrc, /clearTimeout\(scrollTimer\)/);
  assert.match(dashboardSrc, /isReadAuthError/);
  assert.match(
    dashboardSrc,
    /<ReadAuthNotice error=\{isReadAuthError\(changesError\) \? changesError : statsError\} \/>/,
    "Dashboard 必须复用共享 ReadAuthNotice 组件"
  );
  assert.doesNotMatch(dashboardSrc, /to="\/settings"/, "Dashboard 不得再内联私有读引导链接");
  assert.match(pwdModalSrc, /type="password"/);
});

test("[AUDIT-R5B] cubic 复审修复：store 纯数字键 FIFO / maxEntries=0、页面卸载与代次校验、焦点陷阱", async () => {
  const { createRequire } = await import("node:module");
  const webRequire = createRequire(path.join(ROOT, "apps", "web", "package.json"));
  const tsMod = await import(pathToFileURL(webRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const transpile = src =>
    ts.transpileModule(src, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        jsx: ts.JsxEmit.ReactJSX
      }
    }).outputText;

  // 1) store.ts：纯数字键严格按插入顺序 FIFO；maxEntries<=0 不写入也不死循环；clearAllStores 递增代次
  const storeSrc = read("apps/web/src/lib/store.ts");
  const storeJs = transpile(storeSrc).replace(/\bexport\s+/g, "");
  const storeSandbox = { Date, Set, Object, Array, Proxy, String };
  const storeCtx = vm.createContext(storeSandbox);
  vm.runInContext(
    `${storeJs}\nglobalThis.__s = { createBoundedCache, trimRecordFifo, clearAllStores, getStoreGeneration };`,
    storeCtx
  );
  const s = storeSandbox.__s;

  const numeric = s.createBoundedCache(3);
  numeric["10"] = "a";
  numeric["2"] = "b";
  numeric["30"] = "c";
  numeric["4"] = "d"; // 必须淘汰最早插入的 "10"，而不是数值最小的 "2"
  assert.equal(Object.keys(numeric).length, 3);
  assert.equal("10" in numeric, false, "纯数字键必须按插入顺序淘汰最早的 10");
  assert.equal(numeric["2"], "b");
  assert.equal(numeric["30"], "c");
  assert.equal(numeric["4"], "d");
  // 覆盖写不得改变插入顺序
  numeric["2"] = "b2";
  numeric["5"] = "e"; // 淘汰最早插入的 "2"
  assert.equal("2" in numeric, false, "覆盖写不得改变 FIFO 顺序");
  assert.equal(numeric["30"], "c");
  assert.equal(numeric["4"], "d");
  assert.equal(numeric["5"], "e");
  // 已删除的键不再占位，也不再被当作最旧项淘汰
  const del = s.createBoundedCache(2);
  del["1"] = 1;
  del["2"] = 2;
  delete del["1"];
  del["3"] = 3;
  assert.equal("1" in del, false);
  assert.equal("2" in del, true, "已删除键不得再被当作最旧项淘汰");
  assert.equal("3" in del, true);

  const zero = s.createBoundedCache(0);
  zero["x"] = 1; // 不得死循环
  assert.equal(Object.keys(zero).length, 0, "maxEntries=0 不得写入");
  const negative = s.createBoundedCache(-5);
  negative["y"] = 1;
  assert.equal(Object.keys(negative).length, 0, "maxEntries<0 不得写入");

  const rec = { a: 1, b: 2 };
  s.trimRecordFifo(rec, 0);
  assert.equal(Object.keys(rec).length, 0, "trimRecordFifo maxEntries=0 必须清空");

  const genBefore = s.getStoreGeneration();
  s.clearAllStores();
  assert.equal(s.getStoreGeneration(), genBefore + 1, "clearAllStores 必须递增代次");

  // 2) 页面：卸载递增请求序号 + 写回共享 store 前核对代次
  const followingSrc = read("apps/web/src/pages/FollowingPage.tsx");
  const recommendSrc = read("apps/web/src/pages/RecommendPage.tsx");
  const authSrc = read("apps/web/src/pages/AuthPage.tsx");
  assert.match(followingSrc, /listReqRef\.current\+\+;/, "FollowingPage 列表卸载必须作废在途请求");
  assert.match(followingSrc, /if \(gen !== getStoreGeneration\(\)\) return;/);
  assert.equal(
    (followingSrc.match(/const gen = getStoreGeneration\(\);/g) || []).length,
    3,
    "users/feed/详情三处请求都要记录 store 代次"
  );
  assert.match(recommendSrc, /reqIdRef\.current\+\+;/, "RecommendPage 卸载必须作废在途请求");
  assert.match(recommendSrc, /similarSeqRef\.current\[pk\] \+= 1;/);
  assert.match(recommendSrc, /if \(gen !== getStoreGeneration\(\)\) return;/);
  assert.match(
    authSrc,
    /clearAllStores\(\);\s*\n\s*\/\/[^\n]*\n\s*statusReqSeqRef\.current\+\+;\s*\n\s*targetsReqSeqRef\.current\+\+;/,
    "clearSavedToken 必须同步作废状态/目标在途请求"
  );

  // 3) 私有读引导：共享组件 role/aria-live + 各页补齐
  const noticeSrc = read("apps/web/src/components/ReadAuthNotice.tsx");
  assert.match(noticeSrc, /role="status"/);
  assert.match(noticeSrc, /aria-live="polite"/);
  const contentsPageSrc = read("apps/web/src/pages/ContentsPage.tsx");
  assert.match(contentsPageSrc, /<ReadAuthNotice error=\{searchError\} \/>/, "搜索失败必须给出私有读引导");
  assert.match(
    contentsPageSrc,
    /appendUniqueByKey\(prev, res\.data, x => x\.pk\)/,
    "渲染态赞同列表必须与缓存同样去重"
  );
  const questionsPageSrc = read("apps/web/src/pages/QuestionsPage.tsx");
  assert.match(questionsPageSrc, /<ReadAuthNotice error=\{loadError\} \/>/, "问题详情必须给出私有读引导");
  const followingDetailSrc = followingSrc.slice(followingSrc.indexOf("function FollowedUserDetail"));
  assert.match(followingDetailSrc, /<ReadAuthNotice error=\{loadError\} \/>/, "有缓存数据的 loadError 卡片必须给出私有读引导");

  // 4) CollectionDetailPage：恢复标记必须位于 setTimeout 回调内且在 window.scrollTo 之前
  const collectionSrc = read("apps/web/src/pages/CollectionDetailPage.tsx");
  const timerIdx = collectionSrc.indexOf("scrollTimer = setTimeout(");
  assert.ok(timerIdx >= 0, "必须用定时器恢复滚动位置");
  const callbackSlice = collectionSrc.slice(timerIdx, timerIdx + 400);
  const markIdx = callbackSlice.indexOf("restoredScrollRef.current = true;");
  const scrollIdx = callbackSlice.indexOf("window.scrollTo");
  assert.ok(markIdx > 0, "恢复标记必须位于 setTimeout 回调内");
  assert.ok(markIdx < scrollIdx, "恢复标记必须在 window.scrollTo 之前");

  // 5) PasswordPromptModal：Tab/Shift+Tab 焦点陷阱 + 关闭后归还焦点
  const modalSrc = read("apps/web/src/components/PasswordPromptModal.tsx");
  assert.match(modalSrc, /e\.key !== "Tab"/);
  assert.match(modalSrc, /e\.shiftKey/);
  assert.match(modalSrc, /last\.focus\(\)/);
  assert.match(modalSrc, /first\.focus\(\)/);
  assert.match(modalSrc, /previousFocusRef\.current = document\.activeElement/);
  assert.match(modalSrc, /prev\.focus\(\)/);
});

test("[AUDIT-R5D] QuestionsPage 分页耗尽按原始响应判定；deploy.yml 历史 tag 跳过固定分支 Pages Hook", async () => {
  // 1) QuestionsPage：hasMore 独立保存，不能依赖去重后的列表长度
  const questionsSrc = read("apps/web/src/pages/QuestionsPage.tsx");
  const storeSrc = read("apps/web/src/lib/store.ts");
  assert.match(storeSrc, /hasMore: true,/);
  assert.match(storeSrc, /questionsStore\.hasMore = true;/);
  assert.match(questionsSrc, /const \[hasMore, setHasMore\] = useState\(questionsStore\.hasMore\);/);
  // 分页耗尽标记只能在请求成功后更新：请求前提前复位会让「刷新/搜索失败」时
  // 旧列表重新冒出「加载更多」，点下去只会请求没有数据的下一页
  assert.doesNotMatch(
    questionsSrc,
    /if \(p === 1\) \{[\s\S]{0,220}setHasMore\(true\);[\s\S]{0,80}questionsStore\.hasMore = true;/,
    "不得在请求成功前重置 hasMore"
  );
  const questionsCode = questionsSrc
    .split("\n")
    .filter(l => !/^\s*(\/\/|\*)/.test(l))
    .join("\n");
  assert.equal(
    (questionsCode.match(/setHasMore\(true\)/g) || []).length,
    0,
    "请求前不得再出现 setHasMore(true)（注释里的说明不算）"
  );
  // 唯一的写入点必须在成功分支里（nextHasMore 之后、catch 之前）
  const nextIdx = questionsCode.indexOf("const nextHasMore =");
  const setIdx = questionsCode.indexOf("setHasMore(nextHasMore);");
  const catchIdx = questionsCode.indexOf("} catch (e: any) {");
  assert.ok(nextIdx > 0 && setIdx > nextIdx && catchIdx > setIdx, "hasMore 只能在请求成功后更新");
  assert.match(questionsSrc, /\{!isLoading && rows\.length > 0 && hasMore && \(/);
  const stalePaginationLines = questionsSrc
    .split("\n")
    .filter(l => /rows\.length < total/.test(l) && !/^\s*(\/\/|\*)/.test(l));
  assert.equal(stalePaginationLines.length, 0, "不得再用去重后的长度判断分页（注释里的说明不算）");

  // 直接执行源码里的耗尽判定表达式
  const exprMatch = /const nextHasMore = ([^;]+);/.exec(questionsSrc);
  assert.ok(exprMatch, "必须按响应原始条数 + total 判定分页耗尽");
  const evalHasMore = o => vm.runInNewContext(`(${exprMatch[1]})`, o);
  assert.equal(
    evalHasMore({ res: { data: new Array(50).fill({}), total: 51 }, p: 2 }),
    false,
    "第二页只返回第一页已有的问题（去重后长度不变）时不得继续翻页"
  );
  assert.equal(evalHasMore({ res: { data: new Array(50).fill({}), total: 200 }, p: 2 }), true);
  assert.equal(evalHasMore({ res: { data: new Array(10).fill({}), total: 200 }, p: 1 }), false, "不足 50 条即视为耗尽");
  assert.equal(evalHasMore({ res: { data: new Array(50).fill({}) }, p: 1 }), true, "无 total 时按满页继续");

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

test("[AUDIT-R5F] 详情正文读侧契约：两处读取都带 validateForCache，缓存命中同样校验并自愈（不轮换缓存键）", async () => {
  const contentsSrc = read("apps/worker/src/routes/contents.ts");
  const cacheSrc = read("apps/worker/src/utils/r2-cache.ts");

  // 1) 详情页两处正文读取都必须带 validateForCache：0 字节空正文不得进 1 年 immutable 缓存
  assert.equal(
    (contentsSrc.match(/validateForCache: text => text\.length > 0/g) || []).length,
    2,
    "带 hash 的新 key 与历史旧 key 读取都必须校验"
  );

  // 2) r2-cache：内存命中与边缘命中都必须校验，无效条目驱逐/删除后穿透回源
  assert.match(cacheSrc, /async function isCacheTextValid\(/);
  assert.match(
    cacheSrc,
    /const fromMemory = readMemory\(memKey, bucket\);\s*\n\s*if \(fromMemory !== null\) \{\s*\n\s*if \(await isCacheTextValid\(fromMemory, opts\.validateForCache\)\) return fromMemory;[\s\S]{0,220}evictMemory\(memKey\);\s*\n\s*\}/,
    "内存命中的无效条目必须驱逐并继续回源"
  );
  assert.match(
    cacheSrc,
    /const text = await hit\.text\(\);\s*\n\s*if \(await isCacheTextValid\(text, opts\.validateForCache\)\) \{[\s\S]{0,340}return text;\s*\n\s*\}/,
    "边缘命中的无效条目不得直接返回"
  );
  assert.match(cacheSrc, /await \(edge as any\)\.delete\?\.\(cacheUrl\)/, "无效的边缘条目必须被删除以自愈跨机房旧缓存");
  assert.match(
    cacheSrc,
    /if \(!\(await isCacheTextValid\(text, opts\.validateForCache\)\)\) return text;/,
    "回源路径必须复用同一个校验 helper"
  );

  // 3) 自愈不得靠轮换缓存键版本：那会让全球合法热正文的 1 年缓存冷启动失效
  assert.doesNotMatch(contentsSrc, /cacheVersion/, "详情正文读取不得引入 cacheVersion 轮换");
});

test("[AUDIT-R5G] CommentTree：degraded 非空楼中楼收起再展开必须重新发起请求", async () => {
  const treeSrc = read("apps/web/src/components/CommentTree.tsx");
  const apiSrc = read("apps/web/src/lib/api.ts");
  const codeLines = treeSrc
    .split("\n")
    .filter(l => !/^\s*(\/\/|\*)/.test(l))
    .join("\n");

  // 1) 静态：防重条件只允许 loadedRef / inFlightRef，降级结果不得被 children.length 锁死
  assert.match(codeLines, /if \(loadedRef\.current \|\| inFlightRef\.current\) return;/);
  assert.equal(
    (codeLines.match(/children\.length > 0/g) || []).length,
    0,
    "展开防重不得再依赖 children.length（降级非空结果必须可重试）"
  );
  assert.match(codeLines, /if \(!res\.degraded\) loadedRef\.current = true;/);
  assert.equal(
    (codeLines.match(/loadedRef\.current = true/g) || []).length,
    1,
    "只有非降级成功响应才能置 loadedRef.current = true"
  );
  assert.match(apiSrc, /return api<\{ data: any\[\]; degraded\?: boolean \}>/);

  // 2) 行为：直接执行源码里的展开防重表达式
  const guardMatch = /if \((loadedRef\.current \|\| inFlightRef\.current)\) return;/.exec(codeLines);
  assert.ok(guardMatch, "必须能提取展开防重表达式");
  const shouldSkipRefetch = state => vm.runInNewContext(`(${guardMatch[1]})`, state);

  // 降级响应（degraded:true + 非空历史行）：loadedRef 保持 false，收起再展开必须重新请求
  assert.equal(
    shouldSkipRefetch({ loadedRef: { current: false }, inFlightRef: { current: false } }),
    false,
    "降级非空结果收起再展开必须重新发起请求"
  );
  // 非降级成功响应（含空楼中楼）：loadedRef=true，不再重复请求
  assert.equal(
    shouldSkipRefetch({ loadedRef: { current: true }, inFlightRef: { current: false } }),
    true,
    "已完整加载过（含空楼中楼）不得重复请求"
  );
  // 请求在途：不得重复请求
  assert.equal(
    shouldSkipRefetch({ loadedRef: { current: false }, inFlightRef: { current: true } }),
    true,
    "请求在途时不得重复请求"
  );
});

test("[AUDIT-R5H] ai-assess 代次隔离 + store 写移出 updater；PasswordPromptModal 双击不串关；store setter 保引用；saveTarget 复位 loadingTargets", async () => {
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const webRequire = createRequire(path.join(ROOT, "apps", "web", "package.json"));
  const tsMod = await import(pathToFileURL(webRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const transpile = src =>
    ts.transpileModule(src, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        jsx: ts.JsxEmit.ReactJSX
      }
    }).outputText;

  // ---------- 1) ai-assess：代次隔离 + store 写移出 updater ----------
  const aiAssessSrc = read("apps/web/src/lib/ai-assess.ts");
  assert.match(aiAssessSrc, /import \{ getStoreGeneration, recommendStore \} from "\.\/store\.js";/);
  assert.match(aiAssessSrc, /const gen = getStoreGeneration\(\);/);
  assert.match(
    aiAssessSrc,
    /if \(!needAuth\) throw err;\s*\n\s*\/\/[^\n]*\n\s*if \(gen !== getStoreGeneration\(\)\) return;\s*\n\s*const input = await requestWriteToken\(/,
    "弹密码框之前必须复核代次（清除口令后旧的 401/403 不得再弹窗）"
  );
  assert.match(
    aiAssessSrc,
    /if \(!trimmed\) return;\s*\n\s*\/\/[^\n]*\n\s*if \(gen !== getStoreGeneration\(\)\) return;\s*\n\s*res = await callAssess\(trimmed\);/,
    "发出带口令的重试请求之前必须复核代次"
  );
  assert.match(
    aiAssessSrc,
    /res = await callAssess\(trimmed\);\s*\n\s*if \(gen !== getStoreGeneration\(\)\) return;\s*\n\s*safeSetWriteToken\(trimmed\);/,
    "写入本地口令前必须复核代次"
  );
  assert.match(
    aiAssessSrc,
    /recommendStore\.aiCache\[pk\] = res\.ai;\s*\n\s*setAiResults\(prev => \(\{ \.\.\.prev, \[pk\]: res\.ai \}\)\);/,
    "store 写入必须在 updater 之外（updater 保持纯函数）"
  );

  const aiJs = transpile(aiAssessSrc)
    .replace(/^\s*import\s+[^;]+;\s*$/gm, "")
    .replace(/\bexport\s+/g, "");
  const makeAiCtx = () => {
    const state = {
      gen: 0,
      store: {},
      alerts: [],
      ls: new Map(),
      setResultsCalls: [],
      loadingSet: new Set(),
      promptCalls: 0,
      apiCalls: 0,
      apiHandler: null,
      apiBehavior: "ok",
      promptValue: null
    };
    const ctx = vm.createContext({
      // apiHandler(callNo, path, opts) 优先；否则按 apiBehavior 走默认成功 / 401
      api: async (p, opts) => {
        state.apiCalls += 1;
        if (state.apiHandler) return state.apiHandler(state.apiCalls, p, opts);
        if (state.apiBehavior === "401") throw new Error("401 Unauthorized");
        return { ai: { model: "m", analysis: "ok" } };
      },
      requestWriteToken: async () => {
        state.promptCalls += 1;
        return state.promptValue;
      },
      localStorage: { setItem: (k, v) => state.ls.set(k, v) },
      alert: msg => state.alerts.push(String(msg)),
      recommendStore: { aiCache: state.store },
      getStoreGeneration: () => state.gen
    });
    vm.runInContext(`${aiJs}\nglobalThis.__assess = assessContentRisk;`, ctx);
    return { ctx, state };
  };

  // 1a) 正常成功：store 写入 + 纯 updater（重复调用 updater 不得再写 store）
  {
    const { ctx, state } = makeAiCtx();
    state.apiBehavior = "ok";
    await ctx.__assess({
      pk: "answer:1",
      aiResults: {},
      aiLoadingSetRef: { current: state.loadingSet },
      setAiLoadingPks: () => {},
      setAiResults: fn => state.setResultsCalls.push(fn)
    });
    assert.deepEqual(Object.keys(state.store), ["answer:1"], "成功响应必须写入 recommendStore.aiCache");
    assert.equal(state.setResultsCalls.length, 1);
    const updater = state.setResultsCalls[0];
    assert.equal(typeof updater, "function");
    // 纯函数：updater 不得触碰 store
    delete state.store["answer:1"];
    const first = updater({});
    const second = updater({ other: 1 });
    assert.deepEqual(Object.keys(state.store), [], "updater 必须是纯函数，不得再写 store");
    assert.equal(first["answer:1"].model, "m");
    assert.equal(second.other, 1);
    assert.equal(state.alerts.length, 0);
  }

  // 1b) 请求在途时清除口令（代次自增）：不得写 store、不得 setAiResults、不得弹窗
  {
    const { ctx, state } = makeAiCtx();
    state.apiBehavior = "ok";
    state.gen = 0;
    const pending = ctx.__assess({
      pk: "answer:2",
      aiResults: {},
      aiLoadingSetRef: { current: state.loadingSet },
      setAiLoadingPks: () => {},
      setAiResults: fn => state.setResultsCalls.push(fn)
    });
    state.gen = 1; // clearAllStores()
    await pending;
    assert.deepEqual(Object.keys(state.store), [], "代次变化后旧响应不得回灌 store");
    assert.equal(state.setResultsCalls.length, 0, "代次变化后不得再 setAiResults");
    assert.equal(state.alerts.length, 0, "代次变化后不得弹窗");
  }

  // 1c) 401 → prompt → 重试成功，但重试响应在途时清除口令：不得写口令 / 结果 / 弹窗
  {
    const { ctx, state } = makeAiCtx();
    state.gen = 0;
    state.promptValue = "  rec-secret  ";
    let resolveRetry;
    const retryPromise = new Promise(resolve => {
      resolveRetry = resolve;
    });
    // 第 1 次抛 401；第 2 次（带口令重试）返回挂起中的 deferred，成功结果稍后 resolve
    state.apiHandler = callNo => {
      if (callNo === 1) throw new Error("401 Unauthorized");
      return retryPromise;
    };
    const pending = ctx.__assess({
      pk: "answer:3",
      aiResults: {},
      aiLoadingSetRef: { current: state.loadingSet },
      setAiLoadingPks: () => {},
      setAiResults: fn => state.setResultsCalls.push(fn)
    });
    // 等到密码框已弹出、带口令的重试请求已发出
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(state.promptCalls, 1, "首次 401 必须弹一次密码框");
    assert.equal(state.apiCalls, 2, "输入口令后必须发出重试请求");
    state.gen = 1; // clearAllStores()：重试响应仍在途
    resolveRetry({ ai: { model: "m", analysis: "ok" } });
    await pending;
    assert.equal(state.ls.has("cookie_write_token"), false, "代次变化后不得写入本地口令");
    assert.equal(Object.keys(state.store).length, 0, "代次变化后不得回灌 store");
    assert.equal(state.setResultsCalls.length, 0, "代次变化后不得再 setAiResults");
    assert.equal(state.alerts.length, 0, "代次变化后不得弹窗");
  }

  // 1d) 首次请求在途时清除口令：401 响应到达后绝不得弹密码框、也不得发重试
  {
    const { ctx, state } = makeAiCtx();
    state.gen = 0;
    state.promptValue = "  rec-secret  ";
    let rejectFirst;
    const firstPromise = new Promise((_resolve, reject) => {
      rejectFirst = reject;
    });
    firstPromise.catch(() => {});
    state.apiHandler = () => firstPromise;
    const pending = ctx.__assess({
      pk: "answer:4",
      aiResults: {},
      aiLoadingSetRef: { current: state.loadingSet },
      setAiLoadingPks: () => {},
      setAiResults: fn => state.setResultsCalls.push(fn)
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(state.apiCalls, 1, "首次请求已发出");
    state.gen = 1; // clearAllStores()：首次请求仍在途
    rejectFirst(new Error("401 Unauthorized"));
    await pending;
    assert.equal(state.promptCalls, 0, "清除口令后旧的 401 绝不得再弹密码框");
    assert.equal(state.apiCalls, 1, "不得发出带旧口令的重试请求");
    assert.equal(state.ls.has("cookie_write_token"), false);
    assert.equal(state.alerts.length, 0, "代次变化后不得弹窗");
  }

  // ---------- 2) PasswordPromptModal：双击/重复关闭不得串关队列下一任务 ----------
  const modalSrc = read("apps/web/src/components/PasswordPromptModal.tsx");
  assert.match(modalSrc, /const resolvedTasksRef = useRef<WeakSet<PromptTask>>\(new WeakSet\(\)\);/);
  assert.match(modalSrc, /const closeTask = \(target: PromptTask \| null, result: string \| null\) => \{/);
  assert.match(
    modalSrc,
    /if \(!target \|\| resolvedTasksRef\.current\.has\(target\)\) return;\s*\n\s*resolvedTasksRef\.current\.add\(target\);[\s\S]{0,200}target\.resolve\(result\);\s*\n\s*setQueue\(prev => prev\.filter\(item => item !== target\)\);/,
    "resolve 必须在 setQueue 之外，且同一任务只允许 resolve 一次"
  );
  assert.match(
    modalSrc,
    /for \(const item of queueRef\.current\) \{\s*\n\s*if \(resolvedTasksRef\.current\.has\(item\)\) continue;\s*\n\s*resolvedTasksRef\.current\.add\(item\);\s*\n\s*item\.resolve\(null\);/,
    "卸载清理必须跳过已 resolve 的任务"
  );
  const closeStart = modalSrc.indexOf("const closeTask = (target: PromptTask | null, result: string | null) => {");
  const closeEnd = modalSrc.indexOf("\n  };", closeStart);
  assert.ok(closeStart > 0 && closeEnd > closeStart, "必须能提取 closeTask");
  const closeJs = transpile(modalSrc.slice(closeStart, closeEnd + 5));

  {
    const taskA = { message: "A", resolved: [], resolve: v => taskA.resolved.push(v) };
    const taskB = { message: "B", resolved: [], resolve: v => taskB.resolved.push(v) };
    let queue = [taskA, taskB];
    const ctx = vm.createContext({
      resolvedTasksRef: { current: new WeakSet() },
      setQueue: fn => {
        queue = fn(queue);
      },
      setValue: () => {}
    });
    vm.runInContext(`${closeJs}\nglobalThis.__closeTask = closeTask;`, ctx);
    ctx.__closeTask(taskA, "secret");
    // 双击：第二次调用必须完全无效（不得 resolve 两次，也不得把队列下一个任务关掉）
    ctx.__closeTask(taskA, "secret");
    ctx.__closeTask(taskA, null);
    assert.deepEqual(taskA.resolved, ["secret"], "同一任务只允许 resolve 一次");
    assert.equal(queue.length, 1);
    assert.equal(queue[0], taskB, "绝不得串关队列里的下一个任务");
    assert.deepEqual(taskB.resolved, [], "下一个任务不得被提前 resolve");
  }

  // ---------- 3) store.ts：setter 必须保持同一 Proxy 引用并走内置 FIFO ----------
  const storeSrc = read("apps/web/src/lib/store.ts");
  assert.match(
    storeSrc,
    /set aiCache\(val: Record<string, any>\) \{[\s\S]{0,400}if \(val === _recommendAiCache\) return;[\s\S]{0,400}clearRecord\(_recommendAiCache\);/,
    "setter 必须先挡自赋值，再就地清空既有 Proxy（不得替换引用）"
  );
  assert.match(
    storeSrc,
    /set similarCache\(val: Record<string, any\[\]>\) \{\s*\n\s*if \(val === _recommendSimilarCache\) return;\s*\n\s*clearRecord\(_recommendSimilarCache\);/,
    "similarCache 同样必须先挡自赋值"
  );
  const aiSetterSrc = storeSrc
    .slice(storeSrc.indexOf("set aiCache("), storeSrc.indexOf("get similarCache("))
    .split("\n")
    .filter(l => !/^\s*(\/\/|\*)/.test(l))
    .join("\n");
  const similarSetterSrc = storeSrc
    .slice(storeSrc.indexOf("set similarCache("), storeSrc.indexOf("\n};", storeSrc.indexOf("set similarCache(")))
    .split("\n")
    .filter(l => !/^\s*(\/\/|\*)/.test(l))
    .join("\n");
  assert.doesNotMatch(aiSetterSrc, /_recommendAiCache = createBoundedCache/, "setter 不得替换 Proxy 引用");
  assert.doesNotMatch(aiSetterSrc, /trimRecordFifo/, "setter 不得再走基于 Object.keys 的重排（注释里的说明不算）");
  assert.doesNotMatch(similarSetterSrc, /_recommendSimilarCache = createBoundedCache/, "setter 不得替换 Proxy 引用");
  assert.doesNotMatch(similarSetterSrc, /trimRecordFifo/, "setter 不得再走基于 Object.keys 的重排（注释里的说明不算）");

  {
    const storeJs = transpile(storeSrc).replace(/\bexport\s+/g, "");
    const ctx = vm.createContext({});
    vm.runInContext(`${storeJs}\nglobalThis.__store = { recommendStore, clearAllStores };`, ctx);
    const aiRef = ctx.__store.recommendStore.aiCache;
    const similarRef = ctx.__store.recommendStore.similarCache;

    ctx.__store.recommendStore.aiCache = { "10": { a: 1 }, "9": { b: 2 }, "2": { c: 3 } };
    assert.equal(ctx.__store.recommendStore.aiCache, aiRef, "setter 必须保持同一引用（持有旧引用的闭包仍可见）");
    assert.equal(Object.keys(aiRef).length, 3);

    // 逐键写入走 Proxy 内置 Set 的 FIFO：非数字键按插入顺序淘汰（不再被 Object.keys 重排）
    const big = {};
    for (let i = 0; i < 60; i++) big[`k${i}`] = i;
    ctx.__store.recommendStore.similarCache = big;
    assert.equal(ctx.__store.recommendStore.similarCache, similarRef, "similarCache 同样必须保引用");
    const keys = Object.keys(similarRef);
    assert.equal(keys.length, 50, "必须受 MAX_STORE_CACHE_ENTRIES 约束");
    assert.equal(keys[0], "k10", "必须按插入顺序淘汰最早的 10 个键");
    assert.equal(keys[49], "k59");

    // 自赋值（recommendStore.aiCache = recommendStore.aiCache）必须原样保留缓存
    ctx.__store.recommendStore.aiCache = { a: { v: 1 }, b: { v: 2 } };
    ctx.__store.recommendStore.aiCache = ctx.__store.recommendStore.aiCache;
    assert.equal(Object.keys(aiRef).length, 2, "aiCache 自赋值不得清空缓存");
    ctx.__store.recommendStore.similarCache = { x: [1], y: [2] };
    ctx.__store.recommendStore.similarCache = ctx.__store.recommendStore.similarCache;
    assert.equal(Object.keys(similarRef).length, 2, "similarCache 自赋值不得清空缓存");
    assert.equal(ctx.__store.recommendStore.aiCache, aiRef, "自赋值后引用仍不变");

    // clearAllStores 不得替换引用
    ctx.__store.clearAllStores();
    assert.equal(ctx.__store.recommendStore.aiCache, aiRef, "clearAllStores 不得替换 Proxy 引用");
    assert.deepEqual(Object.keys(aiRef), []);
  }

  // ---------- 4) AuthPage：saveTarget 作废旧读取后必须同步复位 loadingTargets ----------
  const authSrc = read("apps/web/src/pages/AuthPage.tsx");
  assert.match(
    authSrc,
    /targetsInFlightRef\.current = false;\s*\n\s*\/\/[^\n]*\n\s*setLoadingTargets\(false\);\s*\n\s*setTargets\(res\.targets \|\| \[\]\);/,
    "saveTarget 必须同步复位加载态，否则页面停在「加载外部存储列表中…」"
  );
});
