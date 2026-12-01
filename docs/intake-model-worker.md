# 自然语言草稿的模型入口

在「今日」打开自然语言录入，选择模型，输入文字并整理。预览可修改和删项，顾问最后确认所选目的地及原文。输入中的原始业务文字随本次选定的模型请求发送。更改提供方须重新整理，可用性以网页列出的服务状态为准。

| 入口 | 配置 | 如何验证 |
| --- | --- | --- |
| DeepSeek | 首尔 CRM 私有环境设置 `CRM_DEEPSEEK_API_KEY`，可选 `CRM_DEEPSEEK_MODEL`。默认 deepseek-flash。 | 输入一条虚构的工作备忘，检查预览拟写到 CRM 工作备忘。 |
| Antigravity CLI | 在已登录的 Mac 运行仓库内 `scripts/intake-model-worker.py`。工作机在线、CLI 可执行时接受拟稿。 | 成功得到当次输入对应的结构化草稿后，状态显示已验证。 |
| 自定义 API | 首尔私有环境设置完整 HTTPS `CRM_MODEL_ENDPOINT`、`CRM_MODEL_NAME`、`CRM_MODEL_KEY`。服务须接受 chat/completions、JSON 输出和 bearer 鉴权。 | 使用同一条虚构口述独立比较草稿和目的地。 |

Mac 工作机连接需要在首尔设置 `CRM_INTAKE_WORKER_TOKEN`，在 Mac 将同一专用令牌写入权限为 0600 的 JSON 配置。配置包含 `crm`（含 /crm/ 前缀的完整 HTTPS 网页根地址）、`token` 与 `agy`（本机可执行文件绝对路径）。可选 `apis` 字典支持 deepseek 和 custom，每项设置 endpoint、model、key，可将 API 凭据留在工作机。以 `python3 scripts/intake-model-worker.py /path/to/config.json` 启动。常驻时通过已有操作系统服务管理器运行；停止工作机或轮换专用令牌即可撤销该连接。

工作机仅领取短时内存中的草稿，服务重启或超时后应重新发起预览。应用不会自动改用另一个提供方。可用状态来自工作机近期签到或服务端配置；已验证状态来自当前应用进程中该提供方成功返回并经结构校验的结果。生产集成开关与逐项业务确认独立控制。

实现依据见 [DeepSeek Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/) 和 [Antigravity 无界面调用](https://antigravity.google/docs/cli/headless/)。
