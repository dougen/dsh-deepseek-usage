/**
 * 可选复用 dsh-codex-subscription 插件保存的当前 OpenAI 账号与按账号代理。
 *
 * 只读取公开的本地状态：DSH 凭据服务里的账号记录（codex-subscription/accounts）
 * 与 profile 下的 state/codex-subscription/account-proxies.json。读取失败或格式
 * 不识别时返回 null / 标记无效，由调用方决定是否回退到本插件自己的配置。
 *
 * 代理选择顺序与该插件一致：当前账号自己的主/备代理 → 插件默认代理 → 不代理。
 * 账号配置损坏时不选取任何代理，避免把查询发给另一个账号的出口。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeProxyUrl } from "./proxy.js";

/** dsh-codex-subscription 在 DSH 凭据服务里的账号 vault 记录键。 */
export const CODEX_SUBSCRIPTION_ACCOUNT_KEY = "codex-subscription/accounts";

/**
 * 解析 account-proxies.json。
 * @param {string} raw
 * @returns {{ defaultProxy: string | null, accounts: Record<string, { primary: string, backup: string | null }> }}
 */
export function parseCodexSubscriptionProxyState(raw) {
  const parsed = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || parsed.version !== 1) {
    throw new Error("unsupported codex-subscription proxy state");
  }
  let defaultProxy = null;
  if (parsed.defaultProxy !== undefined && parsed.defaultProxy !== null && parsed.defaultProxy !== "") {
    defaultProxy = normalizeProxyUrl(parsed.defaultProxy);
    if (defaultProxy === null) throw new Error("invalid default proxy");
  }
  const accounts = {};
  if (parsed.accounts !== undefined) {
    if (parsed.accounts === null || typeof parsed.accounts !== "object" || Array.isArray(parsed.accounts)) {
      throw new Error("malformed account proxy entries");
    }
    for (const [id, entry] of Object.entries(parsed.accounts)) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw new Error("malformed account proxy entry");
      let primary = normalizeProxyUrl(entry.primary);
      let backup = normalizeProxyUrl(entry.backup);
      if (backup !== null && backup === primary) backup = null;
      if (primary === null && backup !== null) {
        primary = backup;
        backup = null;
      }
      if (primary === null) throw new Error("empty account proxy entry");
      accounts[id] = { primary, backup };
    }
  }
  return { defaultProxy, accounts };
}

/**
 * 按该插件的 planFor 语义给当前账号选代理。
 * @param {{ defaultProxy: string | null, accounts: Record<string, { primary: string, backup: string | null }> }} state
 * @param {string | null} accountKey dsh-codex-subscription 内的本地账号 ID
 * @returns {string[]} 主代理、可选备用代理
 */
export function selectCodexSubscriptionProxies(state, accountKey) {
  const entry = typeof accountKey === "string" && accountKey !== "" ? state.accounts[accountKey] : undefined;
  if (entry !== undefined) {
    return entry.backup === null || entry.backup === undefined ? [entry.primary] : [entry.primary, entry.backup];
  }
  return state.defaultProxy === null || state.defaultProxy === undefined ? [] : [state.defaultProxy];
}

/**
 * 读取 dsh-codex-subscription 的当前账号与代理。未安装、未登录或记录不可读时返回 null。
 *
 * @param {object} ctx 插件上下文（需要 credentials 与可选 profileContext）
 * @returns {Promise<null | {
 *   accountKey: string,
 *   access: string,
 *   accountId: string,
 *   proxies: string[],
 *   proxyInvalid: boolean,
 * }>}
 */
export async function readCodexSubscription(ctx) {
  if (typeof ctx?.credentials?.readRecord !== "function") return null;
  let record;
  try {
    record = await ctx.credentials.readRecord.call(ctx.credentials, CODEX_SUBSCRIPTION_ACCOUNT_KEY);
  } catch {
    return null;
  }
  const payload = record?.kind === "grant" ? record.payload : undefined;
  if (payload === undefined || payload === null || typeof payload !== "object") return null;
  if (typeof payload.activeId !== "string" || !Array.isArray(payload.accounts)) return null;
  const active = payload.accounts.find((account) => account !== null && typeof account === "object" && account.id === payload.activeId);
  const credential = active?.credential;
  if (credential === undefined || credential === null || credential.type !== "oauth") return null;
  if (typeof credential.access !== "string" || credential.access === "") return null;
  const accountId = typeof credential.accountId === "string" ? credential.accountId : "";

  let proxies = [];
  let proxyInvalid = false;
  let profileDir;
  try {
    profileDir = ctx.get?.("profileContext")?.dir;
  } catch { /* 没有 profile 上下文时只复用账号，不复用代理 */ }
  if (typeof profileDir === "string" && profileDir !== "") {
    const file = join(profileDir, "state", "codex-subscription", "account-proxies.json");
    let raw;
    try {
      raw = readFileSync(file, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") proxyInvalid = true;
    }
    if (raw !== undefined) {
      try {
        proxies = selectCodexSubscriptionProxies(parseCodexSubscriptionProxyState(raw), active.id);
      } catch {
        proxyInvalid = true;
      }
    }
  }

  return { accountKey: active.id, access: credential.access, accountId, proxies, proxyInvalid };
}
