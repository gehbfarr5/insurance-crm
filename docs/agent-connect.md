# 保顾外部助手接入

在保顾的「设置 → 外部助手」查看完整地址和每个入口的权限。请先用合成客户试连。服务端提供十种连接身份，桌面、手机和网页的验收结果各自记录。文末列出已验证到哪一步。

## 生成配置

在仓库根目录执行。示例域名不可访问，换成自己的 HTTPS 基础地址，保留部署前缀（如 `/crm`）。地址中不能带密钥、查询参数或已有 MCP 路径。

```sh
BASE=https://demo.invalid/crm
node scripts/agent-connect.mjs --help
node scripts/agent-connect.mjs codex "$BASE"
node scripts/agent-connect.mjs claude-code "$BASE"
node scripts/agent-connect.mjs gemini "$BASE"
node scripts/agent-connect.mjs antigravity "$BASE"
node scripts/agent-connect.mjs openclaw "$BASE"
node scripts/agent-connect.mjs bailian "$BASE"
node scripts/agent-connect.mjs claude "$BASE"
node scripts/agent-connect.mjs chatgpt "$BASE"
node scripts/agent-connect.mjs dify "$BASE"
node scripts/agent-connect.mjs muse "$BASE"
```

[生成器](../scripts/agent-connect.mjs)仅向标准输出打印选中客户端的配置片段或注册页面所需地址。手工合并 `baogu` 节点，保留已有配置，遇同名条目先核对原用途。不要把整个文件重定向覆盖。生成器不联网、不读取令牌、不安装应用。新连接统一使用 Streamable HTTP，示例入口是 `https://demo.invalid/crm/crm-agent-mcp`。已有 `/crm-mcp` 保持原状。

## 管理员准备

1. 服务器使用 `AUTH_MODE=bearer`。设置 `CRM_ASSISTANT_PUBLIC_BASE` 为与上文一致的 HTTPS 基础地址，OAuth 必填。外部平台必须能访问该地址。代理保留 `Authorization` 和各 `MCP-…` 请求头，正确转发 POST，去掉部署前缀后交给 `/crm-agent-mcp`。浏览器地址栏的 GET 收到 405 不能用来判断连接好坏。
2. 通过服务端私有配置注入 `CRM_ASSISTANT_CONNECTIONS_JSON`。数组中每项绑定一个已有顾问和客户端，`id` 取生成器的客户端名。`customers` 先填合成客户 UUID 的非空数组，只有明确授予全量范围时才填 `"all"`。`max_mode` 缺省为 `read`，需要允许建议时设为 `propose`。下面仅示意字段，尖括号表示须替换的占位内容，程序不会代换。
3. 每项二选一。固定凭据使用独立随机 `token`（至少 32 字符），通过受控环境注入给客户端。OAuth 使用 `oauth` 的客户端编号和顾问对应的主体。ChatGPT Web 只支持 OAuth。不能复用顾问登录、旧 MCP、工作流或其他连接的凭据。禁止把令牌放进聊天、命令行、仓库、URL 或截图。
4. 保顾「设置 → 外部助手」选中目标连接，选「只读」并应用。确认工具清单、合成查客和数据范围，再根据需要改为「可提建议」并应用。重连或刷新工具，单独核对权限变化。换凭据或调整授权范围后重新核对。挂载新入口不改变旧连接。

```json
[
  {
    "id": "codex", "advisor": "human_web",
    "customers": ["<合成客户 UUID>"],
    "max_mode": "propose", "token": "<只在私有服务端注入>"
  },
  {
    "id": "chatgpt", "advisor": "human_web",
    "customers": ["<合成客户 UUID>"],
    "max_mode": "read",
    "oauth": {"client_id": "<已注册的客户端编号>", "subject": "<该顾问的 sub>"}
  }
]
```

### OAuth 服务

保顾负责资源访问控制。授权、客户端注册、回调和令牌签发需由独立的授权服务器提供。为每个平台登记实际显示的精确回调地址。支持动态注册时也要取得分配的客户端编号，并与顾问主体一同登记到保顾。管理员另设 `CRM_ASSISTANT_OAUTH_JSON`，含 `issuer`、`introspection_endpoint`（均为 HTTPS）、`client_id`、`client_secret`。后两项专供保顾调用令牌自省接口，区别于每个外部平台的客户端编号。

