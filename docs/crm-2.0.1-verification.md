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
