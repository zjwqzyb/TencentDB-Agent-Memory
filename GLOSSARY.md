# Task vocabulary

- **Team**: the collaboration and authorization boundary for tasks, agents and issues. This first version scopes an issue project to an existing team.
- **Task**: the persistent work identity referenced by sessions and memories (`task_id`). Existing tasks keep their identity when used as issues.
- **Issue**: the machine-interface term for a task with development workflow, triage, relationships, acceptance criteria, verification evidence and discussion. The product UI calls it **任务 / Task** and calls a sub-issue **子任务 / Subtask**.
- **Spec**: a parent issue describing the desired outcome and scope. It is decomposed into implementation issues and is not itself offered to agents as ready work.
- **Sub-issue**: an issue with a parent_id; the parent summarizes child completion but is closed explicitly.
- **Blocker**: an issue referenced by blocked_by. Only done satisfies a blocker; cancelled requires an explicit dependency decision.
- **Ready frontier**: unassigned implementation issues in backlog/todo with ready-for-agent triage and no unresolved blockers.
- **Agent**: a team-scoped AI worker; assigning an issue records responsibility. Existing task-agent associations and session bindings remain separate runtime relationships.
- **Session**: an execution/conversation associated with an existing task identity.
- **Triage**: readiness and routing classification, separate from the development stage.
- **Evidence**: a human/agent supplied verification record. The system checks that it is present, not that the claimed tests actually ran.

## Teambition

**Task source (任务来源)**:
The system a team uses to manage its current tasks and their business status, either Memhub or Teambition.

**Native task (原生任务)**:
A task managed directly in Memhub. Its identity and history remain with the team when the team switches to Teambition.

**Team project association (团队项目关联)**:
A Memhub team's choice of an existing Teambition (TB) project as its task source. Multiple teams can share the same TB project and its tasks while keeping their agents, sessions and memories separate.

**Personal authorization (个人授权)**:
A member's grant to access Teambition through a specific Memhub team using their own account. Each member authorizes access separately in each team, even when those teams share a TB project.

**Task claim (任务领取)**:
An agent's exclusive responsibility for a TB task across teams sharing the project. Other authorized members may still view the task, bind sessions to it and participate in discussions.

**Forced release (强制释放)**:
The owner or an administrator of the claiming agent's team ends the active claim on the agent's behalf. Releasing a claim leaves the task's completion status unchanged.

**Historical task association (历史任务关联)**:
The link between a past conversation, its memories and the task they concerned. It preserves their original context after the team changes its task source or the session moves to another task.

**Unresolved write (未决写入)**:
A request sent to Teambition whose outcome Memhub cannot yet verify. A timeout alone leaves the outcome unknown.

**Status mapping (状态映射)**:
The correspondence between a TB project's workflow statuses and Memhub task stages, shared by all teams linked to that project in the same Memhub instance. Several TB statuses can represent one Memhub stage.

**Status mapping draft (状态映射草稿)**:
A team's proposed initial mapping for a TB project, based on the team's previous configuration. It has no effect on task stages, claims or status writebacks until published.

**Default writeback status (默认回写状态)**:
The TB status a team selects for a Memhub stage with multiple matching statuses in its linked project. This team-specific default applies when the user leaves the target unspecified.
