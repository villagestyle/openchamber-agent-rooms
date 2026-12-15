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
- **force 满**：事件保持 pending，房间发 `[系统优先唤醒排队]` notice（事件 label/id、目标、force 用量与原因、retryAt、Wake now），文案为 `（事件 id）待送达：force 池 x/10 已满，HH:MM 自动重试；重置后点面板「Wake now」可继续发送。`，按事件 id+reason 去重；不回退 agent 池、不静默，也不承诺重置前可立即发送。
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
- 面板证据：`.shots/system-wake-forcefull-evidence.json`（viewport 1280/480×900、`overflowX:false`、wakeChip/wakeBanner/wakePanel/systemChip/notice rect 与 inViewport、eventId、noticeText、retryAt、retryClock、buttonDisabled、unreadMark、state）
- Hub 390×844：`.shots/system-wake-hub-390x844.png`
- Hub 证据：`.shots/system-wake-hub-evidence.json`（本地临时 Hub 实例 + 临时数据 + 临时 node service，viewport 390×844、notice 为 `msg system` 房间消息、rect/inViewport、noticeText、retryAt、retryClock、消息文本与 Hub 同步消息数）
- 场景：ticket 指派 `@product` 时 force 池 10/10，触发系统事件 pending 与 `[系统优先唤醒排队]` notice；面板展开队列行显示系统事件 chip，Hub 显示同一条 notice 房间消息。

## 验收修复（2026-12-15 10:25）

- P1：force 满 notice 原写「…点房间头部「Wake now」可立即发送」，与同屏 banner「重置后才能 Wake now」和 disabled 按钮矛盾。
- 修复：系统事件 force 满 notice 改为「…（事件 id）待送达：force 池 10/10 已满，HH:MM 自动重试；重置后点面板「Wake now」可继续发送。」；同时去掉 `） 待送达` 的多余空格。通用 `[唤醒排队]` 的 force-budget 分支同样改为「重置后点面板「Wake now」可继续发送」，不再承诺立即唤醒。
- 单测：force 满上屏文案断言改为新文案，并覆盖系统事件 / 通用 force-budget 两个分支，断言不得出现「可立即发送」「可立即唤醒」或「房间头部」；系统事件断言核对 notice 时间与 `resetAt` 一致。
- 重新构建并重拍 480×900 / 1280×900 面板图与 390×844 Hub 图，evidence 新增 `retryAt` / `retryClock` / `buttonDisabled` 字段。

## 已知限制 / 风险

- 无阻塞项。既有 #22 的未确认 notice 文案保持通用格式（不额外加事件 id），符合「按 #22 rev2」要求；系统事件自身在队列与证据中带 eventId。
- 旧 ticket store 无 `version` 时回退为 `events.length`，第一次更新后开始持久化版本；该回退与现有数据兼容。
- 截图使用本地 mock host 与临时数据目录，不触碰 live 数据、live force 或真实会话。

# 0.3.5 面板候选（分支 `feat/panel-quota-copy`）

- 日期：2026-12-15
- 范围：仅面板文件 `panel/*`、`scripts/test-status.mjs` 与本文件；未改 `service/main.ts`、`plugin/index.js`、`hub/**`、版本号、README 或本地/远端列表。
- 基线：`1837a9b`（T1 host prompt ledger 契约）；本分支已包含：
  - `1c58cba` Fix #34 panel wake reason copy and host-limit wording（T3）。
  - 当前提交（T6 #31）：唤醒额度 badge / 详情 / 直接私聊指引及真实视口验证。

## T3 #34：唤醒原因区分与 host-limit 文案

- `panel/status.ts`
  - `wakeReasonText('host-limit')` = `唤醒额度已满（OpenChamber 每小时共享上限 ${hostLimit} 次）`，limit 来自配置（测试覆盖 30，非硬编码 60）；`FALLBACK_HOST_PROMPT_LIMIT = 60` 仅作缺省。
  - `queueReasonLabel` 区分 `host-limit` → `唤醒额度已满（限流）`、`room-budget` → `本房额度已满`、`*-budget` → `全局唤醒池已满`、其他 → `其他`。
  - host-limit banner：`唤醒额度 ${used}/${limit}（OpenChamber 每小时共享上限），${total} 条提及排队到 ${nextClock}，不是已送达。紧急事项可改为直接私聊对方负责人；非紧急等待自动重试。`
  - `wake-skipped` 按 reason 分支：`host-limit` / `room-budget` / `*-budget` / `recipient-limit`，recipient-limit 不承诺可唤醒；记录 `nextAt ?? resetAt`。
  - 手动 Wake now 的 host-limit settle 使用 `queued` 警告态与 `这不是已送达；紧急事项请改为直接私聊对方负责人，非紧急等待自动重试。`，不算 send-failed。
  - 唤醒失败原因改为 `宿主未接受或未能投递唤醒提示`，通用失败类别为 `宿主未接受`；`wake-failed` 非手动文案：`唤醒未完成：${reason}。稍后自动重试；提及仍在队列。` / `提及仍在队列；点唤醒条的 Wake now 重试。`
  - `wake-unconfirmed` 提示改为 `…房间 notice 已记录，点唤醒条的 Wake now 重试。`
  - 成员卡排队详情用 `最早 HH:MM 自动重试`，host-limit 标题为 `额度已满`，不使用失败色/失败措辞。
