/**
 * 前端 Round 4/5 安全与竞态回归测试（从 PR #15 独立拆分）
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

const apiSrc = read("apps/web/src/lib/api.ts");
const aiAssessSrc = read("apps/web/src/lib/ai-assess.ts");
const contentsSrc = read("apps/web/src/pages/ContentsPage.tsx");
const questionsSrc = read("apps/web/src/pages/QuestionsPage.tsx");
const followingSrc = read("apps/web/src/pages/FollowingPage.tsx");
const recommendSrc = read("apps/web/src/pages/RecommendPage.tsx");
const collectionSrc = read("apps/web/src/pages/CollectionDetailPage.tsx");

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
    4,
    "postUserModeWithAuth 与 users/feed/详情四处都要记录 store 代次"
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

test("[AUDIT-R5D] QuestionsPage 分页耗尽按原始响应判定", async () => {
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
