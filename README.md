<img src="https://cdn.jsdelivr.net/npm/@dougen/dsh-deepseek-usage/icon.svg" alt="dsh-deepseek-usage icon" width="72" align="right" />

# dsh-deepseek-usage

[![npm version](https://img.shields.io/npm/v/@dougen/dsh-deepseek-usage)](https://www.npmjs.com/package/@dougen/dsh-deepseek-usage)
[![CI](https://github.com/dougen/dsh-deepseek-usage/actions/workflows/ci.yml/badge.svg)](https://github.com/dougen/dsh-deepseek-usage/actions/workflows/ci.yml)

English | [中文](README.zh.md)

A **DeepSeek Harness (DSH)** sidebar plugin that shows, right in the DSH main window, how much money or quota is left on the account behind the currently selected model, and what that model costs right now — without leaving DSH. It supports ten providers.

<img src="https://cdn.jsdelivr.net/npm/@dougen/dsh-deepseek-usage/screenshot.png" alt="The sidebar card: balance, current unit prices and the billing-window dot" width="520" />

*Balance mode (DeepSeek, Kimi, Z.ai, OpenRouter, MiMo…): the account balance, the current model's input / cache / output unit prices, and the peak / off-peak indicator in the top-right corner.*

<img src="https://cdn.jsdelivr.net/npm/@dougen/dsh-deepseek-usage/screenshot2.png" alt="Subscription usage: remaining quota per billing window" width="520" />

*Subscription mode (Kimi For Coding, OpenCode, MiniMax, MiMo Token Plan, Z.ai GLM Coding Plan, Claude Code / Codex…): one D-shaped gauge per usage window — the number in the middle is the remaining quota, the grey arc is what has been used, the green arc is what is left (red once 80% is used), and the badge names the window (`5H` = 5-hour, `7D` = weekly, `1M` = monthly, `MCP` = monthly MCP / tool calls).*

## What this plugin does

DSH lets you switch between many model providers, but each provider hides its account status on a different website. This plugin resolves the provider behind the model you have selected in DSH and puts a live status card for that account at the bottom of the sidebar:

- **Account reading.** Two forms, depending on what the provider offers:
  - *Balance providers* (DeepSeek, Moonshot / Kimi, Z.ai, OpenRouter, MiMo) publish the account balance, so the card shows it with its currency symbol (`¥` / `$`). Infron reports account credits. A zero balance is valid. A missing or invalid balance displays as unavailable.
  - *Subscription providers* (Kimi For Coding, OpenCode, MiniMax, MiMo Token Plan, Z.ai GLM Coding Plan, Claude Code, OpenAI Codex) publish no balance, only usage windows. The card draws one gauge per window — 5-hour, weekly, monthly, whatever the endpoint returns — and shows how much of each quota remains, turning red once 80% is used. GLM Coding Plan's monthly MCP / tool-call quota is its own window (counted in calls, not tokens).
  - The card always follows the selected model, so switching provider switches the reading; no per-provider setup beyond the credential.
- **Unit prices of the current model.** The card lists input, input-cache and output prices for the billing period in effect right now, in the provider's own currency. When a provider bills by time of day — DeepSeek's official peak / off-peak schedule (Mon–Fri 09:00–12:00 and 14:00–18:00 Beijing time is peak, evenings, weekends and holidays are off-peak) or OpenRouter's time-of-day pricing — an orange / green dot marks which window is active, and hovering it shows the time left until the next switch.
## Supported providers

The matching is by DSH provider id. An unlisted route can be mapped to one of these ids in **Settings → DeepSeek Usage**.

| Provider id | Display name | Account reading | Credential |
| --- | --- | --- | --- |
| `deepseek-official`, `deepseek` | DeepSeek | balance | `DEEPSEEK_API_KEY` |
| `deepseek-account` | DeepSeek Account | balance | DeepSeek sign-in grant |
| `moonshotai` | Moonshot | balance | `MOONSHOTAI_API_KEY` / `MOONSHOT_API_KEY` |
| `zai` | Z.ai (GLM) | balance | `ZAI_API_KEY` |
| `zai-coding-cn` | Z.ai Coding Plan (CN) | usage | `ZAI_CODING_CN_API_KEY` |
| `zai-coding` | Z.ai Coding Plan | usage | `ZAI_CODING_API_KEY` / `ZAI_API_KEY` |
| `openrouter` | OpenRouter | balance | `OPENROUTER_API_KEY` |
| `infron` | Infron | [account credits](https://infron.ai/docs/billing-apis/credits/get-remaining-credits) | `INFRON_API_KEY` |
| `mimo` | MiMo | balance | `MIMO_API_KEY` (`sk-`) |
| `kimi-coding` | Kimi For Coding | usage | `KIMI_CODING_API_KEY` / `KIMI_API_KEY` |
| `opencode` | OpenCode | usage | `OPENCODE_API_KEY` |
| `opencode-go` | OpenCode Go | usage | `OPENCODE_GO_API_KEY` / `OPENCODE_API_KEY` |
| `minimax` | MiniMax | usage | `MINIMAX_API_KEY` |
| `minimax-cn` | MiniMax (CN) | usage | `MINIMAX_CN_API_KEY` / `MINIMAX_API_KEY` |
| `mimo-token-plan` | MiMo Token Plan | usage | `MIMO_TOKEN_PLAN_API_KEY` (`tp-` / `ttp-`) |
| `anthropic` | Claude Code | OAuth token | `DSH_USAGE_CLAUDE_OAUTH_TOKEN` |
| `openai-codex` (`chatgpt-codex` alias) | OpenAI Codex | OAuth token | `DSH_USAGE_CODEX_OAUTH_TOKEN`, optional `DSH_USAGE_CODEX_ACCOUNT_ID` |

For Infron, use the inference API key for the selected account. The plugin reads `credit_balance` from `https://api.onerouter.pro/v1/balance`. It discards the account name and does not infer model prices from the balance.

## Installation and usage

**Step 1 — configure the provider's credential.** The plugin queries each provider with the key you already use for that provider: fill it on the **Models page in DSH**, or export it as an environment variable (`DEEPSEEK_API_KEY`, `MOONSHOTAI_API_KEY`, `ZAI_API_KEY`, `ZAI_CODING_CN_API_KEY`, `OPENROUTER_API_KEY`, `INFRON_API_KEY`, `KIMI_CODING_API_KEY`, `OPENCODE_API_KEY`, `MINIMAX_API_KEY`, `MIMO_API_KEY`, `MIMO_TOKEN_PLAN_API_KEY`, …). MiMo's ordinary `sk-` key reads the pay-as-you-go balance; its `tp-` / `ttp-` Token Plan key is separate and cannot read that balance, and the ordinary key cannot read Token Plan quota. The `deepseek-account` route is the exception: it needs no key — sign in to DeepSeek inside DSH and the card reads that account grant.

**Step 2 — install the plugin into the `web` profile:**

```sh
dsh plugin --profile web add @dougen/dsh-deepseek-usage
```

**Step 3 — restart `dsh web`** and open the URL it prints. The card sits at the bottom of the sidebar, below the Cordis panel button; click it to refresh right away. Provider mappings and subscription tokens are configured in **Settings → DeepSeek Usage**; when the route behind the selected model is not supported, the card offers a **Set up mapping** button that opens that page directly.

<details>
<summary>Using a Claude Code / OpenAI Codex subscription (OAuth)</summary>

An API key cannot read these subscriptions — they share an OAuth token instead.

- **OpenAI Codex**: with `dsh-codex-subscription` installed and signed in, this plugin automatically reuses the active account's OAuth token, ChatGPT Account ID and per-account proxy; there is no token field to fill in.
- **Claude Code**: configure `DSH_USAGE_CLAUDE_OAUTH_TOKEN` in DSH's credential service; fill in a proxy URL in Settings when one is needed.

### Restricted networks: proxy for OAuth usage queries

To route only one subscription's queries through a specific proxy, fill in and save the **proxy URL** (`http://` or `https://`, optionally with `user:pass@`) in that provider's proxy card under **Settings → DeepSeek Usage**. Once set, that provider's OAuth usage queries — including Claude's fallback request that reads rate-limit headers after a 403 — always use this proxy. An invalid or unreachable proxy produces an error and never falls back to a direct connection or DSH's global proxy. The proxy URL is stored in the local credential service; the UI and API only return a masked address.

Leave the field blank to follow DSH's global proxy: the DSH host process (including Desktop) reads `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` and `NO_PROXY` (lowercase takes precedence) at startup from its launch environment and `$DSH_HOME/.env`. Windows system proxy settings alone do not apply to the host's `fetch`; enter the proxy URL in this plugin when its queries should use that proxy.

When no token or proxy is filled in here for OpenAI Codex, the plugin reuses the active account's login token and per-account proxy from a locally installed `dsh-codex-subscription`. Its proxy is only reused when the accounts can be matched (same access token or ChatGPT Account ID); unreadable state or corrupt proxy configuration never guesses an egress. Tokens and proxies saved in this plugin always take precedence.
</details>

<br>

<details>
<summary>Using a Z.ai GLM Coding Plan personal account (China / international)</summary>

DSH's built-in `zai-coding-cn` route *is* Zhipu BigModel's personal Coding Plan (key `ZAI_CODING_CN_API_KEY`). The plugin reads the plan's quota endpoint `GET https://open.bigmodel.cn/api/monitor/usage/quota/limit` (falling back to `bigmodel.cn`): one gauge each for the 5-hour prompt pool, the weekly quota (only when the plan returns one) and the monthly MCP / tool-call quota, turning red once 80% is used. The pay-as-you-go balance endpoint cannot see these quotas, and a plan key cannot read the balance — the two are not interchangeable.

- Earlier versions needed an alias `zai-coding-cn → zai` to show anything, and that read the pay-as-you-go balance. The route is now built in; the old alias is simply ignored (no warning), so you can remove it.
- The international Z.ai personal Coding Plan has no built-in DSH route with that id: alias your custom route to `zai-coding` (key `ZAI_API_KEY`); it reads the same endpoint on `https://api.z.ai`.
- When the card says "This API key has no active Coding Plan", the key is a pay-as-you-go key or the plan is not active / has expired.
</details>

<br>

<details>
<summary>Uninstall</summary>

```sh
dsh plugin --profile web remove @dougen/dsh-deepseek-usage
```

Then restart `dsh web`.
</details>

## Supported DSH versions

Use a plugin version that matches your DSH:

| DSH version | Plugin version to install |
| --- | --- |
| `0.4.x` (from `0.4.0-rc.1` on) | `0.25.0` or later |
| `0.3.x` (from `0.3.0-rc.1` on) | `0.23.0` or later |
| `0.2.x` (from `0.2.0-rc.1` on) | `0.11.0` or later |
| `0.1.x` (from `0.1.0-rc.6` on) | `0.10.x`, or `0.11.0` or later |

Run `dsh --version` to check your DSH version. Installing without an explicit version picks the newest compatible release automatically; if the newest release does not match your DSH, pin an exact one, e.g. `@dougen/dsh-deepseek-usage@0.10.2`.
