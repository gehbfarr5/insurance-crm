# 首尔模型服务与自然语言拟稿

首页、快捷聊天和跟进共用「保顾 Agent」。新设备及旧手动偏好使用服务端 `CRM_AGENT_DEFAULT_PROVIDER`，未指定时为 `antigravity`。可在「设置 → 自然语言整理」指定这台设备的服务。服务不可用时保留原文供重试，不自动改投其他服务。录入先预览，顾问最终确认后才写入业务记录。本文说明接入及验收方法，线上启用情况以当次部署记录为准。

| 业务 | 调用方式 | 无写入验收 |
| --- | --- | --- |
| 首页和快捷聊天 | CRM 通过 `/api/v1/assistant/route` 识别意图，CLI 服务通过内存队列收发 | 发送条件不足的合成问题，模型应返回澄清 |
| 自然语言录入 | 同一队列，按明确目的地整理 | 运行提供方探测，验证工作备忘的原文和目的地 |
| 助手和快捷聊天跟进 | 同一队列，整理通话答复和下一步 | 模拟未接电话，不伪造承诺或待办 |
| 家庭卡 | 百度手写 OCR → 过滤文字块 → 同一队列 | 合成卡只到待核对，保留逐张授权、查重及人工确认 |
| 客户查找、待办和建议审核 | CRM 服务端查询与业务规则 | 无需运行 CLI，现有范围和审核权限不变 |

## Codex CLI 本地接入

这里的 `codex` 提供文本拟稿。外部 Codex 访问 CRM 另走[外部助手授权](agent-connect.md)，两者的权限、登录和连通性分别核对。启动本地拟稿服务无需启用任何外部 MCP 客户端。

