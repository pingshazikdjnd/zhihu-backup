import { dbContext } from "../../db.js";
import { validateOutboundUrl } from "../../utils/ssrf.js";
import {
  cancelResponseBodyQuietly,
  normalizeExternalEndpointUrl,
  parseCloudflareD1DatabaseId,
  readRemoteResponseBody,
  redactSecret,
  resolveEffectiveAllowLocalLoopback
} from "./remote-sql.js";
import { getExternalTargetsRaw, supportsSyncOffload } from "./store.js";
import { buildS3Url, probeExternalObjectBucket, putExternalObject } from "./s3-client.js";
import {
  isObjectStorageProvider,
  type ExternalProviderType,
  type ExternalSyncScope,
  type ExternalTargetUrlPolicy
} from "./types.js";

const initializedMirrorTargets = new Set<string>();

export function resetMirrorSchemaCache(): void {
  initializedMirrorTargets.clear();
}

const MIRROR_DDL_SQL = `CREATE TABLE IF NOT EXISTS zhihu_backup_mirror (
  scope TEXT,
  entity_key TEXT,
  payload_json TEXT,
  synced_at TEXT,
  PRIMARY KEY (scope, entity_key)
)`;

export async function forwardToExternalTargets(
  c: any,
  scope: ExternalSyncScope,
  eventPath: string,
  payload: unknown,
  entityKey: string,
  validateUrl: (c: any, url: string) => string | null
) {
  try {
    const targets = await getExternalTargetsRaw(c.env.BUCKET);
    const matched = targets.filter(t => {
      if (!t.enabled || !t.syncScopes || !t.syncScopes.includes(scope)) return false;
      const role = t.storageRole || "offload";
      if (role === "archive") return false;
      if (role === "mirror") return true;
      return !supportsSyncOffload(t, scope);
    });
    if (!matched.length) return;

    const now = new Date().toISOString();
    const payloadStr = typeof payload === "string" ? payload : JSON.stringify(payload);
    const mirrorPolicy: ExternalTargetUrlPolicy = (() => {
      try {
        const rawReqUrl = c?.req?.url;
        if (typeof rawReqUrl === "string" && rawReqUrl) {
          const h = new URL(rawReqUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
          return { allowLocalLoopback: h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0" };
        }
      } catch { /* ignore */ }
      return { allowLocalLoopback: resolveEffectiveAllowLocalLoopback() };
    })();

    await Promise.allSettled(
      matched.map(async t => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10000);
        const validateDest = (url: string, label: string): boolean => {
          const err = validateUrl(c, url);
          if (err) {
            console.warn(`[mirror:${t.name}] blocked unsafe ${label} URL: ${err}`);
            return false;
          }
          return true;
        };
        try {
          if (t.provider === "webhook") {
            const destUrl = `${t.endpointUrl.replace(/\/+$/, "")}${eventPath}`;
            if (!validateDest(destUrl, "webhook")) return;
            const res = await fetch(destUrl, {
              method: "POST",
              redirect: "manual",
              headers: {
                "Content-Type": "application/json",
                ...(t.authToken ? { Authorization: `Bearer ${t.authToken}` } : {})
              },
              body: payloadStr,
              signal: controller.signal
            });
            await cancelResponseBodyQuietly(res);
            if (!res.ok) console.warn(`[mirror:${t.name}] webhook HTTP ${res.status}`);
          } else if (t.provider === "turso") {
            const tursoBase = normalizeExternalEndpointUrl("turso", t.endpointUrl).replace(/\/+$/, "");
            const tursoUrl = `${tursoBase}/v2/pipeline`;
            if (!validateDest(tursoUrl, "turso")) return;
            const schemaKey = `${t.id}|turso|${tursoBase}|${t.databaseId ?? ""}`;
            const tursoHeaders = {
              "Content-Type": "application/json",
              ...(t.authToken ? { Authorization: `Bearer ${t.authToken}` } : {})
            };
            const sendTurso = async (withDdl: boolean) => {
              const requests: any[] = [];
              if (withDdl) {
                requests.push({ type: "execute", stmt: { sql: MIRROR_DDL_SQL } });
              }
              requests.push({
                type: "execute",
                stmt: {
                  sql: "INSERT OR REPLACE INTO zhihu_backup_mirror (scope, entity_key, payload_json, synced_at) VALUES (?, ?, ?, ?)",
                  args: [
                    { type: "text", value: String(scope) },
                    { type: "text", value: String(entityKey) },
                    { type: "text", value: payloadStr },
                    { type: "text", value: String(now) }
                  ]
                }
              });
              requests.push({ type: "close" });
              return fetch(tursoUrl, {
                method: "POST",
                redirect: "manual",
                headers: tursoHeaders,
                body: JSON.stringify({ requests }),
                signal: controller.signal
              });
            };
            const parseTursoPipelineResult = async (resp: Response, expectedExecutes: number) => {
              const rawText = await readRemoteResponseBody(resp, controller.signal, () => resp.text()).catch(() => "");
              let json: any = null;
              try {
                json = rawText ? JSON.parse(rawText) : null;
              } catch {
                json = null;
              }
              const results = Array.isArray(json?.results) ? json.results : null;
              const stmtErr = results ? results.find((r: any) => r?.type === "error") : null;
              const ok = Boolean(resp.ok && results && results.length >= expectedExecutes && !stmtErr);
              const errText = stmtErr ? JSON.stringify(stmtErr.error ?? stmtErr) : rawText;
              return { ok, errText, status: resp.status };
            };

            const needDdl = !initializedMirrorTargets.has(schemaKey);
            let res = await sendTurso(needDdl);
            let parsed = await parseTursoPipelineResult(res, needDdl ? 2 : 1);
            if (!parsed.ok && !needDdl && /no such table/i.test(parsed.errText)) {
              initializedMirrorTargets.delete(schemaKey);
              res = await sendTurso(true);
              parsed = await parseTursoPipelineResult(res, 2);
            }
            if (parsed.ok) {
              initializedMirrorTargets.add(schemaKey);
            } else {
              console.warn(
                `[mirror:${t.name}] turso failed HTTP ${parsed.status}: ${redactSecret(redactSecret(parsed.errText, t.authToken), t.accessKeyId).slice(0, 160)}`
              );
            }
          } else if (t.provider === "cloudflare_d1") {
            const ids = parseCloudflareD1DatabaseId(t.databaseId);
            if (!ids) {
              console.warn(`[mirror:${t.name}] rejected invalid cloudflare_d1 account/database id`);
              return;
            }
            const d1Base = normalizeExternalEndpointUrl("cloudflare_d1", t.endpointUrl)
              .replace(/\/+$/, "")
              .replace(/\/client\/v4$/i, "");
            const d1Url = `${d1Base}/client/v4/accounts/${encodeURIComponent(ids.accId)}/d1/database/${encodeURIComponent(ids.dbId)}/query`;
            if (!validateDest(d1Url, "cloudflare_d1")) return;
            const schemaKey = `${t.id}|cloudflare_d1|${d1Base}|${t.databaseId || ""}`;
            const d1Headers = {
              "Content-Type": "application/json",
              ...(t.authToken ? { Authorization: `Bearer ${t.authToken}` } : {})
            };
            const runD1Ddl = async (): Promise<boolean> => {
              const ddlRes = await fetch(d1Url, {
                method: "POST",
                redirect: "manual",
                headers: d1Headers,
                body: JSON.stringify({ sql: MIRROR_DDL_SQL }),
                signal: controller.signal
              });
              const ddlJson = await readRemoteResponseBody(ddlRes, controller.signal, () => ddlRes.json()).catch(() => null) as any;
              if (!ddlRes.ok || ddlJson?.success !== true) {
                console.warn(`[mirror:${t.name}] cloudflare_d1 DDL failed HTTP ${ddlRes.status}`);
                return false;
              }
              initializedMirrorTargets.add(schemaKey);
              return true;
            };
            const runD1Write = () =>
              fetch(d1Url, {
                method: "POST",
                redirect: "manual",
                headers: d1Headers,
                body: JSON.stringify({
                  sql: `INSERT OR REPLACE INTO zhihu_backup_mirror (scope, entity_key, payload_json, synced_at) VALUES (?, ?, ?, ?)`,
                  params: [String(scope), String(entityKey), payloadStr, now]
                }),
                signal: controller.signal
              });
            const parseD1WriteResult = async (resp: Response) => {
              const rawText = await readRemoteResponseBody(resp, controller.signal, () => resp.text()).catch(() => "");
              let json: any = null;
              try {
                json = rawText ? JSON.parse(rawText) : null;
              } catch {
                json = null;
              }
              const logicalErr = json?.success !== true ? JSON.stringify(json?.errors || json || "invalid JSON response") : "";
              const ok = Boolean(resp.ok && json?.success === true);
              const errText = [rawText, logicalErr].filter(Boolean).join(" ");
              return { ok, errText, status: resp.status };
            };

            const hadSchema = initializedMirrorTargets.has(schemaKey);
            if (!hadSchema && !(await runD1Ddl())) return;
            let writeRes = await runD1Write();
            let parsedWrite = await parseD1WriteResult(writeRes);
            if (hadSchema && !parsedWrite.ok && /no such table/i.test(parsedWrite.errText)) {
              initializedMirrorTargets.delete(schemaKey);
              if (!(await runD1Ddl())) return;
              writeRes = await runD1Write();
              parsedWrite = await parseD1WriteResult(writeRes);
            }
            if (!parsedWrite.ok) {
              console.warn(
                `[mirror:${t.name}] cloudflare_d1 write failed HTTP ${parsedWrite.status}: ${redactSecret(redactSecret(parsedWrite.errText, t.authToken), t.accessKeyId).slice(0, 160)}`
              );
            }
          } else if (isObjectStorageProvider(t.provider)) {
            const objectKey = `${scope}/${entityKey}.json`;
            const destUrl = buildS3Url(t, objectKey);
            if (!destUrl) {
              console.warn(`[mirror:${t.name}] rejected invalid ${t.provider} endpoint or bucket`);
              return;
            }
            if (!validateDest(destUrl, t.provider)) return;
            await putExternalObject(t, objectKey, payloadStr, {
              contentType: "application/json; charset=utf-8",
              policy: mirrorPolicy,
              signal: controller.signal
            }).catch(err => {
              console.warn(`[mirror:${t.name}] ${t.provider} write failed:`, err instanceof Error ? err.message : err);
            });
          } else if (t.provider === "supabase") {
            const supaUrl = `${t.endpointUrl.replace(/\/+$/, "")}/rest/v1/zhihu_backup_mirror?on_conflict=scope,entity_key`;
            if (!validateDest(supaUrl, "supabase")) return;
            const res = await fetch(supaUrl, {
              method: "POST",
              redirect: "manual",
              headers: {
                "Content-Type": "application/json",
                Prefer: "resolution=merge-duplicates",
                ...(t.authToken ? { apikey: t.authToken, Authorization: `Bearer ${t.authToken}` } : {})
              },
              body: JSON.stringify({
                scope,
                entity_key: entityKey,
                payload_json: payloadStr,
                synced_at: now
              }),
              signal: controller.signal
            });
            await cancelResponseBodyQuietly(res);
            if (!res.ok) console.warn(`[mirror:${t.name}] supabase HTTP ${res.status}`);
          }
        } finally {
          clearTimeout(timer);
        }
      })
    );
  } catch {
    // 镜像转发错误绝不外抛
  }
}

