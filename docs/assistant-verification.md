# 保顾 CRM 助手联测记录

## 2026-12-15 本地复测 · P0 和 P1

基于 `2.1.2-rc.2` 的 `b05b46d73cc3003e86cde75651cbc8ecdf28c811`。本次仅本地开发联测，未部署，未变更正式账号、客户数据、外部授权或数据库结构。

首页和快捷聊天的自由文本通过 `POST /api/v1/assistant/route` 处理，一次请求返回一个意图及可核对的结果。跟进原话修改后，顾问重新提交时使用 `/assistant/interpret`。待办追问仅携带当次输入和筛选条件。客户 ID、活动、回电及权限由 CRM 核对。确认前允许暂存预览，业务写入只由顾问确认触发，按原编号读取回执。外部 Codex 的 MCP 权限单独管理。

复用现有队列和 [Codex 非交互模式](https://developers.openai.com/codex/noninteractive/)，适配 [OpenAI Codex CLI](https://github.com/openai/codex) 的结构化输出和事件。同一输入只需一次模型请求，避免二次外发。直连 API 需要另配账户、计费和数据范围。本次未新增 SDK、密钥或跨服务自动切换。常驻服务的隔离登录和回退见[工作机说明](intake-model-worker.md)。

| 核对项 | 本地结果 |
| --- | --- |
| 构建与常规自动化 | PASS，Node 24.18.0、pnpm 11.1.1，shared 32、web 140、server 209。默认服务端测试另有 19 个条件跳过项。Vite 提示主包约 624 kB 和 IntakePanel 同时静态与动态引用。 |
| 临时 PostgreSQL 16.16 | PASS，18 项助手与写入检查、20 项事务与并发检查。独立测试还包含额外数据库路径，不能与跳过项逐一相减。数据库已关闭并清理。 |
| CLI 与工作机 | PASS，Python 单测 14 项。Antigravity CLI 1.5.31 与 Codex CLI 0.172.0 各 9 个合成场景，覆盖探测、查客、筛客、日程、待办、条件追问、备忘、跟进、未接通重整。 |
| Chromium 141 与真实 CLI | PASS，旧手动偏好采用后端默认服务。Codex 首页备忘确认前 0 条，确认后按 ID 与正文读回 1 条。Antigravity 快捷聊天跟进识别两场答复和次日回电，因资料不全停在核对，未写入。 |
| Chromium 141 与合成响应 | PASS，320 至 1440 像素，覆盖状态与故障、重试、同名、迟到结果、外部建议审核、拒绝与回执。未使用真机或生产账号。 |

### 本地复现

在已安装项目依赖的仓库根目录运行。浏览器用例需 Playwright 和本机 Chromium，可通过 `NODE_PATH`、`CHROMIUM`、`EVIDENCE_DIR` 指定模块、浏览器路径和已创建的截图目录。先隔离生产环境变量。

```sh
pnpm build
pnpm test
python3 -IB -m unittest discover -s scripts/tests -p test_intake_model_worker.py -v
node packages/web/tests/assistant-agent.cjs
node packages/web/tests/agent-status.cjs
node scripts/tests/crm201-assistant.cjs
node --import tsx scripts/tests/agent-connect-web.mjs
```

下面两条命令调用当前登录的云端模型，消耗该账号额度。仅接受脚本内固定的虚构文本，调用前核对服务和原文。测试使用一次性队列凭据、内存 CRM 和随机本地回环端口，结束后自动关闭。测试仅调用工作机的拟稿函数，不验证常驻账号。去掉 `--web` 可测试服务端和队列，场景可选 `probe`、`lookup`、`screen`、`calendar`、`due`、`refine`、`memo`、`follow`、`interpret`。

```sh
node --import tsx scripts/tests/agent-model-smoke.mjs codex memo --web
CRM_AGY_MODEL=claude-sonnet-5-5-low node --import tsx scripts/tests/agent-model-smoke.mjs antigravity follow --web
```

如需回退，先核实已确认事项的回执，再停用试用进程，使用原工作区和原服务设置。保留草稿、回执和已确认记录。

---

## 2.1.0-dev.1 历史联测

2026 年 12 月 13 日，北京时间。工作分支 `feat/crm-assistant-agents`，接续本地导航修订 `09ab579`。本轮仅开发及本地联测。线上只读核实为 2.0.1、11 个迁移，沿用 `cbb1f31` 发布记录中的镜像。未推送、部署或变更真实客户端和第三方账户。

## 顾问操作

1. 助手首页从逾期承诺、今日约定或上次名单继续。输入“下周要联系哪些人”，再按地区、日期或暂停电话条件筛选。姓名、称谓及号码末四位用于缩小候选范围。先选人，再看上次外呼、有效联络、场次和原待办。没有时刻的日期保留原精度。
2. 客户页的快捷聊天可以明确带入当前客户。“整理跟进”支持本地规则、已配置的模型和另行配置的 Dify 脱敏草稿。相对日期在选定通话后以该通话的北京日期为准。明确填写实际通话时间、场次和行动，不确定时保留原话。
3. 外部连接先只读，再开放建议。外部只能使用指定客户范围内的候选、必要事实、时间及状态，不会取得完整客户档案。配置公开地址后，提交建议返回核对链接。顾问登录保顾，在待核对内核对原话、改动、版本和目标。拒绝不会修改业务记录。
4. 保存后分项核对。部分完成或未核实的请求沿用原编号和已确认的内容，避免重复拨号、待办或记录。查看结果时注意区分已邀请、明确答应、实际到场。确认只涉及 CRM，不会主动拨号、群发、登记签到或写入外部日历。

## 验证范围

| 项目 | 结果 | 证据及边界 |
| --- | --- | --- |
| 构建 | PASS | Node 22.23.4、pnpm 11.1.1。共享包、前后端 TypeScript 构建。Vite 提示主包超过 500 kB。旧版 1.8.2 独立构建并试合并，保留主入口与离线脚本。 |
| 自动化 | PASS | 共享 19、Web 120、服务端 237，共 376 项。两个 SQL 专用场景跳过了内存分支，相应的 PostgreSQL 分支通过。独立连接配置生成器另有 3 项测试。 |
| 核心业务 | PASS | 内存和本机隔离 PostgreSQL 16.16 分别 14 项。另有 8 项接口、解析及授权测试，已包含在服务端总数内。测试数据全部为虚构案例。 |
| 协议 | PASS | 官方 TypeScript 客户端 1.32.2 及 2.5.0，传统 2025-11-25 与新式 2026-07-28 协议均实测五工具和顾问确认。旧版 2025-03-26 与 2025-06-18 协商另测。 |
| 真实客户端，本机隔离配置 | 分端记录 | [实测摘要](agent-connect.results.json)与[接入指南](agent-connect.md)。Codex CLI 实际调用五项工具。Claude Code、Antigravity、OpenClaw 发现工具，Gemini CLI 完成初始化与 ping。五端关闭后均收到 401。 |
| MUSE 原通话 | PASS，协议回放 | 原接口登记后新连接沿用同一通话与回电，另存补充并分别更新两场答复。未登录 MUSE。 |
| 云平台请求 | PASS，仅本机模拟 | 十种连接身份均验证访问范围。额外以本机 HTTPS 模拟 ChatGPT、Claude、百炼、Dify、MUSE 的请求和 OAuth 自省，验证路径前缀、建议、顾问确认、回读和停用。Dify 工作流仅发送选中的片段，暂停或无效输出不记成功。 |
| 实际网页与内存服务 | PASS，浏览器模拟 | Chromium 141，390×844、430×932、767×900、768×900、1126×701、1280×800、1440×900。430 和 1280 用深色模式。包含直达待核对、确认、第二份建议拒绝、查客、核实待办、整理与仅记备忘。 |
| 前端模拟延迟 | PASS，拦截请求 | 两档视口模拟迟到结果、登出隔离、追问、工作流确认、通话时间重核、场次核对、编辑及权限切换。 |
| 真实授权及试用 | BLOCKED，超出本轮范围 | 还需获准的真实客户端、账户、公开授权服务及真机。当前证据不能替代真实模型、手机试用、线上代理、外呼效率和活动日验收。 |

## 复现与配置

按[接入指南](agent-connect.md)使用独立连接。测试在空白环境运行，不加载真实账户的环境配置。PG 测试每个测试变量指向专用的合成数据库，先加载 `packages/server/drizzle/0000_initial_schema.sql` 并运行现有迁移。新测试使用 `CRM_AGENT_TEST_DATABASE`。未提供该变量时只执行相应内存分支。

```sh
pnpm build
pnpm test
node --test scripts/tests/agent-connect.test.mjs
node --import tsx scripts/tests/agent-connect-https.mjs
node --import tsx scripts/tests/agent-connect-web.mjs
node packages/web/tests/assistant-agent.cjs
```

HTTPS 脚本需要 OpenSSL 3 和支持 `tls.setDefaultCACertificates` 的 Node（本次使用 22.23.4）。临时证书仅用于回环测试，测试进程单独信任。网页脚本需要本机 Playwright，可用 `NODE_PATH` 指定已安装模块根目录，`CHROMIUM` 指定浏览器可执行文件，`EVIDENCE_DIR` 指向已有的空截图目录。实测 CLI 的脚本、软件版本与限制见接入指南。以上不会建立正式连接。

## 数据与回退

新增 [0012 迁移](../packages/server/drizzle/0012_agent_proposals.sql)，只增加四张表及索引。选择引用 15 分钟有效，过期引用在下一次生成引用时清理。未处理建议 7 天后失效。服务中断时同一客户的短时确认占用最多保留 5 分钟。建议、修改记录及回执尚无自动清理任务，正式启用前需确定保存期限。顾问登录与受限连接使用不同身份。已有广权限连接不会因本次改动自动收窄。

可以逐连接切回只读或关闭。关闭会阻止该连接后续访问，保顾仍可处理已收建议。外部应用自行留存的信息需在对应平台单独管理。若以后回退应用，应先暂停新增建议，核对正在处理及部分完成的记录，再恢复前版应用、移除新连接配置并保留新增表和业务事实。本轮没有改变线上应用或数据库。
