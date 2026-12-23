import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Modal } from 'tea-component';
import { ExternalLink, Link2, RefreshCw, Unlink } from 'lucide-react';
import { teambitionConnectionApi, type TeambitionStatus } from './teambition-connection-api';
import TeambitionTaskBrowser, { type TeambitionAgentOption } from './TeambitionTaskBrowser';
import '../styles/teambition-connection.css';

type PendingAction = 'status' | 'start' | 'disconnect' | null;
type CallbackOutcome = 'connected' | 'error';

const CALLBACK_ERROR_MESSAGES = {
  disabled: {
    zh: 'Teambition 连接功能当前未启用，请联系管理员启用并核对配置。',
    en: 'Teambition connection is disabled. Ask an administrator to enable it and check the configuration.',
  },
  authorization_denied: {
    zh: '你取消了授权或 Teambition 拒绝了授权。请重新连接，并在 Teambition 页面同意所需权限。',
    en: 'Authorization was canceled or denied by Teambition. Reconnect and approve the requested permissions on the Teambition page.',
  },
  invalid_callback: {
    zh: '授权回调无效或缺少必要信息，请回到 Memhub 重新发起连接。',
    en: 'The authorization callback is invalid or incomplete. Return to Memhub and start the connection again.',
  },
  browser_binding_required: {
    zh: '授权已过期、已使用或与当前浏览器不匹配。请使用发起连接的同一浏览器重新连接。',
    en: 'The authorization expired, was already used, or does not match this browser. Reconnect using the same browser that started the connection.',
  },
  issuer_mismatch: {
    zh: '授权服务来源校验失败。请重新连接；若仍失败，请联系管理员核对授权服务配置。',
    en: 'The authorization issuer could not be verified. Reconnect. If the problem persists, ask an administrator to check the authorization service configuration.',
  },
  authorization_changed: {
    zh: '连接期间授权状态发生变化。请重新发起连接，避免继续使用之前打开的授权页面。',
    en: 'The authorization state changed while connecting. Start a new connection and avoid using an authorization page opened earlier.',
  },
  scope_changed: {
    zh: '团队或项目授权范围已变化。请重新连接；若仍失败，请联系管理员核对范围配置。',
    en: 'The team or project authorization scope changed. Reconnect. If the problem persists, ask an administrator to check the scope configuration.',
  },
  exchange_failed: {
    zh: 'Teambition 未能完成授权码交换。请重新连接；若仍失败，请联系管理员核对授权配置和网络。',
    en: 'Teambition could not exchange the authorization code. Reconnect. If the problem persists, ask an administrator to check the authorization configuration and network.',
  },
  organization_mismatch: {
    zh: '当前 Teambition 账号不属于已配置的组织。请切换到正确的 Teambition 账号或组织后重新连接。',
    en: 'The current Teambition account does not belong to the configured organization. Switch to the correct Teambition account or organization, then reconnect.',
  },
  identity_rejected: {
    zh: 'Teambition 拒绝了当前账号的身份验证。请确认账号有效且有权访问已配置组织后重试。',
    en: 'Teambition rejected the current account identity. Confirm that the account is active and can access the configured organization, then try again.',
  },
  identity_unavailable: {
    zh: '暂时无法验证 Teambition 账号。请稍后重试；若持续失败，请联系管理员检查 Teambition 服务状态。',
    en: 'The Teambition account cannot be verified right now. Try again later. If the problem persists, ask an administrator to check the Teambition service status.',
  },
  request_failed: {
    zh: '连接请求未完成。请重新连接；若仍失败，请记录失败时间并联系管理员。',
    en: 'The connection request could not be completed. Reconnect. If the problem persists, note the failure time and contact an administrator.',
  },
} as const;

type CallbackReason = keyof typeof CALLBACK_ERROR_MESSAGES;

export interface TeambitionCallbackResult {
  outcome: CallbackOutcome;
  reason: CallbackReason | null;
}

const GENERIC_CALLBACK_ERROR = {
  zh: 'Teambition 连接失败。请重新发起连接；若仍失败，请联系管理员。',
  en: 'Teambition connection failed. Start a new connection. If the problem persists, contact an administrator.',
} as const;

