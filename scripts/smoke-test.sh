#!/usr/bin/env bash
# 接口冒烟测试：对已经跑起来的 Worker 打一圈真实请求。
#
# 用法：
#   bash scripts/smoke-test.sh                      # 默认打 127.0.0.1:8788，密钥 test-secret
#   BASE_URL=http://127.0.0.1:8787 bash scripts/smoke-test.sh
#
# 前置：Worker 已启动，且 API_SECRET 与 $API_SECRET 一致。
# 注意：脚本会写入测试数据（用带时间戳的唯一 pk），结束时自动清理。
#       如果你在本地开发库上跑，清理依赖 wrangler；清理失败会打印提示。

set -o pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:8788}"
API_SECRET="${API_SECRET:-test-secret}"

STAMP="$(date +%s)"
PK="answer:smoke-$STAMP"
COLL_ID="smoke-$STAMP"
# 每轮唯一哨兵值：清理只按精确值匹配，绝不误删真实知乎 cookie 或他人持有的同步锁
SMOKE_COOKIE="z_c0=smoke-token-${STAMP}-$$; _xsrf=smoke"
SMOKE_OWNER_1="smoke-owner-${STAMP}-$$-1"
SMOKE_OWNER_2="smoke-owner-${STAMP}-$$-2"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

PASS=0
FAIL=0
COOKIE_BACKED_UP=0
BACKUP_STARTED=0
COOKIE_WRITTEN=0
RESTORE_FAILED=0
LOCK_OWNED=0
CLEANED_UP=0

# 本地 D1 操作统一走 wrangler：清理测试数据、备份/恢复真实 cookie 都依赖它
has_wrangler() {
  command -v pnpm >/dev/null 2>&1 && [ -f "$REPO_ROOT/apps/worker/wrangler.toml" ]
}

d1_exec() {
  (
    cd "$REPO_ROOT/apps/worker" || exit 1
    pnpm exec wrangler d1 execute zhihu-backup --local --yes --command "$1" >/dev/null 2>&1
  )
}

# 只读探测：需要看查询结果时用（输出留在 stdout，供 case 匹配哨兵字符串）
d1_query() {
  (
    cd "$REPO_ROOT/apps/worker" || exit 1
    pnpm exec wrangler d1 execute zhihu-backup --local --yes --command "$1" 2>/dev/null
  )
}