1. 使用独立的本地 CRM 实例和合成数据，设置仅本次联测使用的 `CRM_INTAKE_WORKER_TOKEN`。要将 Codex 作为联测默认服务，在该实例设置 `CRM_AGENT_DEFAULT_PROVIDER=codex`。本机核对版本为 Codex CLI 0.172.0。其他版本先复测命令、返回事件和工具列表。
2. 指定专用、权限 0700 的 `CODEX_HOME`。由服务账号本人通过官方 [Codex 登录流程](https://developers.openai.com/codex/auth/) 完成授权。以相同目录运行 `codex login status`。不复制个人登录材料。工作机仅读取配置中的目录路径，由 CLI 处理登录。已有交互式个人配置、项目指令和插件不应混入工作机。
3. 在仓库外创建仅服务账号可读的 0600 JSON 文件，分别替换下列本机路径和临时队列令牌。可执行文件使用独立的原生 CLI 绝对路径。可选的 `CRM_CODEX_MODEL` 只在工作机进程设置，为空或格式非法会阻止启动。未设置时使用该 CLI 当前默认型号。

```json
{
  "crm": "http://127.0.0.1:3100",
  "token": "<local-test-queue-token>",
  "codex": "/opt/homebrew/bin/codex",
  "codex_home": "/absolute/path/to/isolated-codex-home"
}
```

4. 从代码根目录运行 `python3 -IBu scripts/intake-model-worker.py /absolute/path/to/worker.json`。启动时检查路径、全局指令文件和登录状态。只为实际配置的服务领取任务。建议 Codex 与 Antigravity 分开运行，每个进程只配置自己的 CLI。两者在同一进程中会串行执行，任一启动检查失败也会影响整个进程。
5. 在「设置 → 自然语言整理」确认 Codex CLI 已连接，再点「测试连接」。该操作会向模型发送固定虚构文字，校验目的地和正文，未创建真实备忘。再通过首页测试查客、跟进和备忘的核对预览。区分心跳、合成拟稿通过和最终业务写入回执。仅有心跳无法证明模型可用或配置完成。

### 独立运行

首尔使用[独立单元](../deploy/systemd/insurance-crm-codex.service)和无管理员权限的系统账号 `crm-codex`。安装与本地核验过的版本相同的 Linux x64 原生 CLI，核对发行包完整性。程序及工作机位于 `/opt/insurance-crm-codex`，账号目录为 `/var/lib/insurance-crm-codex`。服务端专用的 `/etc/insurance-crm/codex-worker.json` 使用上述结构、回环地址、现有工作队列凭据及该单元对应的 CLI 与登录目录。此文件仅供 root 读取，由 systemd 交付。通过官方登录流程由账号持有人授权，核验登录状态后再启动。无需向公网开放队列、回调或模型端口。

在「设置 → 自然语言整理 → 服务管理」可查看各服务状态并分别测试。测试另一项不会修改设备选择。工作机失去登录授权时，先停止这一个单元，完成重新授权，再验证连接和合成草稿。回退时仅停止并禁用 `insurance-crm-codex`，不触碰其他服务或登录资料。

### 隔离与结果判定

沿用 [OpenAI 非交互模式](https://developers.openai.com/codex/noninteractive/) 与 [0.172.0 命令参数](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/exec/src/cli.rs)，以 Python 标准库调用已有二进制文件。不新增 SDK 依赖或分发 CLI。直连 Responses API 也可实现结构化结果，但需另行配置 API 身份和计费，本次复用现有 CLI 登录方案。

- 每次调用使用临时工作目录、独立的 HOME、日志和 SQLite 位置。工作机只向 CLI 传入最少环境变量，客户文本经标准输入发送。禁用项目指令、插件、Shell、浏览器、搜索、子代理、记忆和用户 MCP 配置，保留只读沙箱。使用 `--ephemeral` 时仍要留意[全局指令的独立加载逻辑](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/codex-home/src/instructions/mod.rs)。因此常驻进程发现 `AGENTS.md` 或 `AGENTS.override.md` 时拒绝启动。独立服务账号应无管理员、Docker 和客户文件权限。云端仍接收顾问提交的文本，需另行确认处理范围。
- 通过 `--output-schema` 传入服务端限定的字段和枚举。按 [Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs/) 的要求把可选属性表示为必填但允许 null，接收后移除这些空值。查询和分流沿用 Antigravity 的 `items: []` 与序列化 `question`，业务字段由 CRM 再校验。
- 只接受正常退出、完整一轮、唯一结构化回答的 [JSONL 事件](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/exec/src/exec_events.rs)。0.172.0 把[启动警告与部分错误](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/exec/src/event_processor_with_jsonl_output.rs#L431-L475)编码为同一类型。仅在正式处理前接受与关闭 Code Mode 完全匹配的那条提示，记录 `Codex Code Mode disabled`。其余异常、工具调用、改派模型、超时或无效结果均按失败返回。日志不记录原文或模型回答。
- 离线测试命令为 `python3 -IB -m unittest discover -s scripts/tests -p test_intake_model_worker.py -v`。单测模拟 CLI 进程和队列，不能替代实际登录与合成模型调用。试用结束先核实在办草稿，再停止本地 Codex 进程，按需恢复先前的服务端默认项和设备偏好，保留业务草稿与回执。不会自动改变首尔配置。

## Antigravity CLI 首尔部署

1. 在首尔创建仅用于拟稿的普通系统账号 `crm-model`，主目录 `/var/lib/insurance-crm-model`，权限 0700。通过 [官方发行渠道](https://antigravity.google/docs/cli/getting-started/) 核对平台和校验和，安装 Linux amd64 版 `agy` 到 `/opt/insurance-crm-model/agy`。部署验证版本为 1.5.30。将仓库 [Python 工作机](../scripts/intake-model-worker.py) 放到同目录，命名为 `worker.py`。程序只由管理员更新。
2. 先在专用账号下运行 `agy login --status`。需要登录时优先通过 `agy login` 发起官方浏览器流程，只在这次登录期间转发本机回调端口，完成后关闭转发。不要搬运个人设备的登录文件或在聊天中传递授权码。核对同一服务账号的登录状态后仍需实测拟稿。不要把拟稿账号作为具备客户工具权限的外部 MCP 客户端。
3. 在服务器配置仅 root 可读的 `/etc/insurance-crm/model-worker.json`，权限 0600。字段 `crm` 使用 `http://127.0.0.1:3100`，不加代理前缀。字段 `agy` 使用上述可执行文件绝对路径。`token` 与当前 CRM 的 `CRM_INTAKE_WORKER_TOKEN` 一致，独立于顾问、MCP 和 Apple 凭据。通过 [systemd 单元](../deploy/systemd/insurance-crm-model.service) 的 LoadCredential 传入，并在专用临时目录生成 0600 副本，停止服务即清理。服务账号无 Docker 和管理员权限。
4. 用 systemd-analyze verify 检查单元。先在独立队列验证心跳和结构化结果，再用该账号执行一次带真实模型的合成拟稿。确认旧队列没有在办请求。暂停旧 Mac 拟稿 LaunchAgent，不影响 Apple 备忘录工作机。代理关闭外部 `/crm/intake-worker/`，保留公开的顾问 API、MCP 和家庭卡单独的上传配置。模型请求的读取超时要覆盖 90 秒工作机等待，家庭卡还需覆盖 OCR。
5. 启动服务后，逐项验收上表，逐次比对首尔 journal 的完成事件和正式入口返回。只有服务器已确认收到有效 JSON 时才有完成事件，业务字段正确性由调用方核实。单看心跳无法判定是哪台机器完成请求。在旧心跳过期后再次查询在线状态，核对当前服务的型号和重启计数。验证后设置开机启动。

### 型号和结构化结果

通过 `agy models` 核对当前账号可用的[型号](https://antigravity.google/docs/models/)。2026-12-15 经确认，首尔在 Antigravity 中选用 Gemini 4 Neon（Medium）。专用 systemd 单元设置 `Environment=CRM_AGY_MODEL=gemini-4-neon-medium`，预检和正式单元使用同一配置。首次隔离测试收到 HTTP 400（FAILED_PRECONDITION，所在地区不支持）。型号列表可见不能证明模型可调用。预检失败时保持单元停用，禁止改回已弃用的 Claude。独立运行旧配置而未指定型号时沿用 CLI 默认选择。显式空值或非法参数会阻止工作机领取请求。模型选择不能来自页面、客户原文或队列，失败不得自动改用其他模型。更改合作模型前需核对资料处理授权，家庭卡仍须逐张确认。

按[无界面运行说明](https://antigravity.google/docs/cli/headless/)从终态 `result` 读取 `structured_output`。仅接受成功且包含 `items` 数组的对象，业务字段仍由 CRM 校验。实测 CLI 1.5.30 在 `response` 中可能追加说明文字，不能将该字段作为草稿或截取其中的 JSON。升级或改变型号时要复测多条件查客、原文备忘、次日回电、同一通话多场邀约及含折行地址的家庭卡。

### 隔离和回退

原文经标准输入传给 CLI，单次临时工作区，用后清理，设置历史条数为零。保留 CLI 沙箱，禁止工作区外读取、命令、写文件、MCP 和网址工具。原文仍会提交给顾问选择的提供方，其留存策略另行适用。工作机通过回环连接领取短时内存任务，5 秒轮询，处理中每 12 秒心跳，超过 45 秒未签到时按离线处理。切换前先处理未完成的预览，不在两台机器上并行领取。

若失败，先停止首尔模型工作机，保留业务记录和有效授权。修复后须用同一型号重新通过隔离预检，才可恢复服务。登录失效时由账号本人在首尔重新授权，完成合成测试后再切换。不得以换模型或关闭沙箱处理授权故障。

## 其他通道

- 2026-12-15 首尔使用 [DeepSeek 独立单元](../deploy/systemd/insurance-crm-deepseek.service) 及同版本工作机。单元通过 LoadCredential 从 root 专用的 /etc/insurance-crm/deepseek-worker.json 加载配置，仅在生命周期内保留权限 0600 的副本。只启用 apis.deepseek，模型为 deepseek-flash，使用 CRM 单独的 API 密钥。生产应用不重复配置此密钥。停用时先核对队列，再单独停用该单元。本机 Reasonix 配置保持不变。
- DeepSeek 和自定义 HTTPS 模型原生支持服务器配置。前者使用 `CRM_DEEPSEEK_API_KEY` 和可选 `CRM_DEEPSEEK_MODEL`，后者使用完整的 `CRM_MODEL_ENDPOINT`、`CRM_MODEL_NAME`、`CRM_MODEL_KEY`，要求兼容 Chat Completions、JSON 输出和 Bearer 鉴权。保留原工作机可选的 `apis` 配置，迁移时只启用已授权的提供方。
- [外部助手](agent-connect.md) 中的 Codex、Claude Code、Gemini、Antigravity 和 OpenClaw 可在首尔分别生成回环 MCP 配置。须按客户端分别授权，不能共享模型工作机身份。ChatGPT、Claude 云端、百炼、Dify 和 MUSE 沿用各自服务接入方式。拟稿服务不负责替用户登录其他平台。
- iCloud 新备忘录、提醒、日历、通讯录和科技个险直连沿用各自服务器通路。[历史 Apple 备忘录](icloud-notes-worker.md) 仍可能绑定原 Mac，需要按原编号核对后才可迁移。电话、相机、语音输入和账号交互验证是顾问在终端主动发起的动作，不设后台自动外呼。

## 技术选择

复用仓库的短时队列和 Google [官方无界面 CLI](https://antigravity.google/docs/cli/headless/) 与[终端沙箱](https://antigravity.google/docs/sandbox/)，适配 Linux systemd 255 和独立服务账号。沿用已安装系统组件与 Python 标准库，无新增 npm 或 PyPI 依赖，不在仓库分发 Google 二进制文件。检索到的 [社区 CLI 参考](https://github.com/qwe840608/agy-skill/blob/main/references/cli-and-headless.md) 以 Windows 旧版为主，对当前 Linux 服务和版本的适配及维护证据不足，未引入。另建对公网的常驻代理会增加入口和身份管理成本，未采用。
