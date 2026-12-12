# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/) 语义化版本规范，每次正式上线或结构性迭代均更新本文件并打 Git Annotated Tag（`vX.Y.Z`）。

## [2.0.0] - 2026-12-12

- 助手与今日独立，增加全局搜索、快捷聊天、待核对、工作备忘及平台会入口。手机可打开设置搜索和退出账户。长列表、窄屏、键盘焦点及减少动态单独适配。
- 客户名单支持条件视图、原批次续作、下周联系和已联系。外呼按拨号编号暂存，允许先查排期、未接并下一位、稍后补录和原通话补充。顾问主动拨号，系统不推定接通。
- 确认一通电话可以逐场登记答复，复用或新建回电。保留现场出席更正和逐客户复盘，支持来源追溯、待重约、取消后的通知名单与后续服务。
- 手动整理不调用模型，写入预览按条目核对。修复重复建档、版本冲突、过期名单和移动任务误删联动。仅 CRM 的操作不扩大外部写入范围。
- PostgreSQL 增量 0010_call_workflows 添加字段、关联表及幂等回执。上线前验证备份和新旧版本兼容，回退应用时保留新增字段、表及已登记事实。

## [1.8.2] - 2026-12-10

- 修复桌面客户列表被内容撑开后滚轮失效的问题。表格内滚动，表头和翻页始终可见，长备注在单元格内截断。
- 手机客户档案打开时从顶部显示，由页面连续滚动。返回客户列表时恢复原来的位置。

## [1.8.1] - 2026-12-02

- 新增 `/ready`，检查 PostgreSQL、核心表的访问权限和迁移记录。原 `/health` 仍检查应用进程。
- 确认新建独立 iCloud 提醒时，在派发前记录 Apple 原件编号。回执丢失后按此编号读回，核对原文、日期与状态。重复确认沿用原回执。

- 从 iCloud 读取已关联联系人时，按原卡版本导入姓名、电话、生日、地址和单位，同时更新比对基准。后台回写也使用已核对的 Apple 值，避免「仅 CRM」的中间修改被误报为冲突。
- 提醒事项分别核对完成状态、标题、备注、时间和优先级。手机上完成提醒时可以合并 CRM 的独立修改，仍有差异的事项保留冲突状态。
- 待办的并发修改只更新请求中指定的字段。科技个险的工作机和服务端共用数据库领单，只有实际领取的设备和执行次数可以提交回执。重复回执读回原结果。
- 修改客户资料时，客户版本、iCloud 投递任务、科技个险回写任务和审计一起提交。普通沟通及其关联待办、拜访回写任务和审计也一起提交。
- 网页快捷跟进和 MCP 普通沟通支持使用同一 `request_id` 重试。已成功的请求返回原记录。同一编号用于不同内容，或原记录已删除时，接口返回冲突。旧客户端可继续省略该字段，电话登记继续沿用 `source_call_id`。
- 筛客的名单、人数、通话统计和当前页档案使用同一数据库快照。保存时按所见顺序记录成员，证件只解密当前页。历史名单保留原成员和顺序。
- 增量迁移 `0009_interaction_receipts` 创建普通沟通回执表。降版时保留该表，先核对尚未取得回执的提交，旧版客户端和服务端均按原有重试语义工作。

## [1.8.0] - 2026-12-02

- Today 增加近七日工作汇报和可点选的四周热力图。顾问可显式保存筛客名单并从工作记录重新打开。周报分别统计业务动作、联系到的客户和待核对写入。
- 顾问按最终原文确认 iCloud 写入，可当场执行或交给首尔后台。日历及原事件备注、联系人及其资料和备注、受管备忘录、独立提醒均可查看写入日志。日志保留发起人、目标、确认内容、处理时间和原件读回。
- 已关联客户的资料变动与已绑定活动的改期或取消按规则同步。客户和活动编辑支持本次仅存 CRM。工作提醒沿用独立列表与 MUSE 标题规范。
- 新增 PostgreSQL 增量迁移 0007、0008，保存后台任务、逐项执行历史和筛客快照。[运行、暂停与回退](docs/icloud-delivery.md)

