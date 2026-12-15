# #20 系统决策事件优先唤醒 — WIP 状态

- 日期：2026-12-15
- 分支：`feat/system-wake-events`，基线 `50cea9b`
- 暂停原因：产品 09:02 切换 0.3.1.1 单发优先。此处为可恢复检查点，不是候选。

## 已写入（仅 `service/main.ts` 源文件）

- `Message.systemWake`、`PendingRef.eventId/event`、`WakeState.events` 幂等登记。
- `enqueueSystemWake` 立即走 force 池；普通扫描跳过 `systemWake`，避免二次唤醒或回退 agent 池。
- force 满：pending 保留，按事件 id 去重发房间 notice（事件、目标、原因、retryAt、Wake now）。
- 成功写 `delivered`，accepted-but-idle 写 `held`，硬错误重试耗尽写 `failed`；重启状态可恢复。
- 成功审计：`[系统优先唤醒] @handle（事件 id；force n/10）`。
- approval decide 唤醒 requester，事件 id `approval:<approvalId>`。
- ticket 增加 `version`；assign / blocked / done 唤醒目标，事件 id `ticket:<ticketId>:v<version>:<kind>`；操作者=目标跳过。
- `pendingView` 暴露 `system/event/eventId` 供面板 chip 使用。

## 未完成

- `plugin/index.js` 尚未添加 ticket 事件的 `systemWake` 标记（agent 通过票务工具指派时仍走旧提及路径）。
- 面板尚未渲染系统事件 chip；`panel/main.ts` / `panel/main.js` 未改、未重建。
- `service/main.ts` 未做类型检查/构建，`service/main.js` 仍是 50cea9b 产物。
- 四套测试、#20 新测试（force 满/幂等/重启/硬错误/hold/不触发矩阵）、截图与证据均未执行。
- `updateTicket` 同一请求同时改派与 blocked/done 的双事件路径需在构建前复查。
