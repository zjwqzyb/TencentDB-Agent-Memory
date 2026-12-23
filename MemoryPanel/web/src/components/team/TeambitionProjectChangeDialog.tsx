import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Form, Input, Modal } from 'tea-component';
import { Check, ExternalLink, FileSearch, X } from 'lucide-react';
import { ApiError } from '@/lib/api/base';
import { getErrorMessage } from '@/lib/error-message';
import {
  teambitionAdminApi,
  type TeambitionCandidate,
} from '@/pages/WorkbenchPage/components/teambition-connection-api';
import {
  teambitionChangeImpactApi,
  type TeambitionChangeTargetPreview,
} from './teambition-change-impact-api';

const TARGET_ERRORS: Record<string, [string, string]> = {
  TB_MANAGEMENT_FORBIDDEN: ['只有有效团队所有者或管理员可以预检目标。', 'Only an active team owner or administrator can verify a target.'],
  TB_NOT_CONFIGURED: ['原关联已不可用，请刷新任务来源。', 'The original association is unavailable. Refresh the task source.'],
  TB_CHANGE_PROJECT_UNCHANGED: ['目标就是当前项目，请选择另一个项目。', 'The target is already the current project. Select another project.'],
  TB_CHANGE_PROJECT_OUT_OF_SCOPE: ['目标项目不在允许范围内，请核对项目 ID。', 'The target is outside the allowed scope. Check the project ID.'],
  TB_CHANGE_PROJECT_AMBIGUOUS: ['目标项目不唯一，请使用精确项目 ID。', 'The target is ambiguous. Use an exact project ID.'],
  TB_CHANGE_PROJECT_CHANGED: ['目标项目已变化，请重新核对后再预检。', 'The target changed. Check it again before verification.'],
  TB_CHANGE_AUTHORIZATION_REQUIRED: ['需要重新授权才能核验目标，原任务来源保持不变。', 'Authorization is required to verify the target. The original task source remains active.'],
  TB_NOT_CONNECTED: ['本人授权不可用，需要通过候选授权核验目标。', 'Your authorization is unavailable. Verify the target through candidate authorization.'],
  TB_CANDIDATE_CHANGED: ['候选已变化，请重新授权和核验。', 'The candidate changed. Authorize and verify it again.'],
  TB_CANDIDATE_NOT_FOUND: ['候选不存在或已过期，请重新授权。', 'The candidate is missing or expired. Authorize again.'],
};

function code(error: unknown): string {
  return error instanceof ApiError ? (error.rawMessage?.trim() ?? '') : '';
}

