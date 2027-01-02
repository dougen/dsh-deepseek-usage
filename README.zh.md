<img src="https://cdn.jsdelivr.net/npm/@dougen/dsh-deepseek-usage/icon.svg" alt="dsh-deepseek-usage icon" width="72" align="right" />

# dsh-deepseek-usage

[![npm version](https://img.shields.io/npm/v/@dougen/dsh-deepseek-usage)](https://www.npmjs.com/package/@dougen/dsh-deepseek-usage)
[![CI](https://github.com/dougen/dsh-deepseek-usage/actions/workflows/ci.yml/badge.svg)](https://github.com/dougen/dsh-deepseek-usage/actions/workflows/ci.yml)

[English](README.md) | 中文

一个 **DeepSeek Harness（DSH）** 的侧边栏插件：在 DSH 主界面就能看到**当前选中模型背后的账户还剩多少钱 / 多少额度**、**这个模型此刻什么价**。覆盖十家提供商。

<img src="https://cdn.jsdelivr.net/npm/@dougen/dsh-deepseek-usage/screenshot.png" alt="侧边栏卡片：余额、当前单价与计费时段指示灯" width="520" />

*余额形态（DeepSeek、Kimi、Z.ai、OpenRouter、MiMo 等）：账户余额、当前模型的输入 / 输入缓存 / 输出单价，右上角是峰谷时段指示灯。*

<img src="https://cdn.jsdelivr.net/npm/@dougen/dsh-deepseek-usage/screenshot2.png" alt="订阅用量：各计费窗口的剩余额度" width="520" />

*订阅形态（Kimi For Coding、OpenCode、MiniMax、MiMo Token Plan、Z.ai GLM Coding Plan、Claude Code / Codex 等）：每个用量窗口一个 D 形仪表盘——中间的数是剩余额度，灰色弧是已用量，绿色弧是剩余量（已用达到 80% 时转红），底部徽章标出窗口（`5H` = 5 小时、`7D` = 周、`1M` = 月、`MCP` = MCP / 工具月额度）。*

## 这个插件是干嘛的

DSH 可以切换很多家模型提供商，但每家的账户状况藏在不同的网站后台。这个插件会解析你在 DSH 里当前选中的模型属于哪家提供商，把那个账户的实时状态卡片放进 DSH 主界面侧边栏底部：

- **账户读数**，按提供商公开的内容分两种形态：
  - *余额类*（DeepSeek、Moonshot / Kimi、智谱 Z.ai、OpenRouter、MiMo）公开账户余额，卡片直接显示带币种符号（`¥` / `$`）的余额。Infron 显示账户额度。额度为零时显示 `0`，查询失败或数值无效时显示 `—`。
  - *订阅类*（Kimi For Coding、OpenCode、MiniMax、MiMo Token Plan、Z.ai GLM Coding Plan、Claude Code、OpenAI Codex）没有余额可查，只公开用量窗口。卡片按接口返回的窗口各画一个仪表盘——5 小时、周、月，返回几个画几个——显示每份额度还剩多少，已用达到 80% 时剩余弧变红。GLM Coding Plan 的 MCP / 工具月额度单独成档（按调用次数计，不是 token）。
  - 卡片始终跟随当前选中的模型，切换提供商即切换读数；除凭据外不需要针对某家提供商再做任何配置。
- **当前模型的单价**。卡片列出输入 / 输入缓存 / 输出的单价，按此刻生效的计费时段取值，币种跟该提供商保持一致。有的提供商按时段计价——DeepSeek 官方峰谷（北京时间周一至周五 09:00–12:00、14:00–18:00 为高峰，夜间、周末、节假日为空闲）或 OpenRouter 的分时定价——卡片会用一枚橙 / 绿指示灯标出当前时段，悬浮可见距下次切换还剩多久。
## 支持的提供商

匹配按 DSH 的 provider id 进行。未列出的路由可以在**设置 → DeepSeek 用量**里映射到下表中的某个 id。

| Provider id | 显示名称 | 账户读数 | 凭据 |
| --- | --- | --- | --- |
| `deepseek-official`、`deepseek` | DeepSeek | 余额 | `DEEPSEEK_API_KEY` |
| `deepseek-account` | DeepSeek Account | 余额 | DeepSeek 账号登录授权 |
| `moonshotai` | Moonshot | 余额 | `MOONSHOTAI_API_KEY` / `MOONSHOT_API_KEY` |
| `zai` | Z.ai (GLM) | 余额 | `ZAI_API_KEY` |
| `zai-coding-cn` | Z.ai Coding Plan (CN) | 用量 | `ZAI_CODING_CN_API_KEY` |
| `zai-coding` | Z.ai Coding Plan | 用量 | `ZAI_CODING_API_KEY` / `ZAI_API_KEY` |
| `openrouter` | OpenRouter | 余额 | `OPENROUTER_API_KEY` |
| `infron` | Infron | [账户额度](https://infron.ai/docs/billing-apis/credits/get-remaining-credits) | `INFRON_API_KEY` |
| `mimo` | MiMo | 余额 | `MIMO_API_KEY`（`sk-`） |
| `kimi-coding` | Kimi For Coding | 用量 | `KIMI_CODING_API_KEY` / `KIMI_API_KEY` |
| `opencode` | OpenCode | 用量 | `OPENCODE_API_KEY` |
| `opencode-go` | OpenCode Go | 用量 | `OPENCODE_GO_API_KEY` / `OPENCODE_API_KEY` |
| `minimax` | MiniMax | 用量 | `MINIMAX_API_KEY` |
| `minimax-cn` | MiniMax (CN) | 用量 | `MINIMAX_CN_API_KEY` / `MINIMAX_API_KEY` |
| `mimo-token-plan` | MiMo Token Plan | 用量 | `MIMO_TOKEN_PLAN_API_KEY`（`tp-` / `ttp-`） |
| `anthropic` | Claude Code | OAuth 令牌 | `DSH_USAGE_CLAUDE_OAUTH_TOKEN` |
| `openai-codex`（别名 `chatgpt-codex`） | OpenAI Codex | OAuth 令牌 | `DSH_USAGE_CODEX_OAUTH_TOKEN`，可选 `DSH_USAGE_CODEX_ACCOUNT_ID` |

Infron 使用所选账户的推理 API Key。插件从 `https://api.onerouter.pro/v1/balance` 读取 `credit_balance`，不保留账户名，也不根据余额推算模型单价。

## 如何安装和使用

**第 1 步——配置提供商的凭据。** 插件用你给该提供商配的那把 Key 查询：在 DSH 设置的**模型页**填好，或导出为环境变量（`DEEPSEEK_API_KEY`、`MOONSHOTAI_API_KEY`、`ZAI_API_KEY`、`ZAI_CODING_CN_API_KEY`、`OPENROUTER_API_KEY`、`INFRON_API_KEY`、`KIMI_CODING_API_KEY`、`OPENCODE_API_KEY`、`MINIMAX_API_KEY`、`MIMO_API_KEY`、`MIMO_TOKEN_PLAN_API_KEY` 等）。MiMo 的普通 `sk-` Key 只读按量余额；Token Plan 专属 `tp-` / `ttp-` Key 与它不互通，普通 Key 也读不到套餐额度。`deepseek-account` 是例外：它不需要密钥——在 DSH 里登录 DeepSeek 账号即可，卡片读的是登录留下的授权。

**第 2 步——把插件装进 `web` profile：**

```sh
dsh plugin --profile web add @dougen/dsh-deepseek-usage
```

**第 3 步——重启 `dsh web`**，打开它打印的地址。卡片位于侧边栏底部、Cordis 面板按钮下方；点击卡片可立即刷新。提供商映射与订阅令牌在**设置 → DeepSeek 用量**里配置；当前模型背后的路由不被支持时，卡片上会给出「去映射」按钮，点击直接打开这一页。

<details>
<summary>使用 Claude Code / OpenAI Codex 订阅（OAuth）</summary>

API Key 读不到这两种订阅——它们走 OAuth 令牌。

- **OpenAI Codex**：安装并登录 `dsh-codex-subscription` 后，本插件会自动复用该插件当前激活账号的 OAuth 令牌、ChatGPT Account ID 和按账号代理，无需在设置里填写令牌。
- **Claude Code**：在 DSH 凭据服务中配置 `DSH_USAGE_CLAUDE_OAUTH_TOKEN`；如需代理，在设置里填写代理地址。

### 网络受限时：为 OAuth 用量查询配置代理

如果只想让某个订阅的查询走指定代理，在**设置 → DeepSeek 用量**对应提供商的代理卡片里填写**代理地址**（`http://` 或 `https://`，可以带 `user:pass@`）并保存。填写后该提供商的 OAuth 用量查询（包括 Claude 403 后读取限流头的兜底请求）固定走这个代理；代理无效或连不上会直接报错，不会回退直连或 DSH 全局代理。代理地址只保存在本机凭据服务里，界面与接口只显示脱敏后的地址。

留空表示跟随 DSH 全局代理：DSH 宿主进程（包括桌面版）启动时读取 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 与 `NO_PROXY`（小写同名优先），来源是启动环境与 `$DSH_HOME/.env`。只设置 Windows 系统代理不会让宿主 `fetch` 自动走代理；需要让查询走系统代理时，在本插件里显式填写代理地址。

OpenAI Codex 在本插件没有填写令牌或代理时，会自动复用本机 `dsh-codex-subscription` 当前激活账号的登录令牌和按账号代理，无需重复填写；只有账号匹配（同一 access token 或 ChatGPT Account ID）时才会复用它的代理，读取失败或代理配置损坏时不会猜测出口。本插件自己保存的令牌和代理始终优先。
</details>

<br>

<details>
<summary>使用 Z.ai GLM Coding Plan 个人账号（国内 / 海外）</summary>

DSH 内置的 `zai-coding-cn` 路由就是智谱 BigModel 的个人 Coding Plan（Key 为 `ZAI_CODING_CN_API_KEY`）。插件读的是套餐额度接口 `GET https://open.bigmodel.cn/api/monitor/usage/quota/limit`（主域失败时回落 `bigmodel.cn`）：5 小时 Prompt 池、每周额度（套餐有时才返回）、MCP / 工具月额度各画一个仪表盘，已用达到 80% 时变红。按量余额接口读不到这些额度，套餐 Key 也读不到按量余额——两者不通用。

- 之前的版本要把 `zai-coding-cn` 映射到 `zai` 才能出数，读到的是按量余额；现在这条路由已是内置能力，旧映射会被忽略（不报错），可以删掉。
- 海外 Z.ai 个人 Coding Plan 在 DSH 里没有同名内置路由：把自定义路由映射到 `zai-coding`（Key `ZAI_API_KEY`），读的是 `https://api.z.ai` 上的同一接口。
- 卡片提示「当前 API Key 没有有效的 Coding Plan」时，说明这把 Key 是按量 Key，或者套餐未生效 / 已到期。
</details>

<br>

<details>
<summary>卸载</summary>

```sh
dsh plugin --profile web remove @dougen/dsh-deepseek-usage
```

然后重启 `dsh web`。
</details>

## 支持的 DSH 版本

插件版本要与 DSH 版本相配：

| DSH 版本 | 应安装的插件版本 |
| --- | --- |
| `0.4.x`（`0.4.0-rc.1` 起） | `0.25.0` 及以后 |
| `0.3.x`（`0.3.0-rc.1` 起） | `0.23.0` 及以后 |
| `0.2.x`（`0.2.0-rc.1` 起） | `0.11.0` 及以后 |
| `0.1.x`（`0.1.0-rc.6` 起） | `0.10.x`，或 `0.11.0` 及以后 |

运行 `dsh --version` 查看你的 DSH 版本。不带版本号安装会自动取最新的兼容版本；最新版与你的 DSH 不匹配时，指定确切版本，例如 `@dougen/dsh-deepseek-usage@0.10.2`。
