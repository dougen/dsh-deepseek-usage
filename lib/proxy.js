/**
 * dsh-deepseek-usage — OAuth 用量查询的代理支持。
 *
 * 代理只用于用户在插件设置里显式填写的 OAuth 提供商查询：
 *   · 未填写时调用宿主 globalThis.fetch，沿用 DSH 启动环境安装的全局代理策略；
 *   · 填写后固定经此代理访问上游（含 Claude 403 后的 probe），失败不回退直连。
 *
 * 只接受 stdlib URL 能解析的 http(s) 代理；SOCKS、PAC、带路径 / 查询的
 * URL 一律拒绝。填写的值保存在凭据服务，响应只回传脱敏后的地址。
 */
import { ProxyAgent, fetch as undiciFetch } from "undici";

const MAX_PROXY_URL_LENGTH = 512;

/**
 * 规范化用户填写的代理地址。
 *
 * 接受 `host:port`（补 http://）与完整 http(s) URL；返回 URL#toString() 的
 * 规范形式。空值或非法值返回 null，由调用方决定是“清除”还是“配置无效”。
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeProxyUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.length > MAX_PROXY_URL_LENGTH || /[\s\p{Cc}]/u.test(trimmed)) return null;
  const withScheme = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.hostname === "") return null;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return null;
  // URL 允许惰性的百分号转义；代理凭据会经 decodeURIComponent 进入认证头，
  // 非法转义在这里就拒绝，避免请求阶段才抛错。
  try {
    if (url.username !== "") decodeURIComponent(url.username);
    if (url.password !== "") decodeURIComponent(url.password);
  } catch {
    return null;
  }
  return url.toString();
}

/**
 * 展示用脱敏地址：保留协议、用户名、主机与端口，隐藏密码。
 * 非法值返回空串，绝不回显原始输入。
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function maskProxyUrl(raw) {
  const normalized = normalizeProxyUrl(raw);
  if (normalized === null) return "";
  const url = new URL(normalized);
  const auth = url.username !== "" || url.password !== ""
    ? `${url.username}:****@`
    : "";
  return `${url.protocol}//${auth}${url.host}`;
}

/**
 * 经显式代理发一次请求并读完响应正文。
 *
 * 使用插件自己声明的 undici 版本（与 DSH 0.3 运行时一致），不依赖宿主全局
 * dispatcher；请求结束即关闭连接池。抛出的异常由 accounts.js 归类为代理失败。
 *
 * @param {string} url
 * @param {object} init fetch init（method / headers / body / signal）
 * @param {string} proxyUrl 已校验或待校验的代理地址
 * @returns {Promise<{status:number, headers:Headers, text:string}>}
 */
export async function fetchViaProxy(url, init, proxyUrl) {
  const normalized = normalizeProxyUrl(proxyUrl);
  if (normalized === null) {
    const error = new Error("Invalid proxy URL");
    error.name = "ProxyConfigError";
    throw error;
  }
  const dispatcher = new ProxyAgent(normalized);
  try {
    const response = await undiciFetch(url, { ...init, dispatcher });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text };
  } finally {
    // 每次请求独占一个 dispatcher，正文读完或请求失败后不再复用连接。
    // 必须强制 destroy：代理接受 TCP 连接却不回 CONNECT 响应时，优雅的
    // close() 会等待挂起的隧道，使超时后的 `finally` 永不结算。
    await dispatcher.destroy().catch(() => {});
  }
}