export default function TeambitionProjectChangeDialog({
  teamId,
  currentProject,
  connected,
  oauthAvailable,
  candidate,
  onCandidateChange,
  onCandidateStarted,
  onPreview,
  onClose,
}: {
  teamId: string;
  currentProject: { id: string; organizationId: string };
  connected: boolean;
  oauthAvailable: boolean;
  candidate: TeambitionCandidate | null;
  onCandidateChange: (candidate: TeambitionCandidate) => void;
  onCandidateStarted: (candidateId: string) => void;
  onPreview: (target: TeambitionChangeTargetPreview) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const w = (cn: string, en: string) => (zh ? cn : en);
  const [targetId, setTargetId] = useState(candidate?.project?.id ?? '');
  const [organizationId, setOrganizationId] = useState(
    candidate?.project?.organization_id ?? candidate?.requested_organization_id ?? '',
  );
  const [target, setTarget] = useState<TeambitionChangeTargetPreview | null>(null);
  const [pending, setPending] = useState<'target' | 'candidate' | null>(null);
  const [needsCandidate, setNeedsCandidate] = useState(false);
  const [error, setError] = useState('');
  const busy = pending !== null;
  const normalizedTargetId = targetId.trim();
  const matchingCandidate = candidate?.project?.id === normalizedTargetId ? candidate : null;
  const confirmedCandidate = matchingCandidate?.status === 'confirmed' ? matchingCandidate : null;
  const crossOrganization =
    !!organizationId.trim() && organizationId.trim() !== currentProject.organizationId;
  const candidateRequired = needsCandidate || crossOrganization || !connected;

  function message(requestError: unknown): string {
    const translated = TARGET_ERRORS[code(requestError)];
    return translated ? translated[zh ? 0 : 1] : getErrorMessage(requestError);
  }

  function editTarget(value: string) {
    setTargetId(value);
    setTarget(null);
    setError('');
    setNeedsCandidate(false);
  }

  function editOrganization(value: string) {
    setOrganizationId(value);
    setTarget(null);
    setError('');
  }

  async function verifyTarget(candidateOverride?: TeambitionCandidate) {
    if (busy || !normalizedTargetId) return;
    const verifiedCandidate = candidateOverride ?? confirmedCandidate;
    if (candidateRequired && !verifiedCandidate) {
      setNeedsCandidate(true);
      setError(w('请先完成候选授权，再用服务端预检核对目标。', 'Complete candidate authorization before server-side target verification.'));
      return;
    }
    setPending('target');
    setError('');
    try {
      const result = await teambitionChangeImpactApi.target(teamId, {
        targetProjectId: normalizedTargetId,
        ...(verifiedCandidate
          ? { candidateId: verifiedCandidate.candidate_id, candidateVersion: verifiedCandidate.version }
          : {}),
      });
      setTarget(result);
      setNeedsCandidate(false);
    } catch (requestError) {
      setTarget(null);
      setError(message(requestError));
      if (['TB_CHANGE_AUTHORIZATION_REQUIRED', 'TB_NOT_CONNECTED'].includes(code(requestError))) {
        setNeedsCandidate(true);
      }
    } finally {
      setPending(null);
    }
  }

  async function startCandidate() {
    if (busy || !normalizedTargetId || !oauthAvailable) return;
    setPending('candidate');
    setError('');
    try {
      const result = await teambitionAdminApi.start(teamId, {
        project: normalizedTargetId,
        organization_id: organizationId.trim() || currentProject.organizationId,
      });
      onCandidateStarted(result.candidate_id);
      window.location.assign(result.authorization_url);
    } catch (requestError) {
      setError(message(requestError));
      setPending(null);
    }
  }

  async function confirmCandidate() {
    if (busy || !matchingCandidate || matchingCandidate.status !== 'validated') return;
    setPending('candidate');
    setError('');
    try {
      const confirmed = await teambitionAdminApi.confirm(teamId, {
        candidate_id: matchingCandidate.candidate_id,
        version: matchingCandidate.version,
      });
      onCandidateChange(confirmed);
      const result = await teambitionChangeImpactApi.target(teamId, {
        targetProjectId: normalizedTargetId,
        candidateId: confirmed.candidate_id,
        candidateVersion: confirmed.version,
      });
      if (confirmed.project) setOrganizationId(confirmed.project.organization_id);
      setTarget(result);
      setNeedsCandidate(false);
    } catch (requestError) {
      setTarget(null);
      setError(message(requestError));
    } finally {
      setPending(null);
    }
  }

  return (
    <Modal
      visible
      caption={w('更换 Teambition 项目', 'Change Teambition project')}
      className="tb-activation-modal tb-change-target-modal"
      style={{
        position: 'fixed', left: '50%', top: '50%', transform: 'translate(-50%, -50%)',
        width: 'min(680px, calc(100vw - 32px))', height: 'fit-content',
        maxHeight: 'calc(100vh - 32px)', overflow: 'visible',
      }}
      size="100%"
      onClose={() => { if (!busy) onClose(); }}
      disableEscape={busy}
    >
      <Modal.Body>
        <div className="tb-activation-content">
          <Alert type="info">
            {w(
              `当前来源 ${currentProject.id} 继续可用。只读预检、候选授权和候选确认都不会改变任务来源。`,
              `The current source ${currentProject.id} remains active. Read-only verification and candidate authorization do not change the task source.`,
            )}
          </Alert>
          {error && <Alert type="error">{error}</Alert>}
          <Form>
            <Form.Item label={w('目标项目 ID', 'Target project ID')} required>
              <Input
                name="teambition-change-target"
                size="full"
                value={targetId}
                disabled={busy}
                onChange={editTarget}
                placeholder={w('输入精确项目 ID', 'Enter an exact project ID')}
              />
            </Form.Item>
            <Form.Item label={w('目标组织 ID', 'Target organization ID')}>
              <Input
                name="teambition-change-organization"
                size="full"
                value={organizationId}
                disabled={busy}
                onChange={editOrganization}
                placeholder={currentProject.organizationId}
              />
            </Form.Item>
          </Form>

          {candidateRequired && !target && (
            <Alert type="warning">
              {w(
                '跨组织或本人授权失效时，需要重新完成只读候选授权。候选凭据不会转为成员授权，原关联保持有效。',
                'Cross-organization changes or expired personal authorization require read-only candidate authorization. Candidate credentials do not become member grants, and the original association remains active.',
              )}
            </Alert>
          )}
          {matchingCandidate && !target && (
            <section className="tb-activation-section" aria-label={w('候选授权状态', 'Candidate authorization status')}>
              <h4>{w('候选授权状态', 'Candidate authorization status')}</h4>
              <p>{t(`team.taskSource.candidate.${matchingCandidate.status}`)}</p>
              {matchingCandidate.failure && <p>{t(`team.taskSource.failure.${matchingCandidate.failure.code}`)}</p>}
            </section>
          )}

          {target && (
            <>
              <Alert type="success">{w('目标已由服务端核验，任务来源尚未变更。', 'The target was verified by the server. The task source is unchanged.')}</Alert>
              <section className="tb-activation-project" aria-label={w('已核验目标项目', 'Verified target project')}>
                <h4>{target.target_project.name}</h4>
                <dl>
                  <div><dt>{w('项目名称', 'Project name')}</dt><dd>{target.target_project.name}</dd></div>
                  <div><dt>{w('项目 ID', 'Project ID')}</dt><dd><code>{target.target_project.id}</code></dd></div>
                  <div><dt>{w('实际组织 ID', 'Actual organization ID')}</dt><dd><code>{target.target_project.organization_id}</code></dd></div>
                  <div><dt>{w('项目前缀', 'Project prefix')}</dt><dd><code>{target.target_project.unique_id_prefix}</code></dd></div>
                  <div>
                    <dt>{w('授权模式', 'Authorization mode')}</dt>
                    <dd>{target.authorization_mode === 'reused_personal_grant' ? w('复用本人有效授权', 'Reuse personal authorization') : w('已确认候选授权', 'Confirmed candidate authorization')}</dd>
                  </div>
                  <div><dt>{w('预检时间', 'Verified at')}</dt><dd>{new Date(target.target_verified_at).toLocaleString(zh ? 'zh-CN' : 'en-US')}</dd></div>
                </dl>
              </section>
            </>
          )}
        </div>
      </Modal.Body>
      <Modal.Footer>
        <Button className="tb-activation-cancel" disabled={busy} onClick={onClose}><X size={15} />{w('取消更换', 'Cancel change')}</Button>
        {!target && candidateRequired && matchingCandidate?.status === 'validated' && (
          <Button className="tb-activation-confirm" type="primary" loading={pending === 'candidate'} onClick={() => void confirmCandidate()}>
            <Check size={15} />{w('确认候选并核验目标', 'Confirm candidate and verify target')}
          </Button>
        )}
        {!target && candidateRequired && matchingCandidate?.status !== 'validated' && !confirmedCandidate && (
          <Button className="tb-activation-confirm" type="primary" disabled={busy || !normalizedTargetId || !oauthAvailable} loading={pending === 'candidate'} onClick={() => void startCandidate()}>
            <ExternalLink size={15} />{w('授权并核验候选', 'Authorize candidate')}
          </Button>
        )}
        {!target && (!candidateRequired || confirmedCandidate) && (
          <Button className="tb-activation-confirm" type="primary" disabled={busy || !normalizedTargetId} loading={pending === 'target'} onClick={() => void verifyTarget()}>
            <Check size={15} />{w('核验目标项目', 'Verify target project')}
          </Button>
        )}
        {target && (
          <Button className="tb-activation-confirm" type="primary" onClick={() => onPreview(target)}>
            <FileSearch size={15} />{w('预览变更影响', 'Preview change impact')}
          </Button>
        )}
      </Modal.Footer>
    </Modal>
  );
}