export function triggerExternalForward(
  c: any,
  scope: ExternalSyncScope,
  eventPath: string,
  payload: unknown,
  entityKey: string,
  validateUrl: (c: any, url: string) => string | null
) {
  const database = c.env?.DB;
  const run = () => forwardToExternalTargets(c, scope, eventPath, payload, entityKey, validateUrl);
  const promise = (database ? dbContext.run(database, run) : run()).catch(() => {});
  try {
    c.executionCtx?.waitUntil(promise);
  } catch {
    void promise;
  }
}

/** 外部存储目标真实连通性探测 */
export async function probeExternalTarget(opts: {
  provider: ExternalProviderType;
  endpointUrl: string;
  databaseId?: string;
  accessKeyId?: string;
  region?: string;
  authToken?: string;
  allowLocalLoopback?: boolean;
}): Promise<{ ok: boolean; message: string; latencyMs: number }> {
  const {
    provider,
    endpointUrl,
    databaseId,
    accessKeyId = "",
    region = "",
    authToken = "",
    allowLocalLoopback = false
  } = opts;
  const startTime = Date.now();
  let testOk = false;
  let testMsg = "";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  // 所有错误片段必须先脱敏（含 authToken、accessKeyId、URL 编码与 Bearer 片段）再截断，
  // 防止超长 Turso/Supabase JWT 或跨截断边界密钥落盘到 lastTestMsg 并在公开读模式泄露。
  const sanitizeSnippet = (raw: string, maxLen: number) =>
    redactSecret(redactSecret(raw, authToken), accessKeyId).slice(0, maxLen);
  try {
    const readTextSafe = async (res: Response) => {
      try {
        return await readRemoteResponseBody(res, controller.signal, () => res.text());
      } catch (err) {
        if (controller.signal.aborted) throw err;
        return "";
      }
    };
    const readJsonSafe = async (res: Response) => {
      try {
        return await readRemoteResponseBody(res, controller.signal, () => res.json());
      } catch (err) {
        if (controller.signal.aborted) throw err;
        return null;
      }
    };

    if (provider === "turso") {
      const tursoBase = normalizeExternalEndpointUrl("turso", endpointUrl).replace(/\/+$/, "");
      const pingUrl = `${tursoBase}/v2/pipeline`;
      const urlErr = validateOutboundUrl(pingUrl, { allowLocalLoopback, allowHttpPublic: false });
      if (urlErr) throw new Error(urlErr);
      const res = await fetch(pingUrl, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
        },
        body: JSON.stringify({
          requests: [
            { type: "execute", stmt: { sql: "SELECT 1" } },
            { type: "close" }
          ]
        }),
        signal: controller.signal
      });
      if (res.ok) {
        const json: any = await readJsonSafe(res);
        await cancelResponseBodyQuietly(res);
        const results = Array.isArray(json?.results) ? json.results : null;
        const sqlErr = results ? results.find((r: any) => r?.type === "error") : null;
        if (sqlErr) {
          testMsg = `Turso SQL 错误: ${sanitizeSnippet(JSON.stringify(sqlErr.error ?? sqlErr), 120)}`;
        } else if (!results || results.length < 1 || results[0]?.type !== "ok") {
          testMsg = `Turso 响应格式无效（非合法 Hrana JSON）`;
        } else {
          testOk = true;
          testMsg = `Turso HTTP 探测成功 (${res.status} OK)`;
        }
      } else {
        const text = await readTextSafe(res);
        await cancelResponseBodyQuietly(res);
        testMsg = `Turso 响应异常: ${res.status} ${sanitizeSnippet(text, 100)}`;
      }
    } else if (provider === "cloudflare_d1") {
      const d1Ids = parseCloudflareD1DatabaseId(databaseId);
      if (!d1Ids) throw new Error("请按 AccountID/DatabaseID 格式填写合法的数据库标识");
      const d1Base = normalizeExternalEndpointUrl("cloudflare_d1", endpointUrl)
        .replace(/\/+$/, "")
        .replace(/\/client\/v4$/i, "");
      const d1Url = `${d1Base}/client/v4/accounts/${encodeURIComponent(d1Ids.accId)}/d1/database/${encodeURIComponent(d1Ids.dbId)}/query`;
      const d1UrlErr = validateOutboundUrl(d1Url, { allowLocalLoopback, allowHttpPublic: false });
      if (d1UrlErr) throw new Error(d1UrlErr);
      const res = await fetch(d1Url, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
        },
        body: JSON.stringify({ sql: "SELECT 1" }),
        signal: controller.signal
      });
      if (res.ok) {
        const json: any = await readJsonSafe(res);
        await cancelResponseBodyQuietly(res);
        if (json?.success === true) {
          testOk = true;
          testMsg = `Cloudflare D1 探测成功 (${res.status} OK)`;
        } else {
          testMsg = `Cloudflare D1 错误: ${sanitizeSnippet(JSON.stringify(json?.errors || json || "invalid JSON response"), 120)}`;
        }
      } else {
        const text = await readTextSafe(res);
        await cancelResponseBodyQuietly(res);
        testMsg = `Cloudflare API 响应异常: ${res.status} ${sanitizeSnippet(text, 100)}`;
      }
    } else if (provider === "supabase") {
      const supaUrl = `${endpointUrl.replace(/\/+$/, "")}/rest/v1/`;
      const supaUrlErr = validateOutboundUrl(supaUrl, { allowLocalLoopback, allowHttpPublic: false });
      if (supaUrlErr) throw new Error(supaUrlErr);
      const res = await fetch(supaUrl, {
        method: "GET",
        redirect: "manual",
        headers: authToken ? { apikey: authToken, Authorization: `Bearer ${authToken}` } : {},
        signal: controller.signal
      });
      if (res.ok) {
        await cancelResponseBodyQuietly(res);
        testOk = true;
        testMsg = `Supabase REST API 探测成功 (${res.status} OK)`;
      } else {
        const text = await readTextSafe(res);
        await cancelResponseBodyQuietly(res);
        testMsg = `Supabase 响应异常: ${res.status} ${sanitizeSnippet(text, 100)}`;
      }
    } else if (isObjectStorageProvider(provider)) {
      const probeRes = await probeExternalObjectBucket(
        {
          id: "probe",
          name: "probe",
          provider,
          enabled: true,
          syncScopes: ["images"],
          storageRole: "offload",
          overflowThresholdRows: 1,
          endpointUrl,
          databaseId,
          accessKeyId: accessKeyId || undefined,
          region: region || undefined,
          authToken: authToken || undefined,
          createdAt: "",
          updatedAt: ""
        },
        allowLocalLoopback
      );
      testOk = probeRes.ok;
      testMsg = probeRes.message;
    } else {
      const webhookUrlErr = validateOutboundUrl(endpointUrl, { allowLocalLoopback, allowHttpPublic: false });
      if (webhookUrlErr) throw new Error(webhookUrlErr);
      const reqHeaders: Record<string, string> = {};
      if (authToken) reqHeaders.Authorization = `Bearer ${authToken}`;
      let res = await fetch(endpointUrl, {
        method: "GET",
        redirect: "manual",
        headers: reqHeaders,
        signal: controller.signal
      }).catch(err => {
        if (controller.signal.aborted) throw err;
        return null;
      });
      if (!res) {
        res = await fetch(endpointUrl, {
          method: "HEAD",
          redirect: "manual",
          headers: reqHeaders,
          signal: controller.signal
        }).catch(err => {
          if (controller.signal.aborted) throw err;
          return null;
        });
      }
      if (res && res.ok) {
        testOk = true;
        testMsg = `HTTP 连通成功 (响应码 ${res.status})`;
      } else if (res && res.status >= 300 && res.status < 400) {
        testMsg = `目标返回重定向 (HTTP ${res.status})，出于安全策略已禁止自动跟随`;
      } else if (res && res.status < 500) {
        testMsg = `目标返回客户端错误 (HTTP ${res.status})`;
      } else if (res) {
        testMsg = `目标返回服务器错误 (HTTP ${res.status})`;
      } else {
        testMsg = "无法连接到目标服务，请检查网络或地址";
      }
      await cancelResponseBodyQuietly(res);
    }
  } catch (err: any) {
    testOk = false;
    testMsg = (controller.signal.aborted || err?.name === "AbortError")
      ? "连接超时（>8秒）"
      : `连接失败: ${sanitizeSnippet(String(err?.message || err), 100)}`;
  } finally {
    clearTimeout(timer);
  }

  const latencyMs = Date.now() - startTime;
  const safeMsg = redactSecret(redactSecret(testMsg, authToken), accessKeyId);
  return { ok: testOk, message: safeMsg, latencyMs };
}
