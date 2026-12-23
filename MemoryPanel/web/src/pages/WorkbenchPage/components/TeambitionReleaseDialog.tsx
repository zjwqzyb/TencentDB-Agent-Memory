import { useTranslation } from 'react-i18next';
import { Alert, Button, Form, Input, Modal } from 'tea-component';
import { UserX } from 'lucide-react';

export default function TeambitionReleaseDialog({
  visible,
  forced,
  claimantName,
  operatorName,
  reason,
  pending,
  error,
  onReasonChange,
  onClose,
  onConfirm,
}: {
  visible: boolean;
  forced: boolean;
  claimantName: string;
  operatorName: string;
  reason: string;
  pending: boolean;
  error: string;
  onReasonChange: (value: string) => void;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const reasonMissing = forced && !reason.trim();
  return (
    <Modal
      visible={visible}
      caption={
        zh
          ? forced
            ? '强制释放领取'
            : '释放我的领取'
          : forced
            ? 'Force release claim'
            : 'Release my claim'
      }
      className="tb-release-modal"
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
      onClose={onClose}
      disableEscape={pending}
    >
      <Modal.Body>
        <div className="tb-release-dialog">
          <Alert type="warning">
            {zh
              ? '只结束 Memhub 当前领取，不完成或取消 TB 任务，历史领取记录保留。'
              : 'This ends only the active Memhub claim. It does not complete or cancel the Teambition task, and claim history is preserved.'}
          </Alert>
          <dl className="tb-release-context">
            <div>
              <dt>{zh ? '当前领取者' : 'Current claimant'}</dt>
              <dd>{claimantName}</dd>
            </div>
            <div>
              <dt>{zh ? '本次操作 Agent' : 'Agent for this operation'}</dt>
              <dd>{operatorName}</dd>
            </div>
          </dl>
          {forced && (
            <Form layout="vertical">
              <Form.Item label={zh ? '强制释放原因' : 'Forced release reason'} required>
                <Input.TextArea
                  size="full"
                  aria-label={zh ? '强制释放原因' : 'Forced release reason'}
                  value={reason}
                  onChange={onReasonChange}
                  disabled={pending}
                  maxLength={500}
                  rows={4}
                  placeholder={
                    zh
                      ? '说明为何需要代替原领取者释放，例如离职、授权失效或交接安排'
                      : 'Explain why this claim must be released for the claimant'
                  }
                />
              </Form.Item>
            </Form>
          )}
          {error && <Alert type="error">{error}</Alert>}
        </div>
      </Modal.Body>
      <Modal.Footer>
        {reasonMissing && (
          <span className="tb-release-disabled-reason">
            {zh ? '请填写强制释放原因' : 'Enter a forced release reason'}
          </span>
        )}
        <Button disabled={pending} onClick={onClose}>
          {zh ? '取消' : 'Cancel'}
        </Button>
        <Button
          type={forced ? 'error' : 'primary'}
          disabled={reasonMissing}
          loading={pending}
          onClick={onConfirm}
        >
          <UserX size={15} />
          {zh
            ? forced
              ? '确认强制释放'
              : '确认释放领取'
            : forced
              ? 'Confirm forced release'
              : 'Confirm release'}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
