# 保顾 CRM 2.0.1 限定试用验证与回退

2026-12-12 · 基于 `3d783d7`，保留经典版 `f5a8916`。应用代码与生产环境的部署证据分开记录。没有新增数据库迁移、运行时依赖或外部写入策略。

## 使用边界

- 查号时切换档案、名单、筛选、工作区或转入后台，放弃旧请求。响应必须仍属于本次点击，并且姓名、号码、状态和联络偏好符合要求。进入下一位只定位，须再次明确点击拨号。最后一次读取后其他设备再次改号或停联仍有时间差。
- 快照校验包括全部入选客户的编号、版本与号码指纹。命中原回执时返回原名单。旧快照没有指纹仍需手工核号，不倒填。过期的旧页面预览请刷新后核对。
- 场次只对已取消或归档活动的新增成员设限，既有成员的取消通知可登记。通话答复按发生时间处理，较早补录留在原通话。主动更正保留审计。与答复关联的通话不能直接删除。缺少来源的旧答复按现有证据保守处理，不做全库重算。
- 重放同一请求要查原回执和同客户的记录。明确未写入时才解锁待核对草稿，重新选择活动和任务，保留拨号来源。回执不符、查不到原件、普通 409 或断网时保留原编号，不得反复换编号提交。助手未交给编辑器的文本和附件只在当前页面会话共享。
- 已拨过按已登记的电话判断。设备时钟快时，本次记录从「从未拨号」移除，生效前不计有效联络。已邀约按客户去重，答应、出席、成交独立核实。

## 方案取舍

