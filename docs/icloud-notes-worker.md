# iCloud 备忘录接入

## 首尔 CloudKit 通路

顾问在 Today 预览最终标题、正文、目标文件夹和操作，再确认写入。选择「Apple · 备忘录」会修改 Apple 原笔记。「CRM 工作备忘」保存在 CRM。更新和删除沿用原笔记编号与 Apple 的版本，并在写后重新读取原对象。

首尔宿主机复用已有 PyiCloud 提醒桥的 Python 进程、Apple 信任会话和并发锁。将本仓库的 `scripts/pyicloud-reminders-service.py` 与 `scripts/pyicloud_notes_adapter.py` 放在同一目录，使用已验收的 PyiCloud **2026.11.2**。组件依据项目的[固定版本接口文档](https://github.com/timlaing/pyicloud/blob/2026.11.2/docs/services/notes.md)。桥只需原有的私网监听地址。

| 配置位置 | 变量 | 用途 |
| --- | --- | --- |
| CRM 容器 | `PYICLOUD_NOTES_BRIDGE_URL` | 从容器可达的私网桥根地址，与提醒桥同一服务，省略末尾路径 |
| CRM 容器和宿主机桥 | `PYICLOUD_NOTES_BRIDGE_TOKEN` | 两端相同的 Notes 专用随机密钥，独立于提醒、MCP、工作机密钥 |
| 宿主机桥 | `PYICLOUD_NOTES_FOLDER_ID` | 已核实、可写的私有目标文件夹原编号 |
| 宿主机桥 | `PYICLOUD_NOTES_STATE_DIR` | 持久化绝对路径，由桥服务账户拥有，目录权限 0700 |
| 宿主机桥 | `PYICLOUD_NOTES_WRITE_ENABLED` | 默认 false；打开后可对选中原件执行已确认的增改删 |

顾问接口 `GET /api/v1/apple-notes` 列出通过首尔 CRM 创建并绑定、仍在上述文件夹的原笔记。每次刷新按原编号向 Apple 核实标题、正文、版本及修改时间。手机改动在 Apple 收到后随下次刷新可见，移出该文件夹或删除后退出列表。该列表不枚举个人笔记。Apple 无法核实时，返回 503。单笔查询 `GET /api/v1/apple-notes/:id` 保留原逻辑编号；以前由 Mac 创建的记录仍由原工作机按编号核对。云端写入支持纯文本。带格式、附件或锁定内容按 PyiCloud 原生能力处理，无法安全替换的情况须回到 Apple 检查。

首发验收在同一篇合成话术上执行新增、改正文与删除。每步均查顾问 API 和同一原编号。修改前旧版本应被拒绝，删除应使原编号返回 absent，列表移除该项。任一步回执不确定，只用原草稿的 reconcile 核对，避免重复新增。旁证应区分 CRM 的 Apple 云端读回和 iPhone 实机显示。

停写时关闭宿主机的 Notes 写入开关并重载桥，保留读取、CRM 回执及绑定目录。发布前备份桥程序、私有配置、绑定库（运行中使用 SQLite backup）并保留 CRM 镜像。回退时先停止派发和核对未决草稿，恢复成套桥脚本与镜像。云端绑定库与旧 Mac 工作机的状态库分别保管，恢复同一 Apple 账户、文件夹及绑定库后方可继续更新已有原件。

## 原 Mac 工作机通路

顾问在 Today 的「记一笔」里选择「Apple · 备忘录」，预览并确认当次原文。首尔通过 Mac 工作机操作已登录的 Notes.app，再按原编号读回。工作机需要 Mac 开机、用户已登录、iCloud 备忘录已启用，并允许工作机控制 Notes.app。iPhone 上的可见时间取决于 Apple 设备间的同步。

### 连接

首尔 CRM 设置独立随机令牌 `CRM_NOTES_WORKER_TOKEN`。在 Mac 的私有目录放置 `apple-notes-worker.py`、`apple_notes_adapter.py` 和 `apple_notes_jxa.js`。以当前 macOS 用户拥有、权限 0600 的 JSON 文件配置相同令牌、CRM 的 HTTPS 根地址、iCloud 账户及目标文件夹，例如：

```json
{"crm":"https://crm.example/crm/","token":"<独立随机令牌>","account":"iCloud","folder":null}
```

`folder: null` 使用该账户的默认文件夹。用登录用户的 LaunchAgent 运行 `python3 apple-notes-worker.py /path/to/worker.json`。工作机向首尔领取固定类型的任务，不接受外部入站请求。保留配置文件旁的私有 `state` 目录，用于把 CRM 的逻辑编号对应到 Mac 原笔记。状态库属于这台工作机，切换机器应先停止原工作机。

### 操作与读回

新建、更新、删除沿用 `POST /api/v1/intake/preview` 和 `POST /api/v1/intake/confirm`。每一项均指定 `destination: apple_note`。更新、删除需选回该通道创建的原编号，预览核对当前版本。已确认笔记可由顾问通过 `GET /api/v1/apple-notes/:id` 读取。登记内容是纯文本，端到端回执表示工作机在目标 iCloud 账户上通过原生备忘录读回。

操作中断或返回状态待核实时，先用原草稿编号和原笔记编号对账。删除使用原生 Notes 删除语义，以活跃文件夹中原对象消失为准。Apple 系统自行管理「最近删除」。

### 停用

在 Mac 停止专用 LaunchAgent，或在首尔移除 `CRM_NOTES_WORKER_TOKEN` 并重新载入 CRM 应用。保留 Mac 的工作机状态目录和 CRM 已有回执，以便恢复后继续按原编号核对。应用发布可退回上一版镜像与发布前环境配置。