cleanup() {
  if [ "$CLEANED_UP" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  if has_wrangler; then
    if d1_exec "
         DELETE FROM comments WHERE content_pk='$PK';
         DELETE FROM content_versions WHERE content_pk='$PK';
         DELETE FROM upvotes WHERE content_pk='$PK';
         DELETE FROM comment_threads WHERE content_pk='$PK';
         DELETE FROM contents WHERE pk='$PK';
         DELETE FROM collection_items WHERE collection_id='$COLL_ID';
         DELETE FROM collections WHERE id='$COLL_ID';
         DELETE FROM change_events WHERE content_pk='$PK' OR entity_pk='$COLL_ID';
         -- 只删本次冒烟写入的精确哨兵值：绝不误删真实知乎 cookie 或他人持有的同步锁
         DELETE FROM app_settings WHERE key = 'zhihu_cookie' AND value = '$SMOKE_COOKIE';
    "; then
      echo "（测试数据已清理）"
    else
      echo "（清理失败：如果这是你的本地开发库，请手动删除 $PK 相关数据）"
    fi
  fi

  # 本次成功 acquire 过同步锁才释放：优先走带 owner 校验的释放接口，
  # SQL 兜底也只精确匹配本轮唯一 owner，绝不按子串删掉他人的租约。
  if [ "$LOCK_OWNED" = "1" ]; then
    LOCK_RELEASE_RES=$(curl -s -X POST "$BASE_URL/ingest/sync-lock/release" "${json[@]}" "${auth[@]}" \
      -d "{\"ownerId\":\"$SMOKE_OWNER_1\"}")
    case "$LOCK_RELEASE_RES" in
      *'"released":true'*)
        LOCK_OWNED=0
        ;;
      *)
        echo "（释放测试同步锁接口未成功，尝试 SQL 精确兜底）"
        if has_wrangler; then
          # sync_lock 的 value 是含 ownerId 的 JSON（apps/worker/src/routes/sync.ts），
          # 必须按 json_extract 精确匹配，裸值比较会删零行导致测试租约残留到过期
          d1_exec "DELETE FROM app_settings WHERE key = 'sync_lock' AND json_valid(value) = 1 AND json_extract(value, '\$.ownerId') = '$SMOKE_OWNER_1';" || true
        fi
        ;;
    esac
  fi

  # 第 9 节若覆盖过真实 cookie，用测试前备份恢复原行；
  # 只要开始过备份，退出时必须删除临时表（它可能含真实 cookie）——
  # 但恢复失败时绝不能删：这张表可能是原真实 cookie 的唯一副本。
  if [ "$BACKUP_STARTED" = "1" ]; then
    if [ "$COOKIE_BACKED_UP" = "1" ] && [ "$COOKIE_WRITTEN" = "1" ]; then
      if d1_exec "
           INSERT OR REPLACE INTO app_settings (key, value, updated_at)
             SELECT key, value, updated_at FROM _smoke_app_settings_backup WHERE key = 'zhihu_cookie';
      "; then
        echo "（已恢复测试前的真实知乎 cookie 备份）"
      else
        RESTORE_FAILED=1
        FAIL=$((FAIL + 1))
        echo "（恢复真实知乎 cookie 备份失败：已保留 _smoke_app_settings_backup，本轮冒烟按失败处理）"
        echo "        手工恢复：INSERT OR REPLACE INTO app_settings (key, value, updated_at) SELECT key, value, updated_at FROM _smoke_app_settings_backup WHERE key = 'zhihu_cookie';"
        echo "        确认恢复后再删除备份表：DROP TABLE IF EXISTS _smoke_app_settings_backup;"
      fi
    fi
    # 仅在「无需恢复」或「恢复成功」时才允许删除备份表
    if [ "$RESTORE_FAILED" = "0" ] && has_wrangler; then
      d1_exec "DROP TABLE IF EXISTS _smoke_app_settings_backup;" || true
    fi
  fi
  # 恢复失败必须让整轮冒烟以非零码退出（EXIT trap 里也要保留非零退出码）
  if [ "$RESTORE_FAILED" = "1" ]; then
    exit 1
  fi
}

trap cleanup EXIT
trap 'exit 130' INT TERM HUP

ok()   { echo "  PASS  $1"; PASS=$((PASS + 1)); }
bad()  { echo "  FAIL  $1"; [ -n "$2" ] && echo "        $2"; FAIL=$((FAIL + 1)); }

expect_eq() {
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "got=[$2] want=[$3]"; fi
}

expect_contains() {
  case "$2" in
    *"$3"*) ok "$1" ;;
    *) bad "$1" "missing [$3] in: $(echo "$2" | head -c 220)" ;;
  esac
}

auth=(-H "authorization: Bearer $API_SECRET")
json=(-H "content-type: application/json")

echo "== 1. 健康检查 =="
expect_eq "GET /api/health" "$(curl -s "$BASE_URL/api/health")" '{"ok":true}'

echo "== 2. 写接口鉴权 fail-closed =="
BODY='{"sourceType":"answer","sourceId":"x","sourceUrl":"https://www.zhihu.com/question/1/answer/1","contentHtml":"<p>x</p>"}'
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE_URL/ingest/content" "${json[@]}" -d "$BODY")
expect_eq "无 token → 401" "$C" "401"
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE_URL/ingest/content" "${json[@]}" "${auth[@]}" -H "authorization: Bearer wrong" -d "$BODY")
expect_eq "错 token → 401" "$C" "401"

