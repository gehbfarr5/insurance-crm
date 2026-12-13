# 首尔模型服务与自然语言拟稿

保顾的后台处理以首尔独立运行为目标。顾问在 CRM 选择提供方。工作机离线或未登录时显示当前模型不可用，保留手动整理，不自动切换提供方。本文是部署和验收说明，当前运行位置以当次上线记录为准。

| 业务 | 调用方式 | 无写入验收 |
| --- | --- | --- |
| 今日自然语言查询 | 首尔 CRM → 本机队列 → Antigravity CLI | 发送条件不足的合成问题，模型应返回澄清 |
| 今日自然语言录入 | 同一队列，按明确目的地整理 | 运行提供方探测，验证工作备忘的原文和目的地 |
| 助手和快捷聊天跟进 | 同一队列，整理通话答复和下一步 | 模拟未接电话，不伪造承诺或待办 |
| 家庭卡 | 百度手写 OCR → 过滤文字块 → 同一队列 | 合成卡只到待核对，保留逐张授权、查重及人工确认 |
| 客户查找、待办和建议审核 | CRM 服务端查询与业务规则 | 无需运行 CLI，现有范围和审核权限不变 |

## 部署

1. 在首尔创建仅用于拟稿的普通系统账号 `crm-model`，主目录 `/var/lib/insurance-crm-model`，权限 0700。通过 [官方发行渠道](https://antigravity.google/docs/cli/getting-started/) 核对平台和校验和，安装 Linux amd64 版 `agy` 到 `/opt/insurance-crm-model/agy`。部署验证版本为 1.5.30。将仓库 [Python 工作机](../scripts/intake-model-worker.py) 放到同目录，命名为 `worker.py`。程序只由管理员更新。
2. 先在专用账号下运行 `agy login --status`。需要登录时优先通过 `agy login` 发起官方浏览器流程，只在这次登录期间转发本机回调端口，完成后关闭转发。不要搬运个人设备的登录文件或在聊天中传递授权码。核对同一服务账号的登录状态后仍需实测拟稿。不要把拟稿账号作为具备客户工具权限的外部 MCP 客户端。
3. 在服务器配置仅 root 可读的 `/etc/insurance-crm/model-worker.json`，权限 0600。字段 `crm` 使用 `http://127.0.0.1:3100`，不加代理前缀。字段 `agy` 使用上述可执行文件绝对路径。`token` 与当前 CRM 的 `CRM_INTAKE_WORKER_TOKEN` 一致，独立于顾问、MCP 和 Apple 凭据。通过 [systemd 单元](../deploy/systemd/insurance-crm-model.service) 的 LoadCredential 传入，并在专用临时目录生成 0600 副本，停止服务即清理。服务账号无 Docker 和管理员权限。
4. 用 systemd-analyze verify 检查单元。先在独立队列验证心跳和结构化结果，再用该账号执行一次带真实模型的合成拟稿。确认旧队列没有在办请求。暂停旧 Mac 拟稿 LaunchAgent，不影响 Apple 备忘录工作机。代理关闭外部 `/crm/intake-worker/`，保留公开的顾问 API、MCP 和家庭卡单独的上传配置。模型请求的读取超时要覆盖 90 秒工作机等待，家庭卡还需覆盖 OCR。
5. 启动服务后，逐项验收上表，逐次比对首尔 journal 的完成事件和正式入口返回。只有服务器已确认收到有效 JSON 时才有完成事件，业务字段正确性由调用方核实。单看心跳无法判定是哪台机器完成请求。在旧心跳过期后再次查询在线状态，核对当前服务的型号和重启计数。验证后设置开机启动。

## 型号和结构化结果

通过 `agy models` 核对当前账号可用的[型号](https://antigravity.google/docs/models/)。2026-12-13 首尔限定试用经确认固定使用 Antigravity 内的 Claude Sonnet 5.5。专用 systemd 单元设置 `Environment=CRM_AGY_MODEL=claude-sonnet-5-5-low`，预检和正式单元使用同一配置。该服务不会自动改投 Gemini 或其他模型。独立运行旧配置而未指定型号时沿用 CLI 默认选择。显式空值或非法参数会阻止工作机领取请求。模型选择不能来自页面、客户原文或队列，失败不得自动改用其他模型。更改合作模型前需核对资料处理授权，家庭卡仍须逐张确认。

按[无界面运行说明](https://antigravity.google/docs/cli/headless/)从终态 `result` 读取 `structured_output`。仅接受成功且包含 `items` 数组的对象，业务字段仍由 CRM 校验。实测 CLI 1.5.30 在 `response` 中可能追加说明文字，不能将该字段作为草稿或截取其中的 JSON。升级或改变型号时要复测多条件查客、原文备忘、次日回电、同一通话多场邀约及含折行地址的家庭卡。

## 隔离和回退

原文经标准输入传给 CLI，单次临时工作区，用后清理，设置历史条数为零。保留 CLI 沙箱，禁止工作区外读取、命令、写文件、MCP 和网址工具。原文仍会提交给顾问选择的提供方，其留存策略另行适用。工作机通过回环连接领取短时内存任务，5 秒轮询，处理中每 12 秒心跳，超过 45 秒未签到时按离线处理。切换前先处理未完成的预览，不在两台机器上并行领取。

若失败，先停止首尔模型工作机，恢复原代理配置并校验，再重新启用原拟稿服务。登录失效时由账号本人在首尔重新授权，完成合成测试后再切换。不得以换模型或关闭沙箱处理授权故障。

## 其他通道

- DeepSeek 和自定义 HTTPS 模型原生支持服务器配置。前者使用 `CRM_DEEPSEEK_API_KEY` 和可选 `CRM_DEEPSEEK_MODEL`，后者使用完整的 `CRM_MODEL_ENDPOINT`、`CRM_MODEL_NAME`、`CRM_MODEL_KEY`，要求兼容 Chat Completions、JSON 输出和 Bearer 鉴权。保留原工作机可选的 `apis` 配置，迁移时只启用已授权的提供方。
- [外部助手](agent-connect.md) 中的 Codex、Claude Code、Gemini、Antigravity 和 OpenClaw 可在首尔分别生成回环 MCP 配置。须按客户端分别授权，不能共享模型工作机身份。ChatGPT、Claude 云端、百炼、Dify 和 MUSE 沿用各自服务接入方式。拟稿服务不负责替用户登录其他平台。
- iCloud 新备忘录、提醒、日历、通讯录和科技个险直连沿用各自服务器通路。[历史 Apple 备忘录](icloud-notes-worker.md) 仍可能绑定原 Mac，需要按原编号核对后才可迁移。电话、相机、语音输入和账号交互验证是顾问在终端主动发起的动作，不设后台自动外呼。

## 技术选择

复用仓库的短时队列和 Google [官方无界面 CLI](https://antigravity.google/docs/cli/headless/) 与[终端沙箱](https://antigravity.google/docs/sandbox/)，适配 Linux systemd 255 和独立服务账号。沿用已安装系统组件与 Python 标准库，无新增 npm 或 PyPI 依赖，不在仓库分发 Google 二进制文件。检索到的 [社区 CLI 参考](https://github.com/qwe840608/agy-skill/blob/main/references/cli-and-headless.md) 以 Windows 旧版为主，对当前 Linux 服务和版本的适配及维护证据不足，未引入。另建对公网的常驻代理会增加入口和身份管理成本，未采用。
