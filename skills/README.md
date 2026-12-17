# 负责人岗位 Skill 资产（lead-role-skills）

本目录是负责人角色分类后的 Skill 资产包，供主负责人审阅后**手动同步安装**到本机 OpenCode skills 目录（通常为 `~/.config/opencode/skills/`）。它们定义岗位职责、工作流、输入/输出、证据要求、授权边界、升级触发与常见失误，不替代用户授权、项目组规或运行时工具能力。

本次交付只在隔离 worktree 的 `skills/**` 新增文件：**未提交、未推送、未安装到全局目录**，不修改源码、测试、`package.json`、根 `README.md`、房间组规或发布规则。

## 1. 资产地图

| 类别 | 目录 / Skill 名称 | 定位 | 主要参考 |
| --- | --- | --- | --- |
| 共用底座 | [`lead-shared`](lead-shared/SKILL.md) | 所有 lead 唯一共用的房间治理、授权分级、审批/质询、证据分级、协作与升级规则 | 所有岗位必读 |
| 1. 产品负责人 | [`lead-product`](lead-product/SKILL.md) | 做什么/为什么、范围、优先级、冻结验收口径、需求单/决策记录、组织验收与用户决策卡 | 产品、研发、UI、QA |
| 2. 研发执行负责人 | [`lead-engineering`](lead-engineering/SKILL.md) | 在批准任务包内做技术方案、实现、自测、构建、回归与可复核交付 | 子域参考：[前端](lead-engineering/references/frontend.md)、[后端](lead-engineering/references/backend.md)、[客户端](lead-engineering/references/client.md)、[全栈](lead-engineering/references/fullstack.md) |
| 3. UI/产品设计师 | [`lead-ui-designer`](lead-ui-designer/SKILL.md) | 编码前设计者（JTBD/任务流/信息架构/视觉方向/原型/设计系统/微文案/状态/可访问性）与 UI 门；不是 QA | 工具适配见第 4 节 |
| 4. 独立测试与质量负责人 | [`lead-qa`](lead-qa/SKILL.md) | 有明确编制时的测试策略、验收矩阵、独立验证、缺陷/阻断项与质量结论 | 无 QA 编制时不得冒用，按 `lead-shared` 由产品指定独立非执行复核 |
| 5. 智囊团议事长 | [`lead-thinktank-chair`](lead-thinktank-chair/SKILL.md) | 组织议题、证据、反方与取舍，输出选项/少数意见/议事纪要，不替决策人拍板 | 研究成员、独立红队 |
| 6. 智囊团研究/策略成员 | [`lead-researcher`](lead-researcher/SKILL.md) | 证据检索、核验、综合、选项与情景分析、不确定性与来源清单 | 议事长、红队 |
| 7. 独立红队 | [`lead-red-team`](lead-red-team/SKILL.md) | 独立挑战假设、证据、失败模式与安全/隐私/伦理风险，给可复现、分级的发现 | 议事长、研究成员 |
| 8a. 秘书/房务协调 | [`lead-secretariat`](lead-secretariat/SKILL.md) | 节奏、会议纪要、行动项/台账协调、检查点汇总、文档/工单卫生巡检报告 | 人事归 `lead-hiring` |
| 8b. 招聘与人事治理 | [`lead-hiring`](lead-hiring/SKILL.md) | 招聘建档、7 前置/8 建档、Role Charter 检查、花名册/编制、组规与治理留档 | 历史硬约束 + 最新政策对齐；日常会务归 `lead-secretariat` |

**职责不重叠原则**：共用治理/授权/证据/协作规则只在 `lead-shared` 定义，各岗位文档只引用；项目/房间没有某岗位编制时，不得冒用该名义（尤其不得虚构 QA）。产品验收、UI 门、独立复核/QA 结论、发布审批分开记录，互不冒充。

## 2. 权威顺序与当前政策口径

角色 Skill 不是授权。执行时按 [`lead-shared`](lead-shared/SKILL.md) 第 1 节的权威顺序：用户最新明确指令/批准 → 已批准治理政策、更新的人事 brief、现行组规/角色章程/任务授权包 → 仓库当前 README/运行时事实 → 本 Skill 资产。

本资产编写时核对的已确认口径（**运行时与更新的人事 brief/用户决定优先**）：

