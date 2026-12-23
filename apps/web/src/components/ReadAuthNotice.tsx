import { Link } from "react-router-dom";
import { isReadAuthError } from "../lib/api.js";

/**
 * 私有读模式（READ_AUTH_REQUIRED）返回 401 时引导用户前往设置页验证访问密码。
 */
export default function ReadAuthNotice({ error }: { error?: string | null }) {
  if (!error || !isReadAuthError(error)) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      style={{ color: "var(--zhihu-meta)", fontSize: 12, marginTop: 6, width: "100%" }}
    >
      当前站点已开启私有读保护，请前往{" "}
      <Link to="/settings" style={{ color: "var(--zhihu-blue)", fontWeight: 600 }}>
        设置页
      </Link>{" "}
      输入操作密码并点击「记住密码」后再刷新查看。
    </div>
  );
}