## [1.7.0] - 2026-12-02

- Today 的「待跟进」合并 iCloud 工作提醒及 CRM 待办。首页显示逾期、今天、以后和未定日期的数量；今天没有到期事项时显示最近一次未来跟进。
- 「工作备忘」同时呈现 CRM 备忘和经 CRM 创建的 iCloud 原笔记。首尔复用既有 Apple 会话，顾问可预览并确认新建、编辑或移至最近删除。网页缓存标明来源和时效。部署、停写和回退见[备忘录操作说明](docs/icloud-notes-worker.md)。
- 手工和模型整理的联系人交流事实、提醒标题及来源沿用同一份 MUSE 写入规范。确认时再次核对，历史联系人备注保持原样。

## [1.6.0] - 2026-12-02

- 增加经 Mac 原生备忘录执行的 iCloud 笔记通道。顾问按现有预览流程确认，首尔通过独立认证的工作机新建、修改或删除该通道登记的原笔记，支持按编号读回和并发版本核对。
- 复用现有 Today 页面与确认回执，Mac 工作机及账号、文件夹、停用和恢复方式见 [操作说明](docs/icloud-notes-worker.md)。

## [1.5.0] - 2026-12-02

- 网页、浏览器标签和主屏幕应用统一命名为 CRM。保留 Today 与客户两个主入口，工作日程、到期待办和最近备忘分栏，统一记录入口，保留从客户详情查看空档再返回原客户的路径。
- 浏览器按登录身份加密缓存已读取的日程、提醒、CRM 待办、备忘和活动关联。后台逐来源刷新，离线显示同步时间，支持重新打开，退出清除设备缓存。
- 页首呈现科技个险、iCloud 和 Google 的连接核验结果。新增日期与导航切换、待办勾选动效，支持系统外观和减少动态设置。

## [1.4.0] - 2026-12-02

- 网页以「今日」和「客户」作为主导航。今日汇集 iCloud 工作日程、提醒、工作备忘和客户动态，客户页保留条件筛选、原生拨号后登记、客户与保单档案。
- 一通电话可涉及多场活动。补充说明关联原通话，活动支持逐客户判断、复用已有跟进、出席更正历史、原日程绑定和取消。
- 自然语言入口支持 DeepSeek、Antigravity CLI、自定义兼容 API 及手工编辑。预览展示拟写原文、目标和版本，确认后逐项派发并读回。模型仅拟稿。
- 增量迁移 0005 和 0006 保存关联、出席历史、已确认内容和读回回执。限定新的工作流工具可按顾问或单项 Agent 权限使用。

## [1.3.0] - 2026-11-28

正式上线 **v1.4 统一写入引擎** 与 **Google 套件官方 API 双线同步后端（Contacts People API + Calendar API v3 + Tasks API v1）**，将 `/crm-mcp` 工具集扩展至 22 项，并与既有 iCloud 通道独立开关并行。

### Added
- **v1.4 统一写入与风控引擎（`packages/shared/src/v14-sync-rules.ts`）**：代码化固化联系人 v1.4 精简备注模板（含 `身份证号`、不含保单/CRM 内部字段、原生 `客户` 组、三项读回核对）、日历 6 业务 Emoji 与平台会/一对一/生日模板、锁屏标题敏感明文硬拦截、会前 2h / 会后 18:00 伴生提醒生成，以及 `V14WriteGuard`（UNKNOWN 停写与两次读回对账状态机）。
- **Google 套件官方 API 双线服务（`packages/server/src/services/google-sync.ts`）**：零外部依赖接入 Google People API v1、Calendar API v3（`工作` & `生日 🎉`）与 Tasks API v1（四列表路由，严格遵守“用户删除的提醒绝不重建”与 `If-Match` ETag 防覆盖），由独立写开关控制，与现有 iCloud 并行互不干扰。
- **6 项全新 Google & v1.4 MCP 工具（`/crm-mcp` 共 22 项）及 REST 端点（`/api/v1/google/*`）**：`crm_google_status`、`crm_google_contacts_preview`、`crm_google_contacts_sync`、`crm_google_calendar_list`、`crm_google_calendar_upsert_event`、`crm_google_tasks_sync`。
- **数据库幂等约束迁移（`drizzle/0001_google_dual_track_links.sql`）与 OAuth 一次性授权脚本（`scripts/google-oauth-setup.mjs`）**：放宽 `external_links` / `sync_conflicts` 约束以承接 Google 链路映射，并提供本机一键 OAuth 授权探活脚本。