**复用**　项目已安装 React 19、Fastify、Drizzle 与 PostgreSQL 16。沿用 [React 的异步结果清理原则](https://react.dev/reference/react/useEffect) 和 [React 事件处理](https://react.dev/learn/you-might-not-need-an-effect)，把预填放到点击入口。复用 [React](https://github.com/facebook/react) 的 MIT 许可实现和已有对话框、列表、图标与样式变量。视觉参照仅用 [Accordee](https://demo.accordee.app/)，保留保险业务动作。

**适配**　仅靠取消网络请求无法覆盖已完成的响应，故同时核对本次请求与活动页面。数据库沿用事务、原回执、审计和历史关联。在入库语句内按稳定顺序取得[共享行锁](https://www.postgresql.org/docs/16/explicit-locking.html)，把 [xmin](https://www.postgresql.org/docs/16/ddl-system-columns.html) 只作短期并发检查，不作持久版本。该保护针对已选客户行。新增符合条件者或其他表在最后瞬间的并发更新不具有全库串行化保证。

**避免**　另一条路线是引入 [TanStack Query 的请求取消](https://github.com/TanStack/query/blob/main/docs/framework/react/guides/query-cancellation.md) 并替换名单缓存，或新增答复快照表并回填旧资料。前者是维护中的 MIT 项目，但仍要核对拨号意图且需改写多入口缓存。后者需要缺失的历史来源和额外回退方案。当前沿用锁定版本，未新增消费者依赖、出站数据或历史回填。项目级回归比通用库示例更能检验这里的业务边界。

## 可复验路径

1. 使用 Node 22.23.4 或项目支持的更新环境、pnpm 11.1.1、冻结锁文件，在清洁环境执行 `pnpm build`。共享层和网页分别执行 `pnpm --filter @insurance-crm/shared test`、`pnpm --filter @insurance-crm/web test`。
2. 从空白隔离 PG16 在每个测试库执行 `packages/server/drizzle/0000_initial_schema.sql`，仅向测试进程提供独立的 `CRM_<组名>_TEST_DATABASE`。组名为 CONCURRENCY、WORKFLOW、INTAKE、SCREENING、CAMPAIGN、RECOVERY、REPORT、DELIVERY、IMPORT。执行 `pnpm --filter @insurance-crm/server exec vitest run --no-file-parallelism --reporter=verbose`。各库应有 0001–0011 共 11 个增量，两个 SQL 专用断言在内存组跳过，PG 组必须通过。禁止使用生产库。
3. 在含项目要求的 pyicloud 版本的隔离环境运行 `python -m unittest discover -s scripts/tests -p 'test_*.py'`。不要向测试进程提供同步或工作机凭据。
4. 浏览器测试从仓库根运行。另行提供 Playwright 的 NODE_PATH、测试浏览器路径 CHROMIUM 和已构建的 WEB_DIST。环境中不携带真实账户或数据库配置。外呼脚本先确认并替换唯一系统拨号出口，脚本断言不通过即停止。每个场景独立内存后端。升级测试另需 OLD_WEB_DIST 指向 2.0.0，WEB_DIST 需合入经典页。

```sh
node scripts/tests/crm201-browser.cjs 01 background 07 09 boundary lists mobile offline lost 100
node scripts/tests/crm201-assistant.cjs
node scripts/tests/crm201-layout.cjs
node scripts/tests/crm201-upgrade.cjs
```

布局测试可指定 EVIDENCE_DIR。使用已安装的 WebKit 可另设 ENGINE=webkit，移除 CHROMIUM。390 宽普通 Tab 跳过两个按钮的断言保留，原生 HTML 对照同样跳过，Option+Tab 可访问。真机另验。团队的浏览器模拟不替代系统通话交接、听写、辅助技术及第三方回读。

## 上线与回退

仅在获准的部署窗口执行切换。先核对生产版本、可恢复备份、双版镜像和旧镜像，隔离演练通过后再安排窗口。构建方式见 README。部署新应用后只读核对健康与就绪、迁移、前端静态资源、原名单和同步队列。遇到误拨、重复写入、跨客户关联、数据丢失或无法恢复，立即停止相关入口，保留回执与审计并回切已核验的 2.0.0 应用。不要回退数据库结构或将未知投递自动重发。回切期间保持只读，暂停连续直拨及活动写入。2.0.0 仍有旧查号风险，也不会记录新式答复来源。若回切窗口已有写入，重新升级前按审计逐笔核对，确认来源和回执。

经典界面可与新版服务端搭配。单独启动 1.8.2 旧服务能读取原客户与任务，但不能汇总新式一通多场的关联次数。统计复核请使用 2.0 系列服务端，不把经典界面切换当成数据库恢复。

## 操作动线复核

2026-12-13（上海时间）在独立分支 `fix/crm-navigation-flow` 复核。基线是已上线的 `cbb1f31`。本次只改前端，未发布新版本。回退可在此分支撤销本次前端提交，生产仍保留原版本。

| 起点与操作 | 应看到的结果 |
| --- | --- |
| 助手点「筛客户」或「继续上次名单」 | 前者打开实时筛选，后者恢复最近工作。顶栏「返回助手」使用与设置一致的无边框文字。侧栏直接切换栏目只显示当前位置 |
| 客户列表进入档案，再查空档、活动或设置 | 顶栏指向真实来源。返回恢复档案页签、原名单条件及定位。桌面路径中的所属栏目始终指向列表 |
| 搜索直达、任务或待核对查档 | 读取失败可原地重试，未取得档案时不展示旧名单。单独查客不显示前后客或虚假的「下一位」 |
| 外呼或登记 | 来自原名单的待补录草稿在独立档案打开后，选择「保存并下一位」或「稍后补录并下一位」均回原批次。收起不推进 |
| 客户沟通与平台会 | 点关联待办切到跟进并聚焦对应条目。冻结场次按成员状态提供补充说明、登记或更正通知。草稿按客户和原通话分开，未知回执后的限流不更换编号 |
| 助手、今日、日历、待办和工作备忘 | Tab 不自动填入示例。日期可进入单日，跨页编辑预览指向原记录。日期、菜单和弹窗逐层退出。已有 CRM 历史条目间的单步前进、后退优先处理非路由浮层 |
| 待核对与设置 | 查看客户后回原类别和展开行，重新读取，不恢复提交确认。找不到设置时可一键清空。手机侧栏搜索退出后回到可见入口 |

**复用**　沿用交接包 03、08 的 44 px 顶栏、第二行业务操作和既有设置返回样式。复用本仓库 React 19、Lucide、原生 dialog、工作区历史与分组控件。采用 [W3C 路径导航语义](https://www.w3.org/WAI/ARIA/apg/patterns/breadcrumb/) 把当前层级与实际来源分开。视觉仅参照既有 Accordee 资料。

**适配**　沿用 [React 状态归属](https://react.dev/learn/preserving-and-resetting-state) 的做法，按会话和客户保留草稿，按历史条目保存待核对状态。history.state 仅存本应用的条目编号，不写客户资料。返回动作沿用原生键盘语义，视觉上不加实体按钮的底色、描边或阴影。

**避免**　单改客户页的样式会保留错误的返回目标。也评估了 [Adobe React Spectrum](https://github.com/adobe/react-spectrum) 的 [Breadcrumbs](https://react-aria.adobe.com/Breadcrumbs) 示例。层级选中语义适用，但现有路由没有可公开跳转的客户 URL，组件替换不能解决名单、业务来源和回执恢复，故不引入新的依赖或数据传输。

### 本地复验

基于上文清洁环境及已编译的内存服务端。候选主入口 `index-9aHVZC6r.js`，SHA-256 为 `57897b5555015b09c861c3f45241157d937d432bbf33860001f2bb9b94ba7bc8`。本轮升级脚本的 OLD_WEB_DIST 是 2.0.1 的基线构建。

```sh
node scripts/tests/crm-navigation.cjs 320 390 1126 1440
ENGINE=webkit node scripts/tests/crm-navigation.cjs 390 1126
node scripts/tests/today-navigation.cjs
```

- PASS　前端 115 项测试，类型检查、Vite 构建与经典页合包。Chromium 141 主流程 4 组，布局 9 组，外呼模拟 10 组，含百人续作。工作日历、任务和备忘预览在 4 组视口核对原对象。WebKit 27.2 主流程通过 2 组。3 组视口通过缓存升级、离线重载、恢复联网和经典版返回。
- PASS　独立复核发现的旧版本提交、错误残留、丢回执后限流及补录续作问题已在候选包复验，390 和 1126 各 6 例。跟进与通话补充均验证三次使用同一编号，分别读回一条。
- FAIL　WebKit 390 普通 Tab 到筛选、到摘要两条断言仍失败。原生 HTML 同样跳过，Option+Tab 两处均可到达。保留原断言，未拦截系统 Tab 顺序。真实设备、辅助技术、电话交接及第三方回读尚待验证。
- 业务验证只用合成数据，未实际拨号、发送消息、同步或写生产。落在应用外的浏览器历史、刷新后的本地临时草稿和跨设备恢复均不在本轮通过范围。