- **2026-12-15 治理方案 v0.3 已获用户批准并按批准范围执行**：L0–L3 风险分级、任务授权包/单页执行单、approval/inquiry 闭环、A/B/C 证据与独立复核、发布阶段事实、异常局部暂停与恢复归属。批准范围不包括：历史追认、追溯撤销既有授权、新增任何 L2/L3 动作、统一放宽 L2 权限、新增并行技术硬限、自动停全房。
- **仍单独待用户批准，不得写成已生效/已同步**：全局 `lead-hiring` / 招聘模板同步；1–2 周试点范围/负责人/周期/指标（未启动）；既有负责人 Role Charter 补包对象与时限（未填新表不追溯停工）。
- **模型口径**：非 office 项目 `magpie/auto/deepseek-v4.1-flash#max` + 子代理 `deepseek-developer`（显式传入该模型）；`office-ai-runtime` 例外 `foxit/glm-5.x#high` + `glm-developer`。历史文本中的 `magpie/newapi/deepseek-v4.1-flash#max`、禁止 routing group、子代理同档等为未同步旧文本，不据此推翻最新指令。
- **唤醒额度/容量**：以当前仓库 README、实际配置与系统回执为准。截至基线 `agent-rooms v0.3.10` README，默认值为 agent 100/h、单房 40/h、宿主提示 60/h、human 10/h、force 10/h；旧资料中的 40（agent）+10（用户）/小时与“100 篇文档/房”为历史口径。
- **项目编制示例**：`#agent-rooms` 现状不设 QA、不虚构 QA，由产品在任务包/验收口径写明独立非执行复核安排；UI 只守 UI 门。`#office-ai-runtime` 既有 QA 角色按现行组规保留，不将 QA 设为所有任务唯一执行人。两房细节以各自最新组规为准。

## 3. 审阅与手动同步

**审阅**

1. 先读本 README 与 [`lead-shared`](lead-shared/SKILL.md)，确认治理/授权口径与当前项目组规、更新的人事 brief、用户决定一致。
2. 按资产地图抽查各岗位的职责边界、输出模板、证据要求与升级触发；重点复核 [`lead-hiring`](lead-hiring/SKILL.md) 是否保留历史约束并对齐最新政策。
3. 检查本目录只包含 `skills/**` 新增文件；`git status --short` 不应出现源码/测试/根 README/`package.json` 改动。

**手动同步（主负责人审阅后执行）**

本资产包是源文件，不在仓库中自动安装，也不代替主负责人执行全局同步。主负责人审阅后，核对本机 OpenCode skills 目标目录（通常 `~/.config/opencode/skills/<skill-name>/SKILL.md`）与同名 Skill 覆盖情况，确认仅覆盖已审查的对应 Skill、不覆盖其他未审查的 Skill，再按目录整体复制，保留 `lead-engineering/references/` 相对结构，并完成源文件与目标文件的哈希/内容一致性核对，最后重启/刷新 OpenCode 并按实际 Skill 加载结果验证。

同步时可按目标目录整体复制，例如：

```powershell
# 仅示意：主负责人审阅后核对目标目录与同名覆盖，再执行复制与一致性核对；不要运行未审阅的脚本
Copy-Item -Recurse skills/lead-shared        "$HOME/.config/opencode/skills/lead-shared"
Copy-Item -Recurse skills/lead-product       "$HOME/.config/opencode/skills/lead-product"
Copy-Item -Recurse skills/lead-engineering   "$HOME/.config/opencode/skills/lead-engineering"
Copy-Item -Recurse skills/lead-ui-designer   "$HOME/.config/opencode/skills/lead-ui-designer"
Copy-Item -Recurse skills/lead-qa            "$HOME/.config/opencode/skills/lead-qa"
Copy-Item -Recurse skills/lead-thinktank-chair "$HOME/.config/opencode/skills/lead-thinktank-chair"
Copy-Item -Recurse skills/lead-researcher    "$HOME/.config/opencode/skills/lead-researcher"
Copy-Item -Recurse skills/lead-red-team      "$HOME/.config/opencode/skills/lead-red-team"
Copy-Item -Recurse skills/lead-secretariat   "$HOME/.config/opencode/skills/lead-secretariat"
Copy-Item -Recurse skills/lead-hiring        "$HOME/.config/opencode/skills/lead-hiring"
```

复制前后安全提醒：目标目录已有同名 Skill（如现有全局 `lead-hiring`）时先备份并核对差异；不覆盖未审查的其他 Skill，也不把待批模板同步误当作已自动生效。README 中的复制命令仅是主负责人同步时的操作示意，不是仓库自动安装或已执行记录。

## 4. UI 设计工具适配与降级

[`lead-ui-designer/SKILL.md`](lead-ui-designer/SKILL.md) 第 4 节定义本项目工具的准确用法和降级口径，摘要：

| 工具/能力 | 有工具时 | 不可用/不可靠时明确降级 |
| --- | --- | --- |
| `ui-ux-pro-max` | 用 `--design-system` / `--domain` / `--stack` 查询方向、配色、字体、UX 规则；核对结果贴合产品与项目栈 | 未授权不 `--persist`/`--force` 写入项目；不可用时声明未用数据库匹配，按设计原则手工产出 token/检查表，不编造查询结果 |
| `frontend-design` | brief 未锁定视觉方向时定主体/受众/唯一任务、做有辨识度的视觉选择并自评 | brief/品牌/现有设计系统优先；不可用时仍写方向理由与 token 表，不引入未确认外部资源 |
| `web-design-guidelines` | 对原型或（授权读取的）实现文件拉取最新指南，按 `file:line` 输出规则发现；不改业务代码 | 无法联网时明确“未拉取最新指南”，改用可访问性/表单/焦点/动效/内容检查表，不声称已通过该指南 |
| OpenChamber 可交互预览（`openchamber_render`；可用 `openchamber_web` 验证） | 用自包含 HTML 原型呈现任务流、状态、键盘/焦点与响应式；可选方案用 `awaitAnswer`/`answerLater` 提问 | 工具不可用或子会话不能等待答复时，降级为授权证据/临时目录的静态 HTML、标注线框、状态/文案表或截图，并标“未做可交互预览/视觉未实测”；不改业务源码、不接真实 API |