## [1.2.2] - 2026-11-28

补齐多 Agent Streamable HTTP MCP（`/crm-mcp`）协议兼容性与完整档案明文身份证读取，并依据用户确认的 v1.4 统一写入规范移除旧隐私墙约束、确立 Google 套件双线同步蓝图。

### Changed
- **Streamable HTTP MCP 完整协议兼容（`packages/server/src/routes/mcp.ts`）**：新增 `GET /crm-mcp -> 405`（附 `Allow: POST, DELETE`）、`DELETE /crm-mcp -> 204`、`ping -> {}` 与通用 `notifications/* -> 202`，确保 Antigravity（T3 Code）、MUSE 等标准 MCP 客户端稳定连接。
- **`crm_get_customer_360` 补齐受控明文 `id_no` 返回（`packages/server/src/routes/mcp.ts`）**：与 REST `GET /api/v1/customers/:id` 保持一致，经独立 Agent Bearer Key 鉴权后直接返回完整身份证号，彻底消除人工「复制完整信息卡」中转。
- **同步与写入规范对齐 v1.4 与 Google 套件双线方向（`docs/muse-sync-contract.md` / `README.md`）**：移除历史旧文档中的隐私隔离墙表述，正式固化联系人备注含身份证号（不含保单与 CRM 内部字段）、`客户` 原生分组、日历双模板与 Emoji 规范、提醒四列表路由与伴生提醒、以及 UNKNOWN 停写对账铁律。

## [1.2.1] - 2026-11-28

优化移动端客户详情抽屉顶部操作按钮排布，消除按钮孤立折行。

### Changed
- **详情抽屉移动端双排操作区（`CustomerDrawer.tsx`）**：`<768px` 移动端将「复制完整信息卡」独立置于第一排占满整行，「写入通讯录」「编辑」「删除」等距排入第二排，避免删除按钮孤立换行；同步精简按钮文案为「复制完整信息卡」（去掉括号说明）。

## [1.2.0] - 2026-11-28

确立「晴空海蓝」主题色与浅化按钮体系，修复外呼记录自然日显示偏差与时区边界，并优化桌面端列表常显快捷操作与斑马纹可读性。

### Changed
- **「晴空海蓝」主题色与全局浅化按钮体系（`index.css` / `lib/ui.ts` / 全站组件）**：引入 `light-dark(#3b6fd8, #5b8ef4)` 主色及 `--primary-soft-*` / `--btn-*` 分层 token，页面主按钮与激活控件统一使用主题色，行内 `邀约 ✓` 与次级操作按钮整体浅化降噪。
- **外呼时间自然日规范与悬停完整时间戳（`lib/format.ts` / `DeskTable.tsx`）**：重写 `relTime()` 按当地自然日零点切分显示 `今天 HH:mm`、`昨天 HH:mm`、`MM-DD HH:mm` 与跨年 `YYYY-MM-DD`，并用 `<time title>` 提供悬停完整 `YYYY-MM-DD HH:mm`。
- **时区边界修复（`CustomerDrawer.tsx` / `docker/docker-compose.yml`）**：客户详情「下次跟进」日期选择器改用本地日历与 `09:00` 本地时间往返转换，容器环境补充 `TZ=${TZ:-Asia/Shanghai}` 使服务端视图边界与本地时间一致。
- **快捷操作常显左对齐与桌面端斑马纹（`DeskTable.tsx` / `index.css`）**：取消行悬停才显露快捷操作，改为常显并左对齐且固定阶段下拉宽度对齐纵列；桌面端表格与通用 `.zebra-rows` 启用全局 CSS 斑马纹（手机端卡片保持不变）。

## [1.1.0] - 2026-11-28