echo "== 3. 内容写入 =="
CONTENT=$(cat <<JSON
{"sourceType":"answer","sourceId":"smoke-$STAMP","sourceUrl":"https://www.zhihu.com/question/1/answer/smoke-$STAMP",
 "title":"smoke-title-v1","author":{"name":"smoke","urlToken":"smoke"},
 "contentHtml":"<p>smoke-body-v1</p>","contentMd":"","excerpt":"",
 "voteupCount":1,"commentCount":0,
 "createdTime":"2026-10-18T00:00:00.000Z","updatedTime":"2026-10-18T00:00:00.000Z"}
JSON
)
R=$(curl -s -X POST "$BASE_URL/ingest/content" "${json[@]}" "${auth[@]}" -d "$CONTENT")
expect_contains "created:true" "$R" '"created":true'
expect_contains "返回 hash" "$R" '"hash"'

echo "== 4. 列表与详情 =="
R=$(curl -s "$BASE_URL/api/contents?page=1" "${auth[@]}")
expect_contains "列表含该条目" "$R" "smoke-title-v1"
expect_contains "列表带 author_avatar 字段" "$R" 'author_avatar'
R=$(curl -s "$BASE_URL/api/contents/$PK" "${auth[@]}")
expect_contains "详情正文从 R2 注入" "$R" 'smoke-body-v1'
expect_contains "详情带 content_hash" "$R" 'content_hash'

echo "== 5. 内容更新（batch 原子路径）=="
UPD=$(cat <<JSON
{"sourceType":"answer","sourceId":"smoke-$STAMP","sourceUrl":"https://www.zhihu.com/question/1/answer/smoke-$STAMP",
 "title":"smoke-title-v2","author":{"name":"smoke","urlToken":"smoke"},
 "contentHtml":"<p>smoke-body-v2</p>","contentMd":"","excerpt":"",
 "voteupCount":42,"commentCount":5,
 "createdTime":"2026-10-18T00:00:00.000Z","updatedTime":"2026-10-18T01:00:00.000Z"}
JSON
)
R=$(curl -s -X POST "$BASE_URL/ingest/content" "${json[@]}" "${auth[@]}" -d "$UPD")
expect_contains "changed:true" "$R" '"changed":true'
expect_contains "created:false" "$R" '"created":false'
R=$(curl -s "$BASE_URL/api/contents/$PK" "${auth[@]}")
expect_contains "标题已更新" "$R" 'smoke-title-v2'
expect_contains "正文已更新" "$R" 'smoke-body-v2'
expect_contains "计数已更新" "$R" '"voteup_count":42'
expect_contains "产生版本快照" "$R" 'snapshot_at'

echo "== 6. 评论批量与 partial 防误删 =="
CM5=$(node - "$STAMP" <<'JS'
// 不用 python3：Windows 上它常是 Store 假 stub，跑起来无输出导致 curl 发空请求。
// 注意：这里刻意复刻 python json.dumps 的默认分隔符（", " / ": "），
// 输出须与旧版逐字节一致——下方 sed 按 '"partial": true'（带空格）精确匹配。
const dumps = (v) => {
  if (Array.isArray(v)) return `[${v.map(dumps).join(", ")}]`;
  if (v !== null && typeof v === "object") {
    return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${dumps(x)}`).join(", ")}}`;
  }
  return JSON.stringify(v);
};

const s = process.argv[2];
const cs = [];
for (let i = 1; i <= 5; i++) {
  cs.push({
    id: `smoke-${s}-c${i}`, parentId: null, author: `u${i}`, authorAvatar: "",
    beReplied: null, content: `comment-${i}`, img: "",
    time: "2026-10-18T00:00:00.000Z", location: "", likes: i,
    isAuthor: false, isTop: false, isFeatured: false
  });
}
console.log(dumps({ contentPk: `answer:smoke-${s}`, comments: cs, partial: false }));
JS
)
R=$(curl -s -X POST "$BASE_URL/ingest/comments" "${json[@]}" "${auth[@]}" -d "$CM5")
expect_contains "首次写入 added:5" "$R" '"added":5'