export interface TeambitionConnectionState {
  status: TeambitionStatus | null;
  error: string;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function isCallbackReason(value: string): value is CallbackReason {
  return Object.prototype.hasOwnProperty.call(CALLBACK_ERROR_MESSAGES, value);
}

export function getCallbackErrorMessage(reason: CallbackReason | null, language: string): string {
  const message = reason ? CALLBACK_ERROR_MESSAGES[reason] : GENERIC_CALLBACK_ERROR;
  return language.startsWith('zh') ? message.zh : message.en;
}

/** Consume only the two documented outcomes and remove the recognized callback fields. */
export function consumeCallbackResult(): TeambitionCallbackResult | null {
  const queryStart = window.location.hash.indexOf('?');
  if (queryStart < 0) return null;
  const params = new URLSearchParams(window.location.hash.slice(queryStart + 1));
  const outcomes = params.getAll('teambition');
  if (outcomes.length !== 1 || !['connected', 'error'].includes(outcomes[0])) return null;

  const outcome = outcomes[0] as CallbackOutcome;
  const reasons = params.getAll('reason');
  const reason =
    outcome === 'error' && reasons.length === 1 && isCallbackReason(reasons[0]) ? reasons[0] : null;
  params.delete('teambition');
  params.delete('reason');
  const query = params.toString();
  const url = new URL(window.location.href);
  url.hash = `${window.location.hash.slice(0, queryStart)}${query ? `?${query}` : ''}`;
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  return { outcome, reason };
}

export default function TeambitionConnection({
  teamId,
  agents,
  showTaskBrowser = true,
  onStateChange,
}: {
  teamId: string;
  agents: TeambitionAgentOption[];
  showTaskBrowser?: boolean;
  onStateChange?: (state: TeambitionConnectionState) => void;
}) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const w = useCallback((cn: string, en: string) => (zh ? cn : en), [zh]);
  const [status, setStatus] = useState<TeambitionStatus | null>(null);
  const [pending, setPending] = useState<PendingAction>(null);
  const [error, setError] = useState('');
  const [callbackResult, setCallbackResult] = useState<TeambitionCallbackResult | null>(null);
  const [remoteRevokeUnconfirmed, setRemoteRevokeUnconfirmed] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const requestSequence = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);
  const callbackConsumed = useRef(false);

  useEffect(() => {
    onStateChange?.({ status, error });
  }, [error, onStateChange, status]);

  const loadStatus = useCallback(
    async (preserveStatus: boolean) => {
      const sequence = ++requestSequence.current;
      activeRequest.current?.abort();
      const controller = new AbortController();
      activeRequest.current = controller;
      setPending('status');
      setError('');
      if (!preserveStatus) setStatus(null);
      try {
        const result = await teambitionConnectionApi.status(teamId, controller.signal);
        if (sequence === requestSequence.current && !controller.signal.aborted) setStatus(result);
      } catch (requestError) {
        if (sequence === requestSequence.current && !controller.signal.aborted) {
          if (!preserveStatus) setStatus(null);
          setError(errorText(requestError));
        }
      } finally {
        if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
      }
    },
    [teamId],
  );

  useEffect(() => {
    if (!callbackConsumed.current) {
      callbackConsumed.current = true;
      setCallbackResult(consumeCallbackResult());
    }
    void loadStatus(false);
    return () => {
      requestSequence.current += 1;
      activeRequest.current?.abort();
    };
  }, [loadStatus]);

  async function connect() {
    if (pending) return;
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setPending('start');
    setError('');
    setCallbackResult(null);
    setRemoteRevokeUnconfirmed(false);
    try {
      const authorizationUrl = await teambitionConnectionApi.start(teamId, controller.signal);
      if (sequence !== requestSequence.current || controller.signal.aborted) return;
      if (!authorizationUrl) {
        setError(
          w('服务端返回了无效的授权地址。', 'The server returned an invalid authorization URL.'),
        );
        return;
      }
      window.location.assign(authorizationUrl);
    } catch (requestError) {
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setError(errorText(requestError));
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }

  async function disconnect() {
    if (pending) return;
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setPending('disconnect');
    setError('');
    setCallbackResult(null);
    setRemoteRevokeUnconfirmed(false);
    try {
      const result = await teambitionConnectionApi.disconnect(teamId, controller.signal);
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setStatus((current) => ({
          ...result,
          ...(result.default_project_id === undefined && current?.default_project_id !== undefined
            ? { default_project_id: current.default_project_id }
            : {}),
        }));
        setRemoteRevokeUnconfirmed(result.remote_revoked === false);
        setDisconnectOpen(false);
      }
    } catch (requestError) {
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setError(errorText(requestError));
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }

  const defaultProjectId = status?.default_project_id?.trim() || '';
  const legacyNativeTaskSource =
    status?.configured === true && status.default_project_id === undefined;
  const invalidTaskSource =
    status !== null &&
    ((status.default_project_id !== undefined && !defaultProjectId) ||
      (!status.configured && status.default_project_id !== undefined));
  const writeReauthorizationRequired =
    status?.connected === true && status.write_reauthorization_required === true;
  if (
    status?.configured === false &&
    status.default_project_id === undefined &&
    !error &&
    !callbackResult
  ) {
    return null;
  }

  return (
    <section className="_memory-panel-card _memory-workbench-teambition" aria-label="Teambition">
      <div className="_memory-workbench-teambition-summary">
        <Link2 size={18} aria-hidden="true" />
        <div className="_memory-workbench-teambition-name">
          <h2>Teambition</h2>
          <p>{w('个人连接', 'Personal connection')}</p>
        </div>
        {(!status?.configured || !defaultProjectId) && (
          <span
            role="status"
            className={`_memory-workbench-teambition-status${
              status?.connected ? ' is-connected' : ''
            }`}
          >
            {status === null
              ? w('状态未知', 'Status unknown')
              : status.connected
                ? w('本人已授权', 'Personally authorized')
                : w('本人未授权', 'Not personally authorized')}
          </span>
        )}
      </div>
      <div className="_memory-workbench-teambition-actions">
        <Button
          type="text"
          className="_memory-workbench-teambition-refresh"
          disabled={pending !== null}
          onClick={() => {
            setCallbackResult(null);
            void loadStatus(false);
          }}
          title={w('刷新状态', 'Refresh status')}
          aria-label={w('刷新 Teambition 连接状态', 'Refresh Teambition connection status')}
        >
          <RefreshCw size={16} className={pending === 'status' ? 'is-spinning' : undefined} />
        </Button>
        {status?.connected ? (
          <>
            {writeReauthorizationRequired && (
              <Button
                type="primary"
                disabled={pending !== null}
                loading={pending === 'start'}
                onClick={() => void connect()}
              >
                <ExternalLink size={16} /> {w('重新授权', 'Reauthorize')}
              </Button>
            )}
            <Button
              type="error"
              disabled={pending !== null}
              onClick={() => {
                setError('');
                setCallbackResult(null);
                setRemoteRevokeUnconfirmed(false);
                setDisconnectOpen(true);
              }}
            >
              <Unlink size={16} /> {w('断开本人授权', 'Disconnect my authorization')}
            </Button>
          </>
        ) : status !== null ? (
          <Button
            type="primary"
            disabled={pending !== null}
            loading={pending === 'start'}
            onClick={() => void connect()}
          >
            <ExternalLink size={16} /> {w('连接', 'Connect')}
          </Button>
        ) : null}
      </div>
      {status === null && pending === 'status' && !error && (
        <p className="_memory-workbench-teambition-loading" role="status">
          {w('正在确认团队任务入口…', 'Checking the team task source…')}
        </p>
      )}
      {status?.configured && defaultProjectId && (
        <>
          <dl className="_memory-workbench-teambition-scope">
            <div>
              <dt>{w('团队接入状态', 'Team connection')}</dt>
              <dd>{w('已接入 Teambition', 'Connected to Teambition')}</dd>
            </div>
            <div>
              <dt>{w('团队项目', 'Team project')}</dt>
              <dd><code>{defaultProjectId}</code></dd>
            </div>
            <div>
              <dt>{w('本人授权状态', 'My authorization')}</dt>
              <dd data-connected={status.connected}>
                {status.connected ? w('已授权', 'Authorized') : w('未授权', 'Not authorized')}
              </dd>
            </div>
          </dl>
          <p className="_memory-workbench-teambition-scope-note">
            {w(
              '连接或断开只影响你在当前团队的授权，团队项目和原生任务入口保持不变。',
              'Connecting or disconnecting changes only your authorization in this team. The team project and native task entry remain unchanged.',
            )}
          </p>
        </>
      )}
      {(error || callbackResult || remoteRevokeUnconfirmed || writeReauthorizationRequired) && (
        <div className="_memory-workbench-teambition-error">
          {callbackResult?.outcome === 'connected' && (
            <Alert type="success">{w('Teambition 已连接。', 'Teambition connected.')}</Alert>
          )}
          {(callbackResult?.outcome === 'error' || error) && (
            <Alert type="error">
              {callbackResult?.outcome === 'error'
                ? getCallbackErrorMessage(callbackResult.reason, i18n.language)
                : `${error} ${
                    status === null
                      ? w(
                          '原生任务写入暂未开放，请重试。',
                          'Native task writing remains unavailable. Please retry.',
                        )
                      : ''
                  }`}
            </Alert>
          )}
          {remoteRevokeUnconfirmed && (
            <Alert type="warning">
              {w(
                '本地已解除连接，但尚未确认 Teambition 远端授权已撤销。',
                'Disconnected locally, but remote Teambition authorization revocation is unconfirmed.',
              )}
            </Alert>
          )}
          {writeReauthorizationRequired && (
            <Alert type="warning">
              {w(
                '当前为只读个人授权，仍可查看 Teambition 任务。服务已启用写入，需本人重新授权后才能写入。',
                'Your personal authorization is read-only. You can still view Teambition tasks. Writing is enabled for the service and requires you to reauthorize before you can write.',
              )}
            </Alert>
          )}
        </div>
      )}
      {legacyNativeTaskSource && !error && (
        <div className="_memory-workbench-teambition-error">
          <Alert type="info">
            {w(
              '当前旧部署仍使用原生任务。你也可以连接 Teambition，并显式选择有权访问的项目。',
              'This legacy deployment still uses native tasks. You can also connect to Teambition and explicitly select a project you can access.',
            )}
          </Alert>
        </div>
      )}
      {invalidTaskSource && !error && (
        <div className="_memory-workbench-teambition-error">
          <Alert type="error">
            {w(
              '团队任务来源配置无效。本页面已暂停原生任务和 TB 任务操作，请联系管理员修复配置后刷新。',
              'The team task source is invalid. Native and Teambition task actions are paused on this page. Ask an administrator to fix the configuration, then refresh.',
            )}
          </Alert>
        </div>
      )}
      {status?.configured &&
        status.connected &&
        (defaultProjectId || legacyNativeTaskSource) &&
        pending !== 'disconnect' &&
        showTaskBrowser && (
          <TeambitionTaskBrowser
            teamId={teamId}
            agents={agents}
            defaultProjectId={defaultProjectId || undefined}
          />
        )}
      <Modal
        visible={disconnectOpen}
        caption={w('断开本人授权', 'Disconnect my authorization')}
        className="tb-disconnect-modal"
        style={{
          position: 'fixed',
          left: '50%',
          top: '50%',
          transform: 'translate(-50%, -50%)',
          width: 'min(480px, calc(100vw - 32px))',
          height: 'fit-content',
          maxHeight: 'calc(100vh - 32px)',
          overflowY: 'auto',
        }}
        size="100%"
        onClose={() => {
          if (pending !== 'disconnect') setDisconnectOpen(false);
        }}
        disableEscape={pending === 'disconnect'}
      >
        <Modal.Body>
          <div className="tb-disconnect-dialog">
            <Alert type="warning">
              {w(
                '仅断开你在当前团队的 Teambition 授权，团队项目和其他成员授权保持不变。',
                'This disconnects only your Teambition authorization in the current team. The team project and other members’ authorizations remain unchanged.',
              )}
            </Alert>
            <p>
              {w(
                '断开后，你不能读取或写入本团队的 TB 任务，需重新授权。原生任务入口仍隐藏。',
                'After disconnecting, you cannot read or write Teambition tasks in this team until you authorize again. The native task entry remains hidden.',
              )}
            </p>
            {defaultProjectId && (
              <p className="tb-disconnect-project">
                {w('团队项目', 'Team project')} <code>{defaultProjectId}</code>
              </p>
            )}
            {error && <Alert type="error">{error}</Alert>}
          </div>
        </Modal.Body>
        <Modal.Footer>
          <Button
            disabled={pending === 'disconnect'}
            onClick={() => setDisconnectOpen(false)}
          >
            {w('取消', 'Cancel')}
          </Button>
          <Button
            type="error"
            loading={pending === 'disconnect'}
            onClick={() => void disconnect()}
          >
            <Unlink size={15} />
            {w('确认断开本人授权', 'Confirm personal disconnection')}
          </Button>
        </Modal.Footer>
      </Modal>
    </section>
  );
}
