# iCloud 写入日志与后台任务

顾问可以在「记一笔」预览时选择当场执行或交给后台。两种方式沿用同一份已确认的内容、原对象和顾问身份。直接修改客户资料时，已关联的 iCloud 联系人还可以按长期规则同步实际变化的字段。普通 CRM 工作备忘、未关联客户和历史资料不会因启用规则而批量写入。

## 运行设置

| 设置 | 用途 |
|---|---|
| `ICLOUD_CONTACTS_BACKGROUND_ENABLED` | 开启后，CRM 保存已关联客户的姓名、电话、生日、地址或单位变更时，同时在数据库事务内登记后台任务。已有联系人写入开关也须启用，且首尔 CardDAV 通路可用。 |
| `ICLOUD_CAMPAIGN_BACKGROUND_ENABLED` | 已核对原场次绑定的活动，保存新日期或明确整场取消时登记后台任务。活动复盘和成员判断留在 CRM，未关联的活动不会自动新建日历事件。 |
| `ICLOUD_CALENDAR_CREATE_ENABLED` | 允许顾问确认创建新的工作日历事件；既有工作日历写入开关同时生效。 |
| `ICLOUD_DELIVERY_INTERVAL_SEC` | PostgreSQL 部署默认每 15 秒查找待执行的项目；0 表示停止新的写入队列的定时派发。 |
| `ICLOUD_DELIVERY_START_AT` | 上线时固定 UTC 时间戳，提醒轮询只派发此后发生的新变更，重启沿用首次启用时刻。 |
| `REMINDERS_AUTO_SYNC_INTERVAL_SEC` | 既有 CRM 跟进与 Apple 提醒的后台同步间隔，沿用生产现有设置。 |

四类顾问规则可分别暂停或恢复。查询接口为 `GET /api/v1/apple-delivery-rules`，更改接口为 `PATCH /api/v1/apple-delivery-rules/:category`，参数 `enabled`。类别为 `contacts`、`calendar`、`notes`、`reminders`。暂停保留已登记的任务，中途已派发的操作按原编号核对。恢复时只处理已有未完成任务和之后登记的变更。顾问按次直接确认的操作仍受各连接器自身的写入开关约束。

## 查询与核对

在 Today 的写入日志查看原顾问、录入方式、连接器、确认内容、实际读回和逐次处理时间。顾问接口 `GET /api/v1/apple-deliveries` 支持 `id`、`group_id`、`status`、`cursor` 和 `limit`。组编号将同一草稿的多个目标放在一起，筛选和翻页在服务端执行。

后台联系人只更新本次发生变化的字段。发送前再次读取原件，逐字段对比原值、目标和 Apple 当前值，再用实时版本号提交。回执丢失时可在同一记录上只读核对。Apple 已有目标值即可结束；双方修改了同一字段时需由顾问核实，第三种值不会被覆盖。通过 `POST /api/v1/apple-deliveries/:id/reconcile` 读取后台联系人原件；明确未写入的阻塞项可通过 `POST /api/v1/apple-deliveries/:id/retry` 重新排队。顾问确认写入的草稿继续使用原草稿编号的核对接口。

## 回退

暂停相关类别，待已派发任务按原编号读回，记录待处理和待核对编号。重新部署时保留生产数据库备份、旧镜像及原配置。回退应用与配置时保留新增的队列、日志和筛客快照表；它们的迁移是增量的。已在 iCloud 落地的变更有独立的业务历史，应用回退不会撤销这些原件。恢复新版前核对未决操作，再开启对应类别。