CM2_PARTIAL=$(node - "$STAMP" <<'JS'
// 同上：node 替代 python3，分隔符保持与 json.dumps 一致，sed 才能命中
const dumps = (v) => {
  if (Array.isArray(v)) return `[${v.map(dumps).join(", ")}]`;
  if (v !== null && typeof v === "object") {
    return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${dumps(x)}`).join(", ")}}`;
  }
  return JSON.stringify(v);
};

const s = process.argv[2];
const cs = [];
for (let i = 1; i <= 2; i++) {
  cs.push({
    id: `smoke-${s}-c${i}`, parentId: null, author: `u${i}`, authorAvatar: "",
    beReplied: null, content: `comment-${i}`, img: "",
    time: "2026-10-18T00:00:00.000Z", location: "", likes: i,
    isAuthor: false, isTop: false, isFeatured: false
  });
}
console.log(dumps({ contentPk: `answer:smoke-${s}`, comments: cs, partial: true }));
JS
)
R=$(curl -s -X POST "$BASE_URL/ingest/comments" "${json[@]}" "${auth[@]}" -d "$CM2_PARTIAL")
expect_contains "partial=true 不删任何评论" "$R" '"deleted":0'

CM2_FULL=$(echo "$CM2_PARTIAL" | sed 's/"partial": true/"partial": false/')
R=$(curl -s -X POST "$BASE_URL/ingest/comments" "${json[@]}" "${auth[@]}" -d "$CM2_FULL")
expect_contains "partial=false 对账删除 3 条" "$R" '"deleted":3'

echo "== 7. 收藏夹快照 =="
COLL=$(cat <<JSON
{"collection":{"id":"$COLL_ID","title":"smoke-collection","ownerToken":"smoke","updatedTime":""},
 "incremental":false,
 "items":[{"sourceType":"answer","sourceId":"smoke-$STAMP","title":"smoke-title-v2",
           "authorName":"smoke","sourceUrl":"https://www.zhihu.com/question/1/answer/smoke-$STAMP"}]}
JSON
)
R=$(curl -s -X POST "$BASE_URL/ingest/collection-snapshot" "${json[@]}" "${auth[@]}" -d "$COLL")
expect_contains "快照写入 added:1" "$R" '"added":1'
R=$(curl -s "$BASE_URL/api/collections" "${auth[@]}")
expect_contains "收藏夹可读" "$R" 'smoke-collection'

echo "== 8. 赞同与统计 =="
R=$(curl -s -X POST "$BASE_URL/ingest/upvote" "${json[@]}" "${auth[@]}" \
  -d "{\"contentPk\":\"$PK\",\"upvoteTime\":\"2026-10-18T00:00:00.000Z\"}")
expect_contains "首次赞同 created:true" "$R" '"created":true'
R=$(curl -s "$BASE_URL/api/upvotes?page=1" "${auth[@]}")
expect_contains "赞同列表可读" "$R" 'smoke-title'
R=$(curl -s "$BASE_URL/api/stats" "${auth[@]}")
expect_contains "统计接口可用" "$R" '"total_contents"'

