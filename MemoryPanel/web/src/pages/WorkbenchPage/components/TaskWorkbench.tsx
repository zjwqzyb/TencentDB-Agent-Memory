/** Issues retain task identity so session and memory associations stay valid. */
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import IssueWorkbench from './IssueWorkbench';
import TeambitionConnection, { type TeambitionConnectionState } from './TeambitionConnection';
import TeambitionDeepLink from './TeambitionDeepLink';
import type { TeambitionAgentOption } from './TeambitionTaskBrowser';
import {
  shouldShowNativeTaskWorkbench,
  type AgentOption,
  type WorkbenchTab,
} from '../utils/workbench-utils';
import '../styles/task-workbench.css';

export default function TaskWorkbench(props: {
  tab?: WorkbenchTab;
  onTabChange?: (tab: WorkbenchTab) => void;
  activeTeamId: string | null;
  currentUser: string;
  agents: AgentOption[];
  teambitionAgents: TeambitionAgentOption[];
  teambitionTaskId?: string | null;
  teambitionAgentId?: string;
  onCloseTeambitionTrace?: () => void;
  isAdmin?: boolean;
}) {
  const { t } = useTranslation();
  const scope = props.activeTeamId ? `${props.currentUser}:${props.activeTeamId}` : null;
  const [connectionState, setConnectionState] = useState<{
    scope: string;
    state: TeambitionConnectionState;
  } | null>(null);
  const handleConnectionState = useCallback(
    (state: TeambitionConnectionState) => {
      if (scope) setConnectionState({ scope, state });
    },
    [scope],
  );
  const scopedConnection = connectionState?.scope === scope ? connectionState.state : null;
  const showNativeWorkbench = shouldShowNativeTaskWorkbench(scopedConnection?.status ?? null);

  if (!props.activeTeamId)
    return (
      <div className="_memory-workbench-empty-card">
        <h2>{t('task.emptyTeam.title')}</h2>
        <p>{t('task.emptyTeam.desc')}</p>
      </div>
    );
  return (
    <>
      <TeambitionConnection
        key={JSON.stringify([props.currentUser, props.activeTeamId])}
        teamId={props.activeTeamId}
        agents={props.teambitionAgents}
        onStateChange={handleConnectionState}
      />
      {props.teambitionTaskId && props.onCloseTeambitionTrace && (
        <TeambitionDeepLink
          key={JSON.stringify([
            props.currentUser,
            props.activeTeamId,
            props.teambitionTaskId,
            props.teambitionAgentId,
          ])}
          teamId={props.activeTeamId}
          taskId={props.teambitionTaskId}
          requestedAgentId={props.teambitionAgentId}
          agents={props.teambitionAgents}
          onClose={props.onCloseTeambitionTrace}
        />
      )}
      {showNativeWorkbench && (
        <IssueWorkbench
          key={props.activeTeamId}
          teamId={props.activeTeamId}
          agents={props.agents}
        />
      )}
    </>
  );
}