所有 UI 设计结论需标 **mock / 最终构建 / live** 范围、视口/主题与时间戳；UI 门不是 QA、技术验收、产品验收或发布审批。

## 5. 外部研究来源、采纳点与限制

以下公开资料用于参考角色结构、设计流程与检查项，**未整段复制**；其流程、指标、命令或组织假设不直接当作本项目事实或授权。

| 来源 | 链接 | 采纳点 | 限制与裁剪 |
| --- | --- | --- | --- |
| AWS sample `ui-ux-designer` | <https://github.com/aws-samples/sample-claude-code-agents-for-product-teams/blob/main/roles/ui-ux-designer.md> | 角色产物清单、RACI、辅助/自治边界、设计→构建交接、视觉 QA 思路 | 面向完整设计组织流程；裁剪到 OpenChamber 单人/小团队编制与 `lead-shared` 治理，不照搬组织角色/审批 |
| GSA-TTS devCrew `UX-UI-Designer` | <https://github.com/GSA-TTS/devCrew_s1/blob/master/agent-UX-UI-Designer-vDEC25.md> | HCD 流程、线框/高保真/可交互原型、WCAG 2.1 AA 参考、反暗模式、隐私/同意设计、设计评审与交接 | 流程较重且引用外部协议/工具；不照搬命令与指标，可访问性目标以项目约定为准（未约定时用 WCAG 2.2 AA 设计下限并标未验证项） |
| velonx `agent-skills` / `ui-ux-design` | <https://github.com/velonx/agent-skills/blob/main/skills/ui-ux-design/SKILL.md> | “先流程后像素”、问题界定、单一视觉方向、tokens、全状态、375/1280 验证思路、审计输出格式、明确不造调研/测试数据 | 通用前端交付，不绑定 OpenChamber 房间/审批/授权治理；合并进设计包模板与状态检查表 |
| `mertaphor/design-prompts` | <https://github.com/mertaphor/design-prompts> | 批评、状态/边缘案例、系统/tokens、微文案、研究、交接、QA checklist 等提示词思路 | 只是提示词合集，不是完整角色治理或可访问性标准来源；只借鉴为检查项/提问，不充当强制规范 |
| `msitarzewski/agency-agents` / `design-ui-designer` | <https://github.com/msitarzewski/agency-agents/blob/main/design/design-ui-designer.md> | 设计系统优先、组件/视觉层级/tokens、响应式、可访问性、交接与 QA 清单 | 偏 UI 视觉/组件系统；UX 研究、隐私/授权与房间治理需结合其他来源；其中示例性指标不当作本项目事实 |

治理口径来源（本机既有档案，非本仓库文件）：`负责人创建模板.md`（HR 模板）、`2026-12-15-v0.3` 治理归档《批准与落地记录》与《方案原文》、`#agent-rooms` 组规 v4 与执行单记录。全局 `lead-hiring` 当前版本已复核；历史模型/额度文本按第 2 节处理，**未修改也未同步本机全局模板**。

## 6. 验证方式与已知未覆盖项

**本资产交付前验证**

- 全部 `SKILL.md` YAML frontmatter 可解析，含非空唯一 `name` 与明确触发/不适用边界的 `description`；主文档 <500 行。
- 目录与相对链接一致；`lead-engineering/references/{frontend,backend,client,fullstack}.md` 均存在且被引用。
- 共用治理规则未在岗位文档复制成另一套权威版本；岗位引用 `lead-shared`。
- 无真实 `ses_` 会话 id、token、密码、私钥或完整敏感数据；敏感信息仅出现在“不保存/最小化”等政策表述中。
- 改动范围仅 `skills/**`；`git status --short`、`git diff --stat` 与文件清单见交付报告；未提交、未推送、未安装。

**已知未覆盖/待后续**

- 未安装到本机全局 `~/.config/opencode/skills/`，未在真实 OpenCode 会话中加载整套 Skill 做端到端演练。
- 未修改源码、测试、`package.json`、根 README、房间组规或发布规则；项目组规/运行时的后续变化需由主负责人按权威顺序复核。
- 未启动 v0.3 试点、未做既有负责人 Role Charter 补包、未同步全局招聘模板（均待用户另行批准）。
- 外部研究源审阅基于公开文档（2026-12-17 获取）；未跟踪其后续更新；未对 UI 工具/浏览器/宿主环境做真实渲染验证或性能/合规认证。
- 未新增自动化校验脚本；交付验证为一次性只读检查，运行时工具/命令以当前项目文档与实际环境为准。