- 无令牌 POST 应返回 401。启用 OAuth 后，按 `WWW-Authenticate` 的 `resource_metadata` 地址检查发现文档。以 `/crm` 为例，代理要能将 `/crm/.well-known/oauth-protected-resource/crm-agent-mcp` 转到保顾。还可将 `/.well-known/oauth-protected-resource/crm/crm-agent-mcp` 原路径转发给保顾。
- 授权服务器须支持 HTTP Basic 客户端认证的令牌自省。令牌须有效且未过期，`active=true`，`exp` 为秒级时间戳，`iss` 与配置完全一致，`aud` 包含完整的公开 MCP 地址，`client_id` 与 `sub` 匹配连接。`scope` 须含 `crm.read`，提交建议还要有 `crm.propose`，并同时满足服务端上限和顾问开关。
- 当平台仅授予只读范围时，即使保顾开关允许建议，也只能查询。重新授权所需范围并重新发现工具。涉及云端服务时，先核对账号、数据去向、保留期限及撤回安排。

## 各客户端

### Codex CLI 和桌面端 · `codex`

[官方 MCP 配置](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)使用 `~/.codex/config.toml`，设置了 `CODEX_HOME` 时核对实际目录。合并生成的 `[mcp_servers.baogu]`，通过运行进程的环境传入 `BAOGU_CODEX_TOKEN`。也可让 CLI 直接登记，二选一。

```sh
codex mcp add baogu --url "$BASE/crm-agent-mcp" --bearer-token-env-var BAOGU_CODEX_TOKEN
codex mcp list
```

桌面端要在同一配置下重新启动。仅在一个终端导出的变量未必传给桌面应用。若桌面端无法注入受控环境，可在服务端切换为专用 OAuth，配置中仅保留 URL，依据授权服务要求注册客户端和 CLI 提示的回调，再用 `codex mcp login baogu`。进入新会话核对工具和一次合成查询。撤销后可用 `codex mcp remove baogu` 删除这条配置。CLI、桌面共用同一连接身份，授权变化对两者同时生效。

### Claude 桌面和手机 · `claude`

[远程连接器](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)由 Claude 云端访问，使用可达的 HTTPS 443 地址。Pro / Max 在网页或桌面端进入 Customize → Connectors → + Add → Add custom connector，粘贴 `claude` 输出的完整地址。团队或企业由所有者在 Organization settings → Connectors → Add → Custom → Web 先添加，再由成员 Connect。选择 OAuth，根据授权服务器能力选择 CIMD、DCR 或自有客户端。自有客户端按官方要求登记 `https://claude.ai/api/mcp/auth_callback` 并核对实际提示。

在同账号的 [iOS 或 Android](https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities) 新对话里启用该连接器。分别测试查客、口述一段合成摘要、回到保顾手机页「待核对」找到对应建议、确认后回到原对话查结果。登录、权限和真机切回要单独验证。

### Claude Code · `claude-code`