echo "== 9. cookie 表单 =="
# 本地开发库可能已经登录了真实知乎账号：先备份 app_settings 里的真实 cookie，
# 结束时只删除本次写入的 smoke 假值并恢复备份，绝不误删真实登录态。
# 状态探测严格 fail-closed：必须拿到 HTTP 2xx（curl -fsS）且整段 JSON 可解析成对象，
# 才允许判定「库里没有真实 cookie」；截断响应（连接在发出 "hasCookie":false 后断开）
# 绝不能被当成合法证据，否则会无备份地覆盖真实 cookie。
STATUS_BEFORE=""
HAS_DB_COOKIE=1
STATUS_KIND=""
if STATUS_RESPONSE=$(curl -fsS "$BASE_URL/api/auth/zhihu-status" "${auth[@]}" 2>/dev/null) &&
  STATUS_KIND=$(node -e '
    let v;
    try { v = JSON.parse(process.argv[1]); } catch { process.exit(1); }
    if (!v || typeof v !== "object" || Array.isArray(v)) process.exit(1);
    if (v.source === "db") { console.log("db"); process.exit(0); }
    if (v.hasCookie === false || v.source === "env" || v.source === "none") { console.log("non-db"); process.exit(0); }
    process.exit(1);
  ' "$STATUS_RESPONSE" 2>/dev/null); then
  STATUS_BEFORE="$STATUS_RESPONSE"
  if [ "$STATUS_KIND" = "non-db" ]; then
    HAS_DB_COOKIE=0
  fi
fi
ALLOW_COOKIE_WRITE=1
BACKUP_PROBE_OK=0
PENDING_BACKUP=0
if has_wrangler; then
  # 上一次运行恢复失败时会保留 _smoke_app_settings_backup：先探测是否仍有未恢复的
  # zhihu_cookie 备份，绝不能清空它（清空后原真实 cookie 就再也找不回来了）。
  # 严格 fail-closed：探测本身失败（wrangler/D1 抖动）时绝不能当成「没有未恢复备份」，
  # 否则后面的 DELETE FROM _smoke_app_settings_backup 会抹掉真实 cookie 的唯一副本。
  # 第一步用 sqlite_master 判断备份表是否存在（表不存在时查询会直接报错，必须区分）。
  TABLE_OUT=$(d1_query "SELECT CASE WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='_smoke_app_settings_backup') THEN 'SMOKE_TABLE_EXISTS' ELSE 'SMOKE_TABLE_ABSENT' END AS state;")
  if [ $? -eq 0 ]; then
    case "$TABLE_OUT" in
      *SMOKE_TABLE_ABSENT*)
        BACKUP_PROBE_OK=1
        ;;
      *SMOKE_TABLE_EXISTS*)
        PENDING_OUT=$(d1_query "SELECT CASE WHEN EXISTS (SELECT 1 FROM _smoke_app_settings_backup WHERE key = 'zhihu_cookie') THEN 'SMOKE_PENDING_BACKUP' ELSE 'SMOKE_BACKUP_EMPTY' END AS state;")
        if [ $? -eq 0 ]; then
          case "$PENDING_OUT" in
            *SMOKE_PENDING_BACKUP*) BACKUP_PROBE_OK=1; PENDING_BACKUP=1 ;;
            *SMOKE_BACKUP_EMPTY*) BACKUP_PROBE_OK=1 ;;
          esac
        fi
        ;;
    esac
  fi
fi

if [ "$PENDING_BACKUP" = "1" ]; then
  ALLOW_COOKIE_WRITE=0
  echo "  SKIP  检测到上次未恢复的 zhihu_cookie 备份（_smoke_app_settings_backup），跳过覆盖式 cookie 写入测试"
  echo "        手工恢复：INSERT OR REPLACE INTO app_settings (key, value, updated_at) SELECT key, value, updated_at FROM _smoke_app_settings_backup WHERE key = 'zhihu_cookie';"
  echo "        确认恢复后再删除备份表：DROP TABLE IF EXISTS _smoke_app_settings_backup;"
elif has_wrangler && [ "$BACKUP_PROBE_OK" != "1" ]; then
  # 探测失败/输出无法识别：状态未知就绝不 CREATE/DELETE 备份表，避免误删未恢复的真实 cookie
  ALLOW_COOKIE_WRITE=0
  echo "  SKIP  无法验证 _smoke_app_settings_backup 状态（探测失败），为防误删可能存在的未恢复备份，已跳过覆盖式 cookie 写入测试"