对标 Twenty / Linear 现代效率工具体系，完成工作台视觉规范、克制动效体系、快捷视图与跟进时间轴升级。

### Changed
- **Design Tokens 与明暗双主题重做（`index.css` / `lib/ui.ts`）**：重构 `light-dark(...)` 双主题色板（浅灰画布 `#f8f9fa` / 深炭灰 `#111215` 搭配 `1px` 极细边框），去除多余重阴影，统一柔和浅底语义徽章（`badgeCls`）。
- **克制动效体系（`Motion.tsx` / `App.tsx` / `index.css`）**：移除高频弹簧弹跳（`spring`），统一使用 `120ms~180ms` + `cubic-bezier(0.2, 0, 0, 1)` 减速曲线，并新增 `Collapsible` 折叠过渡。
- **工作台顶部视图与折叠筛选栏（`FilterBar.tsx` / `DeskPage.tsx`）**：顶部新增「全部 / 今日待跟进 / 已逾期 / 重点跟进」快捷视图切换与实时计数角标，高级筛选条件默认折叠收纳。
- **高密度客户列表与悬停快捷操作（`DeskTable.tsx` / `DeskCardList.tsx`）**：新增「阶段 / 下次跟进」列（逾期与今日到期高亮提示），将速记与行内改阶段收敛为行悬停平滑浮现操作区。
- **Twenty 式客户详情抽屉与时间轴（`CustomerDrawer.tsx`）**：新增头部阶段/重点跟进切换与下次跟进日期选择器、支持 `Cmd/Ctrl + Enter` 的快捷写跟进框、扁平双列核心资料表，以及合并 `interactions` 与 `followups` 的倒序跟进时间轴。
- **后端工作台视图过滤（`shared/src/desk.ts` / `server/src/services/desk.ts` / `routes/api.ts`）**：`GET /api/v1/desk/customers` 新增 `view` 筛选参数并返回 `view_counts` 统计计数。

## [1.0.0] - 2026-11-27

首个完整生产版本，作为 [保险规划师自主工作系统 (`insurance-autonomous-work-system`)](https://github.com/gehbfarr5/insurance-autonomous-work-system) **领域 A（客户经营）** 的个人自建客户库与多端外呼中枢正式部署上线。

### Added
- **筛客外呼工作台（Desktop + Mobile）**：支持多维筛选（关键词、性别、年龄、总保费、居住地址、外呼防重呼状态、排序）、桌面紧凑表格与手机端卡片列表自适应切换。
- **外呼闭环与 MUSE 协同**：`tel:` 一键直拨 + `visibilitychange` 挂断返回速记弹窗；一键复制完整信息卡（含 18 位明文身份证与完整保单明细，供 MUSE 录入详细沟通）。
- **无确认弹窗 + 底部 Top-Layer Undo Toast**：统一使用原生 `popover="manual"` + 活动弹窗内动态 Portal，5 秒倒计时支持鼠标悬停与键盘聚焦暂停；所有快捷外呼、删除客户、删除沟通记录均通过底部居中「撤销」反悔。
- **软删除接口与审计**：新增 `DELETE /api/v1/customers/:id` 与 `DELETE /api/v1/interactions/:id`，保留审计日志并支持安全过滤。
- **科技个险单账号核验与回写优先队列**：顶部状态胶囊接入短信/图形验证码登录核验、L0 OTA 指纹门禁与回读核验闭环。
- **UI/无障碍精简（对标 `gemini-frontend-design` & `modern-web-guidance`）**：收拢桌面筛选栏下拉档位、统一 3 档字号（`13px`/`14px`/`16px`）、`dialog::backdrop` 防穿透滚动、`@media (pointer: coarse)` 44px 触控热区与全面屏 `viewport-fit=cover` 安全区适配。

## [0.1.0] - 2026-11-24

- 初始化 M1 基线：PostgreSQL 16 11 表 Schema、AES-256-GCM 身份证保险库、iCloud CardDAV/Reminders 3-Way Diff 双向同步、16 工具 `/crm-mcp` Streamable HTTP 接口、Docker 双容器生产架构。
