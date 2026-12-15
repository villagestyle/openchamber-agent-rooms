# #20 系统决策事件优先唤醒 — 完成态（候选）

- 日期：2026-12-15
- 分支：`feat/system-wake-events`
- 基线：`6d712ec`（v0.3.3，跟 #24 新 base）；版本保持 `0.3.3`；`hub/` 零改动
- 状态：实现、构建、测试、截图与证据已完成，可进入候选评审

## 已完成范围

- **触发矩阵**（仅三类，操作者≠目标）：
  - approval decide 唤醒 requester，事件 id `approval:<approvalId>`。
  - ticket 指派/改派唤醒新负责人，事件 id `ticket:<ticketId>:v<version>:assigned`。
  - ticket 状态 `blocked` 唤醒负责人、`done` 唤醒创建者，事件 id `ticket:<ticketId>:v<version>:blocked|done`。
  - 普通评论、备注、优先级/标题等编辑不触发；用户创建或目标为 user 不唤醒。
- **支付与投递**：系统事件直接走 force 池，不占 agent/human；与手动 Wake now 共享 10/h force 上限，硬顶不绕过；force 有额时 2 秒内投递（投递批次按 system event/force > human > agent 排序）。
- **force 满**：事件保持 pending，房间发 `[系统优先唤醒排队]` notice（事件 label/id、目标、force 用量与原因、retryAt、Wake now），按事件 id+reason 去重；不回退 agent 池、不静默。
- **可靠性**：
  - `WakeState.events` 持久化幂等登记；重复事件或已送达事件重启不重放、不重复审计。
  - 成功写 `delivered` 并清 pending；成功审计一行 `[系统优先唤醒] @handle（事件 id；force n/10）`。
  - 硬错误退款 force 并最多重试 5 次（共 6 次尝试），耗尽后写 `failed`、保留 pending 并留 `[系统优先唤醒排队]` 失败 notice（含事件 id 与「已重试 5 次」）；手动 Wake now 可恢复。
  - accepted-but-idle 按 #22 rev2 走 hold + 退款 + `[唤醒未确认]` notice，不自动重发；重启保持 held，仅 Wake now 重发。
  - 旧 wake-state 无 `events` 正常初始化；pending/held 事件不会被 `pruneWakeEvents` 裁掉。
- **可见性**：
  - notice 计未读（`marks.set` 为「1 unread in #agent-rooms」）。
  - 面板 chip：头部 `.wake-chip` 显示「系统事件 N · N queued · 时间 · force x/10」，banner 含「系统决策事件 N 条，force 池」，队列行含 `系统 · <事件 label>` chip。
  - 插件 ticket create/update 写 `systemWake` + `wake:"now"` 标记与递增 `version`，由 service scan 识别并走 force；自操作/普通编辑不写标记。
  - Hub 不改：notice 作为普通房间系统消息同步，Hub 只读副本正常显示。
- **构建产物**：已重建并更新 `service/main.js`、`panel/main.js`；`hub/main.js`、`panel/main.css` 保持零改动。

## 改动文件

- `service/main.ts` / `service/main.js`：系统事件核心实现、HTTP 路由响应、pending/notice/审计/重试/hold 联动、ticket version。
- `plugin/index.js`：ticket systemWake 标记、版本递增、旧 store version 回退。
- `panel/main.ts` / `panel/main.js`：WakePending 系统字段与系统事件 chip/banner 文案。
- `scripts/test-wake.mjs`：新增 7 条 #20 端到端测试（approval、ticket 矩阵、done creator、plugin marker 扫描与幂等、force 满 pending/notice/重启、accepted-but-idle held/重启/Wake now、硬错误退款重试 5 次/恢复）。
- `scripts/test-plugin.mjs`：新增插件 marker、version、自操作/普通编辑不触发、done→creator 断言。
- `scripts/test-approvals.mjs`：补充 approval 系统事件 marker、系统审计行与 force 计数断言。
- `scripts/system-wake-shots.mjs`：本地临时数据截图脚本（真实 panel/service/Hub 构建 + mock host + 隔离 Chrome）。
- `README.md`：更新 ticket 与 Wakes 说明。

## 验证结果

| 检查 | 结果 |
| --- | --- |
| `node scripts/check-guest.ts .` | 通过（Package is ready to add in Settings → Extensions） |
| `node scripts/test-service.mjs` | **37 checks, 0 failed** |
| `node scripts/test-wake.mjs` | **33 checks, 0 failed**（含 #20 新 7 条） |
| `node scripts/test-plugin.mjs` | **43/43 checks passed, 0 failed** |
| `node scripts/test-approvals.mjs` | **15/15 checks passed** |

关键 #20 断言：approval decide 2 秒内 force 投递且重复 decide 不重发；ticket create/reassign/blocked 走 force 并逐条审计；done 唤醒 agent 创建者；plugin marker 幂等；force 满 pending + notice + Wake now 被禁用 + 重启窗口重置后送达；accepted-but-idle held + 退款 + 重启保留 + 仅 Wake now 重发；硬错误 6 次尝试后失败 notice + 退款 + Wake now 恢复；成功清 pending 且重启不重放。

## 截图与证据（真实视口 + rect）

- 面板 1280×900：`.shots/system-wake-forcefull-1280x900.png`
- 面板 480×900：`.shots/system-wake-forcefull-480x900.png`
- 面板证据：`.shots/system-wake-forcefull-evidence.json`（viewport 1280/480×900、`overflowX:false`、wakeChip/wakeBanner/wakePanel/systemChip/notice rect 与 inViewport、eventId、noticeText、unreadMark、state）
- Hub 390×844：`.shots/system-wake-hub-390x844.png`
- Hub 证据：`.shots/system-wake-hub-evidence.json`（本地临时 Hub 实例 + 临时数据 + 临时 node service，viewport 390×844、notice 为 `msg system` 房间消息、rect/inViewport、消息文本与 Hub 同步消息数）
- 场景：ticket 指派 `@product` 时 force 池 10/10，触发系统事件 pending 与 `[系统优先唤醒排队]` notice；面板展开队列行显示系统事件 chip，Hub 显示同一条 notice 房间消息。

## 已知限制 / 风险

- 无阻塞项。既有 #22 的未确认 notice 文案保持通用格式（不额外加事件 id），符合「按 #22 rev2」要求；系统事件自身在队列与证据中带 eventId。
- 旧 ticket store 无 `version` 时回退为 `events.length`，第一次更新后开始持久化版本；该回退与现有数据兼容。
- 截图使用本地 mock host 与临时数据目录，不触碰 live 数据、live force 或真实会话。