elif has_wrangler && [ "$BACKUP_PROBE_OK" = "1" ] && [ "$PENDING_BACKUP" = "0" ]; then
  # 先标记“备份已开始”：即使 d1_exec 中途被打断，退出时也必须 DROP 临时备份表
  BACKUP_STARTED=1
  if d1_exec "
    CREATE TABLE IF NOT EXISTS _smoke_app_settings_backup (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
    DELETE FROM _smoke_app_settings_backup;
    -- 无条件备份已有的 zhihu_cookie 行（不再用子串排除），避免真实登录态被误删
    INSERT INTO _smoke_app_settings_backup (key, value, updated_at)
      SELECT key, value, updated_at FROM app_settings
      WHERE key = 'zhihu_cookie';
  "; then
    COOKIE_BACKED_UP=1
  fi
fi

# 已有真实 DB cookie 又备份不了时，跳过会覆盖它的成功写入用例（拒绝类用例仍照跑）
if [ "$ALLOW_COOKIE_WRITE" = "1" ] && [ "$HAS_DB_COOKIE" = "1" ] && [ "$COOKIE_BACKED_UP" != "1" ]; then
  ALLOW_COOKIE_WRITE=0
  echo "  SKIP  本地库已有真实知乎 cookie 且无法用 wrangler 备份，跳过覆盖式 cookie 写入测试"
fi

# 写接口严格 fail-closed：无 Bearer 时哪怕带合法 Origin 也必须被拒绝（Origin-only 绕过已封堵）
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE_URL/api/auth/zhihu-cookie" "${json[@]}" \
  -H "origin: http://127.0.0.1:5173" -d "{\"cookieString\":\"$SMOKE_COOKIE\"}")
expect_eq "无 Bearer 仅 Origin 被拒 401" "$C" "401"
if [ "$ALLOW_COOKIE_WRITE" = "1" ]; then
  # 必须在发请求之前登记恢复责任：Worker 可能已提交覆盖但响应在返回前断开/被信号打断，
  # 若依赖响应里的 "ok":true 才置位，cleanup 会跳过恢复并丢掉原真实 cookie
  COOKIE_WRITTEN=1
  R=$(curl -s -X POST "$BASE_URL/api/auth/zhihu-cookie" "${json[@]}" "${auth[@]}" \
    -d "{\"cookieString\":\"$SMOKE_COOKIE\"}")
  expect_contains "带 Bearer 保存 cookie 成功" "$R" '"ok":true'
  R=$(curl -s "$BASE_URL/api/auth/zhihu-status" "${auth[@]}")
  expect_contains "状态 hasCookie:true" "$R" '"hasCookie":true'
  expect_contains "来源为 db" "$R" '"source":"db"'
else
  # 真实 cookie 未被覆盖：hasCookie / source=db 仍然应成立
  expect_contains "状态 hasCookie:true" "$STATUS_BEFORE" '"hasCookie":true'
  expect_contains "来源为 db" "$STATUS_BEFORE" '"source":"db"'
fi
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE_URL/api/auth/zhihu-cookie" "${json[@]}" "${auth[@]}" \
  -d '{"cookieString":"no-zc0=1"}')
expect_eq "带 Bearer 但缺 z_c0 被拒 400" "$C" "400"

echo "== 10. 两层评论（按根提交）=="
ROOT_ID="smoke-$STAMP-root1"
ROOTS=$(cat <<JSON
{"contentPk":"$PK",
 "roots":[{"id":"$ROOT_ID","author":"root-author","authorAvatar":"","content":"root-body",
           "img":"","time":"2026-10-18T00:00:00.000Z","location":"","likes":1,
           "isAuthor":false,"isTop":false,"isFeatured":false,"childCount":2,
           "children":[{"id":"smoke-$STAMP-r1c1","parentId":"$ROOT_ID","author":"c1","beReplied":null,
                        "content":"child-one","likes":0},
                       {"id":"smoke-$STAMP-r1c2","parentId":"$ROOT_ID","author":"c2","beReplied":null,
                        "content":"child-two","likes":0}],
           "isChildrenComplete":true}],
 "allRootIds":["$ROOT_ID"],"partial":false}
JSON
)
R=$(curl -s -X POST "$BASE_URL/ingest/comments-by-root" "${json[@]}" "${auth[@]}" -d "$ROOTS")
expect_contains "首次写入 1 根" "$R" '"added":1'
expect_contains "子评论落 R2 一次" "$R" '"r2Puts":1'
R=$(curl -s -X POST "$BASE_URL/ingest/comments-by-root" "${json[@]}" "${auth[@]}" -d "$ROOTS")
expect_contains "重复提交不重写 R2" "$R" '"r2Puts":0'
R=$(curl -s "$BASE_URL/api/contents/$PK/root-comments" "${auth[@]}")
expect_contains "根列表带 preview_replies" "$R" 'preview_replies'
expect_contains "预览含首条子评论" "$R" 'child-one'
R=$(curl -s "$BASE_URL/api/contents/$PK/comments/$ROOT_ID/children" "${auth[@]}")
expect_contains "子评论接口返回第 1 条" "$R" 'child-one'
expect_contains "子评论接口返回第 2 条" "$R" 'child-two'

echo "== 11. 已删除的路由 =="
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE_URL/api/contents/$PK/sync-live" "${auth[@]}")
expect_eq "sync-live 已移除 → 404" "$C" "404"

echo "== 12. 分布式同步锁 =="
# 与云端 cron / 本地脚本共用同一把租约锁：只有相同 ownerId 才能续租与释放
# owner 每轮唯一；LOCK_OWNED 必须在发 acquire 请求之前就登记：Worker 可能已拿到锁但响应在
# 返回前断开/被信号打断，若依赖响应里的 ok:true 才置位，cleanup 会跳过释放并残留 15 分钟锁。
# cleanup 严格按本轮唯一 $SMOKE_OWNER_1 校验所有权释放，拿不到锁时释放是幂等安全的。
LOCK_OWNED=1
R=$(curl -s -X POST "$BASE_URL/ingest/sync-lock/acquire" "${json[@]}" "${auth[@]}" \
  -d "{\"ownerId\":\"$SMOKE_OWNER_1\",\"source\":\"smoke-test\"}")
expect_contains "owner-1 首次 acquire 成功" "$R" '"ok":true'
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE_URL/ingest/sync-lock/acquire" "${json[@]}" "${auth[@]}" \
  -d "{\"ownerId\":\"$SMOKE_OWNER_2\",\"source\":\"smoke-test\"}")
expect_eq "owner-2 抢锁被互斥 409" "$C" "409"
R=$(curl -s -X POST "$BASE_URL/ingest/sync-lock/release" "${json[@]}" "${auth[@]}" \
  -d "{\"ownerId\":\"$SMOKE_OWNER_2\"}")
expect_contains "错误 ownerId 不释放" "$R" '"released":false'
R=$(curl -s -X POST "$BASE_URL/ingest/sync-lock/release" "${json[@]}" "${auth[@]}" \
  -d "{\"ownerId\":\"$SMOKE_OWNER_1\"}")
expect_contains "正确 ownerId 释放成功" "$R" '"released":true'
case "$R" in *'"released":true'*) LOCK_OWNED=0 ;; esac
LOCK_OWNED=1
R=$(curl -s -X POST "$BASE_URL/ingest/sync-lock/acquire" "${json[@]}" "${auth[@]}" \
  -d "{\"ownerId\":\"$SMOKE_OWNER_1\",\"source\":\"smoke-test\"}")
expect_contains "释放后可再次 acquire" "$R" '"ok":true'
R=$(curl -s -X POST "$BASE_URL/ingest/sync-lock/release" "${json[@]}" "${auth[@]}" \
  -d "{\"ownerId\":\"$SMOKE_OWNER_1\"}")
expect_contains "清理测试锁" "$R" '"released":true'
case "$R" in *'"released":true'*) LOCK_OWNED=0 ;; esac

echo ""
echo "==== PASS=$PASS  FAIL=$FAIL ===="

cleanup

[ "$FAIL" -eq 0 ] || exit 1