[Claude Code 官方用法](https://code.claude.com/docs/en/mcp)支持从标准输入添加单个服务。由启动环境注入 `BAOGU_CLAUDE_CODE_TOKEN`。以下命令仅在当前工程的本地作用域登记。也可人工合并生成的 `mcpServers.baogu` 到项目的 `.mcp.json` 并核准该服务。

```sh
node scripts/agent-connect.mjs claude-code "$BASE" |
  node -pe 'JSON.stringify(JSON.parse(require("node:fs").readFileSync(0,"utf8")).mcpServers.baogu)' |
  claude mcp add-json --scope local baogu -
claude mcp list
```

查看 `baogu` 是否为 Connected。与 Claude 云端连接器分别授权，避免在同一会话误选两套入口。

### ChatGPT Web · `chatgpt`

确认账号和工作区允许添加外部 MCP。按照 [官方接入说明](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)，进入 Plugins → + → Add custom MCP server，在 Connection 中填写 `chatgpt` 输出的公开 HTTPS 地址，选择 OAuth。阅读提示后选择 Create as a plugin，核对发现的工具。旧版工作区使用管理员开放的 Apps 创建入口和 Scan Tools。受管理工作区还要检查管理员允许的工具范围，未开放时保持关闭。

根据[授权文档](https://developers.openai.com/plugins/build/auth)和实际连接提示在授权服务登记回调，涉及连接专属回调时保留完整路径。需要持续访问时核实刷新令牌及 `offline_access` 支持。由只读改为可建议后刷新工具，并确认工作区也允许对应动作。

### Antigravity CLI · `antigravity`

合并生成的 `mcpServers.baogu.serverUrl` 到 `~/.gemini/config/mcp_config.json`，执行 `agy mcp list` 核对启用状态，再在交互式 `/mcp` 中核对授权及工具。[官方远程 MCP 配置](https://antigravity.google/docs/mcp/?tab=cli)支持基于 PKCE 的 OAuth，优先使用支持 CIMD 或 DCR 的授权服务。若需预先注册，以客户端提供的回调为准。

在 1.5.30 上，头字段里的 `${BAOGU_TEST_TOKEN}` 即使已定义仍会原样发出。因此生成器只提供 OAuth 服务地址。测试用一次性合成请求头仅验证远程传输，不能据此认定真实 OAuth 已连通。既有 Antigravity 拟稿渠道继续独立使用。

### Gemini CLI · `gemini`

合并 `mcpServers.baogu` 到 `~/.gemini/settings.json`，由环境注入 `BAOGU_GEMINI_TOKEN`。本机 0.71.1 使用 `type: "http"` 和 `url`。进入已核实的可信目录执行 `gemini mcp list`。若提示未信任，按[可信目录说明](https://geminicli.com/docs/cli/trusted-folders/)只处理确实信任的工作区。该命令在本版本仅初始化和 ping。另在交互会话用 `/mcp` 检查[工具发现](https://geminicli.com/docs/tools/mcp-server/)，再发合成查询。

### OpenClaw · `openclaw`

将生成的 `mcp.servers.baogu` 合并到 `~/.openclaw/openclaw.json`。[环境变量](https://docs.openclaw.ai/gateway/config-secrets-env) `BAOGU_OPENCLAW_TOKEN` 要传给实际运行 CLI 或 Gateway 的进程。`toolFilter.include` 限制最多五项，保顾另按权限裁剪。按[官方指南](https://docs.openclaw.ai/tools/mcp)执行 `openclaw mcp doctor baogu --probe` 或 `openclaw mcp probe baogu --json`。后者显示带 `baogu__` 前缀的工具名。新对话单独验证查客和回执，保持自动触达关闭。

### MUSE · `muse`

保留[现有契约](muse-sync-contract.md#muse-通话摘要入库)和 `/crm-mcp`，继续先预览通话，再沿用稳定来源编号、带时区的真实时间和时间精度核对原通话。只在确认当前 MUSE 宿主支持标准远程 Streamable HTTP 时，另建连接，填入 `muse` 输出的新 URL，通过宿主的私有凭据管理传入专用 Bearer 或 OAuth。宿主未提供公开且已核实的导入格式，因此不生成专有配置，也不要把原连接改指新路径。需用真实 MUSE 客户端在合成环境检查旧通话能否被新建议沿用，保留原文和补充记录。

### 阿里云百炼 · `bailian`

生成器适配 [Managed Agents 动态请求头](https://help.aliyun.com/zh/model-studio/managed-agents-custom-mcp-skills)。在[自定义 MCP](https://help.aliyun.com/zh/model-studio/custom-mcp)创建远程服务，使用生成的 `streamableHttp` 配置。原样保留 `Authorization` 值 `${Authorization}`。记录注册服务 ID（如 `mcp-xxxxxxxx`），挂载到 Agent 时选 `type=customer`，用该 ID 作 `mcp_servers[].name`，并在 `mcp_toolkit` 的 `mcp_server_name` 填同一 ID，启用所需工具。

由自己的受控后端创建会话。`POST /sessions` 的顶层 `mcp_configs[]` 中填相同的 `mcp_server_name`，在该项的 `headers.Authorization` 动态传入 `Bearer ` 加保顾的专用凭据。外层 API 的授权使用百炼自己的密钥。平台可以接触会话请求头，先确认留存和访问控制。工作区若不支持动态请求头，或未完成数据去向确认，暂停接入。该配置不代表千问消费端已连通。

### Dify · `dify`

在[工作区工具](https://docs.dify.ai/en/cloud/use-dify/workspace/tools)的 MCP 页面添加 HTTP 服务，填写 `dify` 输出的 URL、名称和稳定标识。优先 OAuth。授权服务允许 DCR 时保留动态注册，否则关闭 DCR 并使用预注册的客户端。连接后在目标应用选择该服务的查询工具，按需再加建议工具，检查工作区成员权限和共享范围。

如需由保顾主动调用 [Dify 已发布工作流](https://docs.dify.ai/en/api-reference/guides/workflow)，另设 `CRM_ASSISTANT_DIFY_JSON`，其中 `endpoint` 为工作流完整 HTTPS 运行地址，`key` 为单独的工作流 API 密钥。定义文本输入 `text` 和输出 `draft`，各不超过 2000 字符。顾问确认脱敏片段后才发起 blocking 请求。仅当返回 `data.status=succeeded` 且 `data.outputs.draft` 合规时显示草稿。工作流不会自动保存到客户记录。关闭 MCP 连接和停用工作流应分别处理。

## 每个入口的验收与停用

1. 选择独立合成客户，并在保顾准备两个相关场次和一个已有回电。开启只读后应仅见 `find_customers`、`customer_brief`、`open_followups` 和 `proposal_status`。用姓名或号码尾四位查客，重名时先追问，沿用本次 `selection_id`。比较保顾与客户端可见的场次、最近尝试、有效联络及未结任务。对授权之外的客户不能返回资料。
2. 允许建议并刷新后应多出 `propose_followup`。仅发送顾问选定的原话。通话须有稳定来源编号及带时区的实际时间，截图只精确到分时使用 `time_precision=minute`。各场答复分别传入，有原待办时优先沿用。相同请求重试保留同一 `request_id` 和内容。核对建议编号，已设公开基础地址时应带匹配的 `review_url`。
3. 用顾问身份打开对应建议，核对对象、来源、原话和预览后确认，再从原连接查 `proposal_status`。只有 `verified` 表示已核实。其他结果按逐项回执处理。回执不明时先查原建议，避免再次提交。外部助手没有确认、拨号或对外发送工具。
4. 在保顾将连接切回「关闭」并应用。检查新请求被拒，先前已收的建议仍由顾问处理。在客户端移除新增条目，在授权服务器撤销授权或停用专用凭据，清理测试环境。用户已在第三方对话输入的内容须按平台规则另行处理。

## 本地实测与复现

2026-12-13 北京时间，macOS 27.2.1 arm64，测试驱动 Node.js 24.18.0。使用合成客户、内存存储和临时独立 HOME，未使用第三方账号或模型。客户端仅能访问本机回环，服务地址固定为本地随机端口和 `/crm/crm-agent-mcp`，转发到进程内的真实 Fastify 路由。未验证生产反向代理、真实登录或实际业务数据。[脱敏摘要](agent-connect.results.json)保留 UTC 时间和分项结果。

| 入口 | 本次已验证 | 尚缺条件 |
| --- | --- | --- |
| Codex CLI 0.172.0 | PASS，app-server 直接调用全部五项，顾问 API 预览与确认，回读和核对入口正确 | 桌面界面、模型对话和真实授权未验 |
| Claude Code 2.1.332 | PASS，读取凭据变量，成功发现服务并请求只读四项 | 模型发起工具调用未验 |
| Gemini CLI 0.71.1 | PASS，可信目录下初始化及 ping，保顾记录最近访问 | 本次只做连接检查，未读取工具清单或调用工具 |
| Antigravity CLI 1.5.30 | PASS，一次性合成请求头、ACP 初始化时发现只读四项 | BLOCKED，ACP 会话需要登录，正式 OAuth 未验 |
| OpenClaw 2026.12.10（0f68edc） | PASS，临时官方 npm 包真实探测，模拟端列五项，保顾只读端列四项 | BLOCKED，临时目录未能持久化本地健康状态，Darwin ACL 检查提示。未启动真实 Gateway 或对话 |
| MUSE 旧接口 | PASS，合成协议回放与真实 Codex 新接口沿用同一通话 ID | BLOCKED，未使用真实 MUSE 客户端 |
| Claude 桌面和手机、ChatGPT Web、百炼、Dify | 生成地址或配置，核对公开文档 | BLOCKED，缺各端获准的测试工作区、授权服务或设备。未做真实登录与工具调用 |

五个 CLI 的连接在启用前和关闭后均返回 401。Codex 同一请求连续送达十次，只有一份建议，确认前新增通话为零，确认后共一通、两场答复，沿用原回电，未启用外部同步。另一个案例先从旧 `/crm-mcp` 登记，再经新连接补充，原话与通话编号不变，新增一条补充，旧接口复查仍为 `already_recorded`。两条建议最终均为 `verified`。

仓库已有依赖并构建共享包后执行。客户端测试要求 macOS 自带 `sandbox-exec` 和相应的 CLI。可在最后两条命令后指定单个 ID，默认依次检查 `codex claude-code gemini antigravity`。OpenClaw 需单独指定。脚本遇缺失命令或断言不符会报错，结果不会自动计为通过。

```sh
node --test scripts/tests/agent-connect.test.mjs
env -i HOME="$HOME" PATH="$PATH" node scripts/tests/agent-connect-clients.mjs
env -i HOME="$HOME" PATH="$PATH" node --import tsx scripts/tests/agent-connect-crm.mjs
```

OpenClaw 已安装时可直接加 `openclaw` 参数。若需复现本次 Apple Silicon 临时安装，以下命令会从官方 npm 源下载固定版本及其依赖，约需 1 GB 临时空间。[2026.12.10 包](https://www.npmjs.com/package/openclaw/v/2026.12.10)声明 Node `>=24.16.0 <25 || >=26.1.0`。测试驱动使用 24.18.0，OpenClaw 另从 PATH 选择了补丁更新的 Node。退出子 Shell 后删除该临时目录。

```sh
(
  set -eu
  temp=$(mktemp -d /tmp/baogu-openclaw.XXXXXXXX)
  trap 'rm -r -- "$temp"' EXIT
  mkdir -p "$temp/home" "$temp/work" "$temp/tmp"
  (
    cd "$temp/work"
    env -i PATH="$PATH" HOME="$temp/home" TMPDIR="$temp/tmp" NPM_CONFIG_USERCONFIG=/dev/null \
      npm install --registry=https://registry.npmjs.org --cache="$temp/cache" \
      --ignore-scripts --no-save --package-lock=false --omit=optional --no-audit --no-fund \
      openclaw@2026.12.10 @openclaw/fs-safe-darwin-arm64@0.28.2
  )
  export PATH="$temp/work/node_modules/.bin:$PATH"
  env -i HOME="$HOME" PATH="$PATH" node scripts/tests/agent-connect-clients.mjs openclaw
  env -i HOME="$HOME" PATH="$PATH" node --import tsx scripts/tests/agent-connect-crm.mjs openclaw
)
```

### 选型记录

- 复用客户端原生远程 MCP 和 [Codex app-server](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md) 的本地调用能力。测试只增加 Node 内置能力和仓库已有的 tsx，未新增运行时依赖。OpenClaw 使用[官方 MIT 包](https://www.npmjs.com/package/openclaw)，仅在临时目录探测。
- 适配各客户端的配置结构、变量展开和授权方式。通过版本化 CLI 实测区分健康检查、工具发现和真正的工具调用。
- 评估过官方 [MCP Inspector CLI](https://github.com/modelcontextprotocol/inspector/blob/main/clients/cli/README.md) 及其 [npm 包](https://www.npmjs.com/package/%40modelcontextprotocol/inspector)。它适合单独排查协议，但无法验证目标客户端如何处理配置、工作区信任与请求头。本次使用原客户端，避免维护额外代理和复制凭据。
