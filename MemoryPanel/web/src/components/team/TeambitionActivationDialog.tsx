import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Modal } from 'tea-component';
import { Check, RefreshCw, X } from 'lucide-react';
import type { TeambitionActivationPreview } from '@/pages/WorkbenchPage/components/teambition-connection-api';

export default function TeambitionActivationDialog({
  preview,
  pending,
  error,
  onCancel,
  onRefresh,
  onConfirm,
}: {
  preview: TeambitionActivationPreview;
  pending: boolean;
  error: string;
  onCancel: () => void;
  onRefresh: () => void;
  onConfirm: () => void;
}) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const w = (cn: string, en: string) => (zh ? cn : en);
  const bodyRef = useRef<HTMLElement | null>(null);
  const blockers = preview.native_tasks.claimed;
  const blocked = blockers.length > 0;
  const statusEntries = Object.entries(preview.status_map);
  const stageNames = zh
    ? {
        backlog: '待规划',
        todo: '待开发',
        in_progress: '开发中',
        in_review: '待验收',
        done: '已完成',
        cancelled: '已取消',
      }
    : null;

  useEffect(() => {
    if (error) bodyRef.current?.scrollTo({ top: 0 });
  }, [error]);

  return (
    <Modal
      visible
      caption={w('确认首次激活', 'Confirm first activation')}
      className="tb-activation-modal"
      style={{
        position: 'fixed',
        left: '50%',
        top: '50%',
        transform: 'translate(-50%, -50%)',
        width: 'min(720px, calc(100vw - 32px))',
        height: 'fit-content',
        maxHeight: 'calc(100vh - 32px)',
        overflow: 'visible',
      }}
      size="100%"
      onClose={onCancel}
      disableEscape={pending}
    >
      <Modal.Body ref={bodyRef}>
        <div className="tb-activation-content">
          <Alert type="warning">
            {w(
              '激活后原生任务入口隐藏、原生写入被拒绝；历史任务和会话保留，成员仍需分别授权。',
              'Activation hides the native task entry and rejects native writes. Historical tasks and sessions are preserved, and each member still authorizes separately.',
            )}
          </Alert>
          {error && <Alert type="error">{error}</Alert>}

          <section className="tb-activation-project" aria-label={w('激活项目', 'Activation project')}>
            <h4>{preview.project.name || preview.project.id}</h4>
            <dl>
              <div>
                <dt>{w('项目 ID', 'Project ID')}</dt>
                <dd><code>{preview.project.id}</code></dd>
              </div>
              <div>
                <dt>{w('实际组织 ID', 'Actual organization ID')}</dt>
                <dd><code>{preview.project.organization_id}</code></dd>
              </div>
              <div>
                <dt>{w('当前配置版本', 'Current configuration revision')}</dt>
                <dd>{preview.configuration_revision}</dd>
              </div>
            </dl>
          </section>

          <dl className="tb-activation-summary">
            <div>
              <dt>{w('原生任务', 'Native tasks')}</dt>
              <dd>{preview.native_tasks.total}</dd>
            </div>
            <div>
              <dt>{w('历史会话', 'Historical sessions')}</dt>
              <dd>{preview.sessions.total}</dd>
            </div>
            <div>
              <dt>{w('有效领取', 'Active claims')}</dt>
              <dd>{blockers.length}</dd>
            </div>
          </dl>

          <section className="tb-activation-section">
            <h4>{w('切换影响', 'Activation impact')}</h4>
            <ul>
              <li>{w('唯一允许且默认的 TB 项目：', 'Only allowed and default Teambition project: ')}<code>{preview.default_project_id}</code></li>
              <li>{w('原任务和历史关联保留供追溯，不改写历史归属。', 'Original tasks and historical links remain available for traceability without changing their ownership.')}</li>
              <li>{w('候选授权不会转为成员授权，每位成员仍使用本人账号。', 'Candidate authorization is not reused for members. Every member uses their own account.')}</li>
            </ul>
          </section>

          <section className="tb-activation-section">
            <h4>{w('状态映射', 'Status mapping')}</h4>
            {statusEntries.length > 0 ? (
              <ul className="tb-activation-records">
                {statusEntries.map(([statusId, stage]) => (
                  <li key={statusId}><code>{statusId}</code><span>{stageNames?.[stage] ?? stage.replaceAll('_', ' ')}</span></li>
                ))}
              </ul>
            ) : (
              <p>{w('尚未配置共享状态映射，仍可接入；依赖映射的领取和回写将按规则受阻。', 'No shared status mapping is configured. Activation is still allowed, while operations that depend on mapping are blocked as required.')}</p>
            )}
          </section>

          {blocked ? (
            <section className="tb-activation-section tb-activation-blockers">
              <h4>{w('阻止激活的原生领取', 'Native claims blocking activation')}</h4>
              <Alert type="error">{w('必须先完成或释放以下有效领取，管理员确认不能绕过。', 'Complete or release these active claims first. Administrator confirmation cannot bypass them.')}</Alert>
              <ul className="tb-activation-records">
                {blockers.map((task) => (
                  <li key={task.task_id}>
                    <div>
                      <strong>{task.title || task.task_id}</strong>
                      <code>{task.task_id}</code>
                    </div>
                    <span>{task.assignee_agent_id}</span>
                    <span>{stageNames?.[task.stage] ?? task.stage.replaceAll('_', ' ')}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : (
            <Alert type="info">{w('未领取任务与历史绑定不阻止激活。', 'Unclaimed tasks and historical bindings do not block activation.')}</Alert>
          )}

          {preview.native_tasks.unclaimed_bound.length > 0 && (
            <section className="tb-activation-section">
              <h4>{w('保留的历史任务', 'Preserved historical tasks')}</h4>
              <ul className="tb-activation-records">
                {preview.native_tasks.unclaimed_bound.map((task) => (
                  <li key={task.task_id}>
                    <div><strong>{task.title || task.task_id}</strong><code>{task.task_id}</code></div>
                    <span>{task.session_ids.join('、')}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {preview.sessions.items.length > 0 && (
            <section className="tb-activation-section">
              <h4>{w('受影响的历史会话', 'Affected historical sessions')}</h4>
              <ul className="tb-activation-records">
                {preview.sessions.items.map((session) => (
                  <li key={`${session.task_id}-${session.session_id}`}>
                    <code>{session.session_id}</code>
                    <span>{session.task_id} · {session.agent_id}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </Modal.Body>
      <Modal.Footer>
        {blocked && (
          <span className="tb-activation-disabled-reason">
            {w(`请先完成或释放 ${blockers.length} 项有效原生领取`, `Complete or release ${blockers.length} active native claim(s) first`)}
          </span>
        )}
        <Button className="tb-activation-cancel" disabled={pending} onClick={onCancel}><X size={15} />{w('取消激活', 'Cancel activation')}</Button>
        <Button className="tb-activation-refresh" disabled={pending} onClick={onRefresh}><RefreshCw size={15} />{w('重新预览', 'Refresh preview')}</Button>
        <Button className="tb-activation-confirm" type="primary" disabled={blocked} loading={pending} onClick={onConfirm}>
          <Check size={15} />{w('确认激活并切换', 'Confirm activation and switch')}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
