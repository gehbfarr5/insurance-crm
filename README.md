# Insurance Advisor CRM (`insurance-crm`)

> **所属体系**：[保险规划师自主工作系统 (`insurance-autonomous-work-system`)](https://github.com/gehbfarr5/insurance-autonomous-work-system) —— **领域 A（客户经营）** 个人自建客户库与多端外呼中枢。  
> **线上运行版本**　`2.5.5`（领域 B → A 展业闭环收尾：首位客户双日历预览入口 + 状态联动 + 自动扫描观测与图文重叠窗口，已合入 `main`） · **经典回退入口**　内置 `1.8.2` · [改动记录](./CHANGELOG.md) · [联测记录](docs/assistant-verification.md) · [工作机说明](docs/intake-model-worker.md)

兼容**多端（Mac / Windows / iPhone）**、**多 AI Agent（Streamable HTTP MCP）**、**iPhone 原生通讯录 & 提醒事项双向同步（复用 MUSE 路由规范）**，以及**太保科技个险单账号核验与回写优先流水线**的自建保险客户管理中枢。

> **公开仓库安全边界**：本仓库**绝不包含**任何真实客户姓名、手机号、身份证号、保单明细、Apple ID、Tailscale 真实域名、私钥或本地生产数据库快照。所有内置演示数据与测试用例均采用 100% 虚构样本。

---

## 2.5.3 · 微信群固定通知来源人白名单前置过滤（2026-12-25）

- **单点来源管理（迁移 `0015_wechat_allowed_senders`）**：只读接入 `wx_members`（禁止 `ui_*` / 外发），在「设置 → 微信群发现」支持按已启用群聊勾选固定内勤/管理员作为通知来源人白名单。
- **前置过滤降噪**：配置发送人白名单后，扫描先按 `sender_username` 过滤出白名单消息（同时扩大拉取窗口至 200 条避免高噪声闲聊挤掉通知），再执行活动抽取与配图检测。

## 2.5.2 · 微信活动发现入口重构与精简审阅卡（2026-12-25）

- **入口归位与降噪**：「待核对 → 群活动」承接日常审阅（「今日」仅在有待审项时显示 1 行提示横幅）；「设置 → 微信群发现」集中管理监听群白名单、扫描范围与模型选择；「平台会」恢复专注已立项场次，仅保留轻提示入口 `待审群活动 (N)` 与详情页连接卡。
- **4 行速览卡与轻量建场弹窗**：每张卡片仅展示关键警示、核心四要素、摘要/匹配人数及可折叠群原文；点击「建场」弹出 `<dialog>` 确认框，客户活动默认不写日历，且不再在列表内平铺数十位客户复选框。

## 2.5.1 · 微信活动四级分流、跨群去重与「客户优先」日历规则（2026-12-25）

- **四级分流与六项硬指标审查**：自动按 `A_advance` / `B_poster_check` / `C_internal_training` / `D_ignore` 分流，拆出签到时间、费用/购票、名额、携带材料与取消/改期变更检测（关联原 CRM 场次）。
- **跨群合并去重与场次连接键（`0014_wechat_workflow_v251`）**：同活动多群发布合并为一张预览卡并保留全部来源群；平台会详情新增「报名回执状态 / 海报链接 / 首位邀约或确认客户日历提示」。
- **客户活动默认不加日历**：严格遵守“客户不去本人不去、占位永不写日历”，预览建场时客户活动默认仅进 CRM，内部培训默认可写日历。

## 2.5.0 · 领域 B → A：微信群活动发现与平台会串联（2026-12-25）

- **只读白名单直连 `weixin-runtime`**：服务端通过 `WEIXIN_MCP_URL` / `WEIXIN_MCP_TOKEN` 直连首尔本地只读 WeChat MCP（严格限制 `wx_doctor` / `wx_init` / `wx_sessions` / `wx_history`，禁止任何 `ui_*` 或外发动作），默认零监听群，需顾问在「设置 → 微信群发现」手动勾选业务群（仅 `@chatroom`）。
- **活动抽取、配图提示与客观初筛**：将微信文本隔离为不可信外部数据，过滤杂讯、区分本人报名/代客报名/双轨报名、对 ±5 分钟内同发送者配图自动标记 `⚠️ 含关键配图`，并按保费、资产、等级与关键词匹配客观候选客户（不虚构关系评分）；全部结果先落 `pending_review` 预览卡，经顾问确认后才幂等建场、加入 `screened_in` 并可选按 `v1.6.1` 规范创建 Google 工作日历空场日程（`👥 活动名称`）。

## 2.4.0 · 华为通话录音复盘与私有中文 ASR（2026-12-22）

- **华为 Pura X / 纯血鸿蒙直连上传**：侧栏「录音复盘」支持直接上传华为通话录音（`.m4a/.amr/.mp3/.wav`）或粘贴华为录音机自带转写文本；自动解析华为录音文件名中的姓名、手机号与通话时间并匹配 CRM 客户。
- **首尔私有 SenseVoiceSmall 转写 + 保顾 Agent 提取**：由首尔独立进程 `scripts/call-asr-service.py` 在本地完成高精度中文转写（音频转写后立即销毁，不外传云端），再由现有 Codex/DeepSeek 拟稿工作机生成「客观沟通摘要 + 保单/保障线索 + 客户异议/事实 + 活动场次答复 + 下步待办」，经顾问对照逐字稿确认后一键落库 CRM 并可选同步 Google 通讯录与待办。
- **当前范围与已知边界（2026-12-22 收尾记录）**：本能力当前定位为**手动上传/文本粘贴应急底座**。经真机实测，华为 Pura X（纯血鸿蒙）存在后台沙箱封锁、小艺通话摘要默认分享为私有加密 `.hdoc` 容器以及自动存入备忘录后在 `cloud.huawei.com` 网页版提示“暂不支持网页端查看”三重硬边界，且本地普通话模型不专门适配贵阳话；全自动零人工中转采集已按大项目 `D-033` 暂缓，待未来设备或独立录音硬件条件成熟后再重启。

## 2.3.0 · Google Workspace 生产上线（2026-12-22）

- **服务端官方 API 生产写入模式**：支持通过 `GOOGLE_WRITE_MODE=production`（需 `AUTH_MODE=bearer`）在服务端开启 Google People / Calendar / Tasks 生产写入，与既有 iCloud 通道双线并行；完整保留 v1.4 精简备注模板、原生「客户」分组、`工作 💼` / `生日 🎉` 日历、四清单 Tasks 路由、ETag 防覆盖、写后强制读回及 `UNKNOWN` 停写护栏。
- **跨端网页 Google Workspace 面板**：在「设置 → 同步集成 → Google Workspace」直接执行待办双向同步、查看近 14 天 Google 工作日历、预览并逐客户写入 Google 通讯录（无需手机端本地依赖 GMS）。

## 2.2.0 · 保顾 Agent 与线上工作流稳态基线（2026-12-15 — 2026-12-21）

- **统一「保顾 Agent」路由与多模型工作机**：首页、快捷聊天、跟进共用指定拟稿服务，支持查客、筛客、日程、待办追问与写入预览；首尔独立运行 Codex CLI 与 DeepSeek API 工作机（Antigravity CLI 单元按区域可用性受控停用），失败保留原文不自动跨服务切换，写入仍由顾问最终确认。[联测记录](docs/assistant-verification.md) · [工作机说明](docs/intake-model-worker.md)
- **顾问外呼、排期与移动端工作流巩固**：客户删除后自动推进下一位、外呼登记改为非阻塞并支持队列续作；汇总身份核对、预约承诺、跨午夜日程、未关联 iCloud 提醒与来源告警优化。
- **iCloud 同步稳态与对账修复**：解决同步状态超时、全天提醒日期漂移与 UI 计数偏差；从实时记录重算提醒列表计数，保留部分同步结果并确保快捷提醒回执幂等重试。

## 2.1 开发版 · 家庭卡识别

在「客户 → 新建客户 → 家庭卡识别」拍照、选图或粘贴一张家庭卡。顾问授权后，百度手写 OCR 和所选模型只整理主客户草稿。对照原图修改，查重并确认后仅在 CRM 建档。识别默认关闭，手工录入可独立使用。[操作、配置和验收范围](docs/family-card.md)

## 2.1 开发版 · 内置助手与外部 Agent

首页与快捷聊天发送文字后，保顾 Agent 会识别查客、筛选、日程、待办、备忘和跟进。新设备和原先选择手动整理的设备使用服务端默认服务。可在「设置 → 自然语言整理」查看服务、切换和测试连接。服务失败会保留原文，写入须由顾问最终确认。

从助手「查客户」查看最近一次外呼、最近有效联系和已有承诺。可在「整理跟进」核对原通话、逐场答复和原待办。提到多位客户时重新选人。关闭窗口不自动保存，未提交文字仅留在当前工作区。

「设置 → 外部助手」分别管理各端查询和建议权限。客户查找与摘要共用业务规则，外部只返回限定字段。顾问在「待核对 → 外部建议」确认，回到原连接查处理结果。新入口 `/crm-agent-mcp` 与旧 `/crm-mcp` 隔离，旧连接继续按原有配置运行。

- [十种客户端、OAuth 与 Dify 接入](docs/agent-connect.md) · [客户端实测记录](docs/agent-connect.results.json)
- [本地验证、数据库变动与回退](docs/assistant-verification.md)

## CRM 2.0 工作区

冷启动打开助手，待补录通话可在当前会话恢复。⌘K 或 Ctrl K 查找客户、名单、平台会和待办。今日查看日程与回电，客户页可继续原名单。平台会按场次记录答复，签到与更正独立处理。待核对页集中查看待审导入、冲突与未核实回执。

试用期间可从「设置 → 连接与同步 → 工作区版本」进入经典版，点击「返回 2.0」切回。两版共享已保存的记录，各自保留当前会话的草稿。请在 2.0 处理连续外呼、号码复核和多场答复。经典版停用直拨，不展示全部新字段。重复日程的单次改期仍需在原日历操作。

构建双版本镜像时，在干净的 2.0 源码目录中使用以下命令。日常开发无需旧版归档。

```bash
git archive --format=tar f5a8916bafc0e8fa469d9866c17a98905cd7d0a4 > packages/web/classic-source.tar
docker build --build-arg CRM_CLASSIC_REQUIRED=true -f docker/Dockerfile -t insurance-crm:pilot .
```

## 今日与客户

Today 的「近期工作」按北京时间显示近七日汇报，可点选四周内任一天查看业务记录。客户页可把一次筛客的确切名单保存为快照。顾问既可当场写入 iCloud，也可确认后交给首尔。每笔操作从 Today 的写入日志查看目标、实际读回和处理经过。[后台规则、核对和回退](docs/icloud-delivery.md)

「Today」可用自然语言查日程和筛客，下方显示工作日程、待跟进、工作备忘和近期工作。待跟进合并已关联的 CRM 跟进与 iCloud 工作提醒。日程、待办和备忘显示各自的来源，读取失败在对应卡片提示。Google 备用状态与退出登录位于「设置 → 连接与同步」。浏览器加密保存最近成功读取的安排和工作记录，重开先显示缓存，再按来源刷新。离线可浏览已加载的范围。显式退出清除设备缓存。网页配色和减少动态跟随系统。「客户」承接筛客、系统电话返回登记、沟通历史和活动成员。顾问可用键盘录入，从最终原文和指定的目的地逐项确认。连接能力及执行结果以页面读回为准。[网页方案与验收](docs/crm-web-v1-design.md) · [写入规范](docs/muse-sync-contract.md)

文本拟稿支持 Antigravity CLI、Codex CLI、DeepSeek API 和自定义 HTTPS Chat Completions API。家庭卡保留独立的授权和服务范围，本次未开放给 Codex。配置和切换见[拟稿工作机](docs/intake-model-worker.md)，外部客户端另见[接入说明](docs/agent-connect.md)。

顾问随后报告已从 Agent 完成 CRM 的写入和查询。网页使用独立的拟稿入口，MUSE 可继续沿原工作方式调用 CRM。

独立 Apple 备忘录默认由首尔通道处理，也支持单独配置的 Mac 工作机，支持确认后新建、修改和删除同一笔记，以及按原编号读取。工作机身份与拟稿模型分开配置。[备忘录工作机与回退](docs/icloud-notes-worker.md)

## 2026 年 12 月 1 日历史基线

2026 年 12 月 1 日复核，生产运行 `24e5740`。顾问网页、平台会出席和整场复盘可用。首邀仍需在时间轴和活动名单分别登记，逐客户会后判断与既有待办也需跨入口交接。正式服务端有 23 个 MCP 工具，原 MUSE 会话尚未取得 CRM 调用回执。[流程实测、同步现状与验收顺序](docs/customer-workflow-status-2026-12-01.md)

## 已发布功能概览（截至 v1.3.0）

1. **一库居中 + 11 张 PostgreSQL 16 表**
   - 完整承接历史客户去重汇总字段与保单资产快照；身份证采用应用层 `AES-256-GCM` 加密 + `HMAC-SHA256` 摘要查重，鉴权后面向顾问与 MCP 工具提供受控明文读取。
   - 严格区分**人工体感观察（`rapport_tag`）**、**科技个险指标快照**与**仅追加沟通时间轴（`interactions`）**；客户与沟通记录均支持软删除/可审计删除。
2. **筛客外呼工作台 + 无确认 5 秒 Undo 交互**
   - 主界面聚焦 **「筛客外呼」** 与 **「同步与回写」** 两个高频视图，支持性别、年龄、保费、地址、外呼防重呼多维筛选与排序。
   - 桌面端采用紧凑数据表与右侧详情抽屉；移动端（`< 768px`）切换为大触控卡片列表与底部抽屉（`bottom-sheet`）。
   - 支持 `tel:` 一键直拨与挂断返回速记提示、一键复制完整 MUSE 信息卡；所有快捷外呼标记及客户/沟通记录删除均采用**底部居中 Top-Layer 5 秒「撤销」Toast**，不弹窗二次打断。
3. **复用统一写入规范与外部套件双线同步**（详见 [docs/muse-sync-contract.md](./docs/muse-sync-contract.md)）
   - **四件套统一规范（v1.4）**：联系人备注按「基础信息（含身份证号）+ 空行 + `[YYYY-MM-DD]` 时间记录」排版、不写入保单/保费及 CRM 内部字段、原生归入 `客户` 组；日历沿用固定 Emoji 与平台会/一对一双模板；提醒沿用 `收集箱 Inbox` / `工作待办 Work` / `个人生活 Personal` / `日常采购 Shopping` 四列表路由与伴生提醒规则；长笔记原生沉淀在 CRM。
   - **防覆盖与对账铁律**：基于 `BASE` 快照与 `expected_etag` 做三方比对，并发修改写入冲突队列人工仲裁；写后三项核对，遇 `UNKNOWN` 全局停写先对账再处理。
   - **双线演进**：过渡期保留既有 iCloud 同步通道不中断，后续并行引入 **Google 套件官方 API（Contacts / Calendar / Tasks）** 实现跨端稳态同步。
4. **科技个险单账号核验与回写优先队列（Writeback-First）**
   - 顶部状态胶囊支持实时查看科技个险连接状态并在需要时完成图形/短信验证码登录核验。
   - 修改资料或登记拜访后生成 `field_diff` 预览；人工批准后由串行执行器认领，内置 **L0 OTA Bundle Hash 熔断门禁**与**写后强制回读核验**。
5. **多 Agent Streamable HTTP MCP（`/crm-mcp`）**
   - 按每个 Agent 独立 Bearer Access Key 识别身份并记录 `audit_logs`，暴露 22 个高阶业务与双线同步工具（16 项核心 CRM/iCloud/KJGX 工具 + 6 项 Google Workspace v1.4 工具），写入强制校验 `expected_version` / `expected_etag` 与 UNKNOWN 停写护栏。

---

## 目录结构

```text
insurance-crm/
├── packages/
│   ├── shared/          # Zod Schema、MUSE 同步/路由引擎、3-Way Diff、去重与校验工具
│   ├── server/          # Fastify 5 API、16 工具 MCP、Drizzle PG16 Schema、iCloud/KJGX 服务
│   └── web/             # React 19 + Vite + Tailwind CSS PWA（桌面 + iPhone 自适应）
├── docker/              # 首尔云主机双容器部署（crm-postgres + crm-app）
├── scripts/             # 历史客户 Excel 迁移脚本 & PostgreSQL 加密备份脚本
├── docs/                # 架构与 Schema 规范、MUSE 同步复用契约
└── CHANGELOG.md         # SemVer 版本变更记录
```

---

## 本地零依赖快速启动（内存演示模式）

无需安装本地 PostgreSQL 即可使用虚构演示数据完整体验全栈交互：

```bash
pnpm install
pnpm test    # 39 项单元测试（13 shared + 26 server）
pnpm build

# 终端 1：启动后端 API + 16 工具 MCP（内存演示库，免登录鉴权）
pnpm dev:server

# 终端 2：启动 React 前端（自动代理 /api 与 /crm-mcp）
pnpm dev:web
```

浏览器打开 `http://localhost:5173` 即可体验；也可直接请求 `http://localhost:3100/crm-mcp` 调用 MCP `tools/list`。

---

## 版本管理与发布流程

1. 遵循 SemVer（`MAJOR.MINOR.PATCH`），同步更新根目录 `package.json` 的 `version` 与 `CHANGELOG.md`。
2. 提交并打 Annotated Tag 推送到 GitHub：
   ```bash
   git tag -a vX.Y.Z -m "release: vX.Y.Z"
   git push origin main --tags
   ```
3. 生产部署（首尔 Docker 双容器）：
   ```bash
   docker compose -f docker/docker-compose.yml -f docker/docker-compose.prod.yml --env-file .env up -d --build --no-deps crm-app
   ```
