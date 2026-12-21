import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Drawer, Select } from 'tea-component';
import TeambitionIssueDetail from './TeambitionIssueDetail';
import type { TeambitionAgentOption } from './TeambitionTaskBrowser';

export default function TeambitionDeepLink({
  teamId,
  taskId,
  requestedAgentId,
  agents,
  onClose,
}: {
  teamId: string;
  taskId: string;
  requestedAgentId?: string;
  agents: TeambitionAgentOption[];
  onClose: () => void;
}) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const requestedAgentValid =
    !!requestedAgentId && agents.some((agent) => agent.id === requestedAgentId);
  const [agentId, setAgentId] = useState(
    requestedAgentValid
      ? requestedAgentId
      : !requestedAgentId && agents.length === 1
        ? agents[0]!.id
        : '',
  );

  useEffect(() => {
    if (agentId && agents.some((agent) => agent.id === agentId)) return;
    if (requestedAgentId) {
      setAgentId(requestedAgentValid ? requestedAgentId : '');
      return;
    }
    setAgentId(agents.length === 1 ? agents[0]!.id : '');
  }, [agentId, agents, requestedAgentId, requestedAgentValid]);

  return (
    <Drawer
      style={{ width: 'min(1040px, 100vw)', maxWidth: '100vw' }}
      visible
      title={zh ? 'TB 执行详情' : 'Teambition execution details'}
      size="l"
      onClose={onClose}
      destroyOnClose
    >
      <label className="tb-deep-link-agent">
        {zh ? '本人 Agent' : 'My Agent'}
        <Select
          size="full"
          value={agentId}
          onChange={setAgentId}
          disabled={agents.length === 0}
          placeholder={zh ? '选择用于追溯的本人 Agent' : 'Select one of your Agents for tracing'}
          aria-label={zh ? '选择用于追溯的本人 Agent' : 'Select my Agent for tracing'}
          options={agents.map((agent) => ({
            value: agent.id,
            text: `${agent.name} (${agent.id})`,
          }))}
        />
      </label>
      {requestedAgentId && !requestedAgentValid && (
        <Alert type="warning">
          {zh
            ? '链接中的 Agent 不属于当前用户或已停用。请选择本人活动 Agent，系统不会使用该链接身份读取记录。'
            : 'The Agent in this link is not owned by you or is inactive. Select your own active Agent. The link identity will not be used to read records.'}
        </Alert>
      )}
      {agents.length === 0 && (
        <Alert type="warning">
          {zh
            ? '当前没有本人活动 Agent，无法读取本地追溯。'
            : 'You have no active Agent, so the local trace cannot be read.'}
        </Alert>
      )}
      {agentId && (
        <TeambitionIssueDetail
          key={`${taskId}-${agentId}`}
          teamId={teamId}
          taskId={taskId}
          agentId={agentId}
          agents={agents}
        />
      )}
    </Drawer>
  );
}
