# iCloud 备忘录工作机

顾问在 Today 的「记一笔」里选择「Apple · 备忘录」，预览并确认当次原文。首尔通过 Mac 工作机操作已登录的 Notes.app，再按原编号读回。工作机需要 Mac 开机、用户已登录、iCloud 备忘录已启用，并允许工作机控制 Notes.app。iPhone 上的可见时间取决于 Apple 设备间的同步。

## 连接

首尔 CRM 设置独立随机令牌 `CRM_NOTES_WORKER_TOKEN`。在 Mac 的私有目录放置 `apple-notes-worker.py`、`apple_notes_adapter.py` 和 `apple_notes_jxa.js`。以当前 macOS 用户拥有、权限 0600 的 JSON 文件配置相同令牌、CRM 的 HTTPS 根地址、iCloud 账户及目标文件夹，例如：

```json
{"crm":"https://crm.example/crm/","token":"<独立随机令牌>","account":"iCloud","folder":null}
```

`folder: null` 使用该账户的默认文件夹。用登录用户的 LaunchAgent 运行 `python3 apple-notes-worker.py /path/to/worker.json`。工作机向首尔领取固定类型的任务，不接受外部入站请求。保留配置文件旁的私有 `state` 目录，用于把 CRM 的逻辑编号对应到 Mac 原笔记。状态库属于这台工作机，切换机器应先停止原工作机。

## 操作与读回

新建、更新、删除沿用 `POST /api/v1/intake/preview` 和 `POST /api/v1/intake/confirm`。每一项均指定 `destination: apple_note`。更新、删除需选回该通道创建的原编号，预览核对当前版本。已确认笔记可由顾问通过 `GET /api/v1/apple-notes/:id` 读取。登记内容是纯文本，端到端回执表示工作机在目标 iCloud 账户上通过原生备忘录读回。

操作中断或返回状态待核实时，先用原草稿编号和原笔记编号对账。删除使用原生 Notes 删除语义，以活跃文件夹中原对象消失为准。Apple 系统自行管理「最近删除」。

## 停用

在 Mac 停止专用 LaunchAgent，或在首尔移除 `CRM_NOTES_WORKER_TOKEN` 并重新载入 CRM 应用。保留 Mac 的工作机状态目录和 CRM 已有回执，以便恢复后继续按原编号核对。应用发布可退回上一版镜像与发布前环境配置。
