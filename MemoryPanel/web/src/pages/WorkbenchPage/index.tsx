/**
 * WorkbenchPage — 任务看板页面
 *
 * ConsoleLayout 已提供 Content + Content.Body 包裹，页面只需渲染内容。
 */
import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuthStore } from '@/stores/auth';
import { useTeams, useAgents } from '@/services';
import { useCurrentRole } from '@/services/useCurrentRole';
import TaskWorkbench from './components/TaskWorkbench';
import { isTeambitionInternalTaskId } from './components/teambition-connection-api';

export function WorkbenchPage() {
  const { auth } = useAuthStore();
  const role = useCurrentRole();
  const { activeTeamId } = useTeams();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTaskId = searchParams.get('task_id');
  const teambitionTaskId = isTeambitionInternalTaskId(requestedTaskId) ? requestedTaskId : null;
  const teambitionAgentId = searchParams.get('agent_id') ?? undefined;
  const { agents: teamAgentList } = useAgents(activeTeamId);
  const teamAgents = useMemo(
    () => teamAgentList.map((a) => ({ id: a.agent_id, name: a.name })),
    [teamAgentList],
  );
  const ownActiveAgents = useMemo(
    () =>
      teamAgentList
        .filter((agent) => agent.owner_user_id === auth?.user_id)
        .map((agent) => ({ id: agent.agent_id, name: agent.name })),
    [auth?.user_id, teamAgentList],
  );

  if (!auth) return null;

  return (
    <TaskWorkbench
      activeTeamId={activeTeamId}
      currentUser={auth.user_id}
      agents={teamAgents}
      teambitionAgents={ownActiveAgents}
      teambitionTaskId={teambitionTaskId}
      teambitionAgentId={teambitionAgentId}
      onCloseTeambitionTrace={() => {
        const next = new URLSearchParams(searchParams);
        next.delete('task_id');
        next.delete('agent_id');
        setSearchParams(next, { replace: true });
      }}
      isAdmin={role === 'admin'}
    />
  );
}