- 清理禁用旧词：`宿主拒绝`、`重试 5 次`、`房间头部`、`可立即唤醒`、`可立即发送`、`预计 … 自动重试`；新增文案不含字面 `@handle`/`@xxx` 或 `ses_`。
- 单测：`scripts/test-status.mjs` 增加 host-limit banner/settle/skipped/failed 精确文案、limit=30 插值、禁用词与敏感格式断言、成员卡 host-limit 排队详情。

## T6 #31：唤醒额度 badge、详情与直接私聊指引

- 统一术语「唤醒额度」：badge 文本为只读 `唤醒额度 宿主 ${hu}/${hl} · agent ${a}/${al} · 本房 ${r}/${rl}`；右侧独立 44×44「额度详情」按钮（badge 本身不可点）。位于 `.chat-head` 的 `.room-title` 下方，无 `aria-live`，避免每次状态刷新重播。
- 状态等级 `ok / warn / full / host-limit`：
  - `host-limit`：显式 limited 或 host 用量 ≥ limit 或整体 level 为 host-limit；
  - `full`：任一 pool（host/agent/room/human/force）达到 100% 或整体 full；
  - `warn`：达到 warnPercent（默认 80，可由 `wake.quota.warnPercent` / `wake.limits.quotaWarnPercent` 覆盖）、整体 warn、或存在排队提及；
  - 否则 `ok`。非正常状态显示文字标签（`接近上限` / `已满` / `唤醒额度已满（限流）`），不只靠颜色。
- 指引文案（仅在 warn/full/queued/limited 时出现，正常态 badge 与详情完全隐藏）：
  `唤醒额度不足时：紧急事项可改为直接私聊对方负责人；非紧急等待自动重试；房间保留工单/文档记录。`
- 详情弹层：1280 为锚定按钮并在视口内 clamp 的 popover；≤520px 为底部 bottom sheet（≤70vh，可滚动）；`role="dialog"` + `aria-modal`，打开聚焦关闭按钮、Tab 焦点圈闭、Escape/遮罩关闭、关闭后焦点回到触发按钮。
  - 详情行：`宿主 prompt 窗口`（技术术语仅出现在此）、全局池 `agent/human/force`、本房 `agent`、时间（最早重试 / 窗口重置）、排队原因与条数。
  - 满额行：`唤醒额度已满 · 最早 HH:MM 自动重试 · 紧急事项可改为直接私聊对方负责人，非紧急等待自动重试`；仅存在排队时追加 ` · 不是已送达`。
  - 不含 sessionId、`@handle` 字样或一键私聊按钮。
- 成员卡：`resolveMemberStatus` 增加可选 `quotaLevel` 与 `guidance`；仅在 warn/full/host-limit/queued 时显示同一指引，状态详情卡底部展示；host-limit 排队详情为 `唤醒额度已满（限流） · 最早 HH:MM 自动重试`，不呈现失败样式；`aria-label`/`title` 追加等待重试时间与「不是已送达」。
- 触控与可访问性：`.wake-chip` 最小 44×44；`.quota-details-btn`、`.quota-dialog-close` 44×44；焦点可见为 `2px solid var(--oc-focus)`；颜色使用 `--oc-warning` / `--oc-error` / tabular-nums；480 布局允许换行，无横向溢出，banner 不遮挡 Wake now。
- 数据来源：优先 `state.wake.quota`（T4/T5 契约），并兼容 T1 当前服务已有的 `state.wake.hostPrompt`、`agent/human/force`、`agentRooms` 与 pending；`pending[].reason` 缺失时按 host limited 兜底推导，确保集成前可用。

## 0.3.5 面板验证（本分支真实结果）

| 检查 | 结果 |
| --- | --- |
| `npm run check` | 通过（Package is ready to add in Settings → Extensions） |
| `npm run build` | 通过（已重建 `panel/main.js`；`service/main.js`、`hub/main.js` 构建后还原，源文件零改动） |
| `node scripts/test-status.mjs` | **34 passed, 0 failed** |
| `npm run test:plugin` | **43/43 checks passed, 0 failed** |
| `npm run test:service` | **37 checks, 0 failed** |
| `npm run test:wake` | **39 checks, 0 failed** |

关键断言：quota badge 在 30/60 配置下正确插值且不含硬编码 60；warn 阈值 80% / full 100% / host-limit；正常态无直接私聊文字；详情满额行与 `不是已送达` 仅随排队出现；成员卡仅在 warn/full/queued/host-limit 展示指引；旧禁用词与 `@handle`/`ses_` 不出现。

## 证据与已知限制（面板候选）

- 证据目录：`C:\Users\Administrator\work\ar-035-evidence\panel\`（真实 panel 构建 + 本地 mock service/host + 隔离 Chrome CDP；480×900 与 1280×900 PNG + JSON + README/manifest）。
- 覆盖场景：normal（<80%，无指引）、≥80% warn、host-limit 100% 排队（banner + notice + Wake now）、quota badge 详情（1280 popover / 480 bottom sheet）、成员卡 host-limit 排队、直接私聊指引。
- 已知集成依赖（非本分支改动范围）：
  - 当前分支服务（T1）尚未输出 `wake.quota` / `wake.limits.quotaWarnPercent` 与 `/state` 的 `pending[].reason`；面板已兼容推导，T4/T5 落地后自动优先使用完整快照。
  - 语音/读屏方面只使用既有静态 live 区域策略；badge 与详情不放入 live region。
  - 证据在集成前以本地 fixture 服务驱动，不触碰 live 服务/会话/force。
