import { useEffect, useId, useRef, useState } from 'react';
import { Button, Checkbox, Input, Modal } from 'tea-component';
import { ApiError } from '@/lib/api/base';
import {
  memoryPublicationApi,
  type PublicationAction,
  type PublicationCandidate,
  type PublicationDocument,
  type PublicationHistory,
  type PublicationResult,
} from '@/lib/api/memory-publication';
import '../styles/publication-review.css';

const stateLabels: Record<string, string> = {
  candidate: '待校验候选',
  validated: '已校验 · 可发布',
  published: '已发布',
  rejected: '已拒绝',
  superseded: '已取代',
  withdrawn: '已撤回',
};
const actionLabels: Record<string, string> = {
  stage: '生成候选',
  validate: '校验候选',
  publish: '发布候选',
  reject: '拒绝候选',
  withdraw: '撤回当前发布',
  rollback: '回退到此版本',
  revise: '创建修订候选',
};

function SnapshotDiff({
  before,
  after,
}: {
  before: Record<string, PublicationDocument>;
  after: Record<string, PublicationDocument>;
}) {
  return (
    <>
      {[...new Set([...Object.keys(before), ...Object.keys(after)])].sort().map((key) => (
        <details key={key} open>
          <summary>
            {key} ·{' '}
            {!after[key]
              ? '删除'
              : !before[key]
                ? '新增'
                : before[key].content === after[key].content
                  ? '正文未变'
                  : '修改'}
          </summary>
          <div className="_publication-review-diff">
            <div>
              <h4>回退前 · 当前发布</h4>
              <pre>{before[key]?.content ?? '（无此文档）'}</pre>
            </div>
            <div>
              <h4>回退后 · 目标快照</h4>
              <pre>{after[key]?.content ?? '（删除此文档）'}</pre>
            </div>
          </div>
        </details>
      ))}
    </>
  );
}

function History({ entries }: { entries: PublicationHistory[] }) {
  if (!entries.length) return <p className="_publication-review-hint">暂无审核记录。</p>;
  return (
    <ol className="_publication-review-history">
      {[...entries].reverse().map((entry, i) => (
        <li key={`${entry.revision}-${i}`}>
          <strong>
            版本 {entry.revision} · {actionLabels[entry.action] ?? entry.action}
          </strong>
          <div className="_publication-review-hint">
            {entry.at} {entry.actor_user_id ? `· 审核人 ${entry.actor_user_id}` : ''}
          </div>
          <div>{entry.reason || '未填写说明'}</div>
          {!!entry.evidence_refs?.length && (
            <div className="_publication-review-id">依据：{entry.evidence_refs.join('、')}</div>
          )}
        </li>
      ))}
    </ol>
  );
}

interface PublicationReviewProps {
  teamId: string;
  agentId: string;
  assetId: string;
  onPublished?: () => void;
}

/** The keyed entry unmounts its requests and decisions when the selected asset changes. */
export function PublicationReview(props: PublicationReviewProps) {
  const [visible, setVisible] = useState(false);
  return (
    <>
      <Button onClick={() => setVisible(true)}>候选审核与发布</Button>
      {visible && <PublicationReviewDialog {...props} onClose={() => setVisible(false)} />}
    </>
  );
}

function PublicationReviewDialog({
  teamId,
  agentId,
  assetId,
  onPublished,
  onClose,
}: PublicationReviewProps & { onClose: () => void }) {
  const id = useId();
  const [result, setResult] = useState<PublicationResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<PublicationAction | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [reason, setReason] = useState('');
  const [evidenceRefs, setEvidenceRefs] = useState<string[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string | null>>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const requestSeq = useRef(0);
  const alive = useRef(false);
  const mutationLock = useRef(false);
  const errorRef = useRef<HTMLDivElement>(null);

  function resetDecision() {
    setReason('');
    setEvidenceRefs([]);
    setConfirmed(false);
    setEditing(false);
    setDrafts({});
  }

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      requestSeq.current += 1;
    };
  }, []);

  useEffect(() => {
    const seq = ++requestSeq.current;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setNotice('');
    setResult(null);
    resetDecision();
    void memoryPublicationApi
      .get({ team_id: teamId, agent_id: agentId }, { signal: controller.signal })
      .then((next) => {
        if (!alive.current || requestSeq.current !== seq) return;
        setResult(next);
        setSelectedId((previous) =>
          next.state.candidates.some((c) => c.id === previous)
            ? previous
            : (next.state.candidates.find((c) => c.state === 'candidate' || c.state === 'validated')
                ?.id ??
              next.state.candidates[0]?.id ??
              ''),
        );
        setNeedsRefresh(false);
      })
      .catch((e: unknown) => {
        if (!alive.current || requestSeq.current !== seq || controller.signal.aborted) return;
        setError(e instanceof Error ? e.message : '候选加载失败，请重试。');
      })
      .finally(() => {
        if (alive.current && requestSeq.current === seq) setLoading(false);
      });
    return () => {
      controller.abort();
      requestSeq.current += 1;
    };
  }, [teamId, agentId, refresh]);

  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  const state = result?.state;
  const candidate = state?.candidates.find((item) => item.id === selectedId);
  const activeRelease = state?.releases.find((release) => release.id === state.active_release_id);
  const base = state?.releases.find((release) => release.id === candidate?.base_release_id);
  const canAct = !!result?.can_review && !loading && !pending && !needsRefresh;
  const baseIsCurrent =
    candidate?.base_release_id === state?.active_release_id &&
    (candidate?.base_head_revision === undefined ||
      candidate.base_head_revision === state?.head_revision);
  const candidateHistory =
    candidate?.history ??
    state?.history.filter((entry) => entry.candidate_id === candidate?.id) ??
    [];
  const historicalRelease = [...(state?.releases ?? [])]
    .reverse()
    .find(
      (release) =>
        release.candidate_id === candidate?.id ||
        candidateHistory.some(
          (entry) =>
            entry.release_id === release.id && ['publish', 'rollback'].includes(entry.action),
        ),
    );
  const isActiveCandidate =
    !!candidate &&
    (activeRelease?.candidate_id === candidate.id ||
      candidateHistory.some(
        (entry) =>
          entry.release_id === state?.active_release_id &&
          ['publish', 'rollback'].includes(entry.action),
      ));
  const actions: PublicationAction[] = candidate
    ? [
        ...(candidate.state === 'candidate' && baseIsCurrent ? ['validate' as const] : []),
        ...(candidate.state === 'validated' && baseIsCurrent ? ['publish' as const] : []),
        ...(['candidate', 'validated'].includes(candidate.state) ? ['reject' as const] : []),
        ...(candidate.state === 'published' && isActiveCandidate ? ['withdraw' as const] : []),
        ...(['superseded', 'withdrawn'].includes(candidate.state) && historicalRelease
          ? ['rollback' as const]
          : []),
      ]
    : [];
  const canRevise = !!candidate && ['candidate', 'validated', 'rejected'].includes(candidate.state);
  const requiresConfirmation =
    !!candidate &&
    (candidate.validation.requires_confirmation ||
      !candidate.validation.automatic ||
      actions.includes('rollback'));

  function chooseCandidate(nextId: string) {
    if (mutationLock.current || loading) return;
    setSelectedId(nextId);
    resetDecision();
    setError('');
    setNotice('');
  }

  async function mutate(action: PublicationAction) {
    if (!canAct || !candidate || !state || mutationLock.current) return;
    if (!reason.trim()) {
      setError('请填写审核说明，记录本次决定的理由。');
      return;
    }
    if (['validate', 'rollback'].includes(action) && !evidenceRefs.length) {
      setError('请至少选择一项已核对的来源证据。');
      return;
    }
    if (['validate', 'rollback'].includes(action) && requiresConfirmation && !confirmed) {
      setError('请先核对依据，并明确确认高风险规则或需要人工复核的内容。');
      return;
    }
    mutationLock.current = true;
    setPending(action);
    setError('');
    setNotice('');
    const seq = ++requestSeq.current;
    try {
      const next = await memoryPublicationApi.update({
        team_id: teamId,
        agent_id: agentId,
        expected_revision: state.revision,
        request_id: crypto.randomUUID(),
        candidate_id: candidate.id,
        action,
        reason: reason.trim(),
        evidence_refs: evidenceRefs,
        confirm_high_risk: confirmed,
        ...(action === 'revise' ? { documents: drafts } : {}),
      });
      if (!alive.current || requestSeq.current !== seq) return;
      setResult(next);
      resetDecision();
      if (action === 'revise') {
        const oldIds = new Set(state.candidates.map((item) => item.id));
        const created = next.state.candidates.find((item) => !oldIds.has(item.id));
        if (created) setSelectedId(created.id);
      }
      setNotice(`${actionLabels[action]}已完成，当前版本 ${next.state.revision}。`);
      if (['publish', 'withdraw', 'rollback'].includes(action)) onPublished?.();
    } catch (e) {
      if (!alive.current || requestSeq.current !== seq) return;
      // Every uncertain mutation result requires reconciliation. Never replay an old decision.
      setNeedsRefresh(true);
      resetDecision();
      const conflict =
        e instanceof ApiError &&
        (e.status === 409 || String(e.code) === '409' || /conflict/i.test(String(e.code)));
      setError(
        conflict
          ? '版本已变化（409）。请刷新候选，重新核对证据和差异后再作决定。本次决定不会自动重试。'
          : `${e instanceof Error ? e.message : '操作未完成。'} 请刷新核对实际状态，再重新审核。`,
      );
    } finally {
      if (alive.current && requestSeq.current === seq) {
        mutationLock.current = false;
        setPending(null);
      }
    }
  }

  function beginRevision(item: PublicationCandidate) {
    if (!canAct || mutationLock.current) return;
    setDrafts(
      Object.fromEntries(
        Object.entries(item.documents).map(([key, doc]) => [key, doc?.content ?? null]),
      ),
    );
    setEditing(true);
    setNotice('修订将创建新的候选版本，原候选与审核记录保留。');
  }

  return (
    <Modal
      visible
      caption="候选审核与发布"
      size="xl"
      disableEscape={!!pending}
      onClose={() => {
        if (!mutationLock.current) onClose();
      }}
    >
      <Modal.Body>
        <div className="_publication-review" aria-busy={loading || !!pending}>
          <div className="_publication-review-toolbar">
            <div>
              <p>生成结果先进入候选；校验通过后，由有权限的审核人发布。</p>
              <div className="_publication-review-id">{assetId}</div>
              {state && (
                <div className="_publication-review-hint">
                  版本 {state.revision} · 当前发布 {state.active_release_id ?? '无'}
                </div>
              )}
            </div>
            <Button
              onClick={() => {
                if (!mutationLock.current) setRefresh((n) => n + 1);
              }}
              disabled={!!pending || loading}
              loading={loading}
            >
              {needsRefresh ? '刷新后重新审核' : '刷新候选'}
            </Button>
          </div>
          {error && (
            <div ref={errorRef} role="alert" tabIndex={-1} className="_publication-review-error">
              {error}
            </div>
          )}
          <div role="status" aria-live="polite">
            {loading ? '正在加载候选、证据和版本…' : notice}
          </div>
          {!loading && result && (
            <>
              {!result.can_review && (
                <p className="_publication-review-hint">
                  当前为只读权限，仅展示当前发布版本；原始证据与审核材料仅对审核人可见。
                </p>
              )}
              {!state?.candidates.length ? (
                <p>
                  {result.can_review
                    ? '暂无候选。生成成功的 L2/L3 内容会在此等待审核。'
                    : '暂无当前发布版本。'}
                </p>
              ) : (
                <div className="_publication-review-layout">
                  <aside aria-label="候选版本">
                    <h3>候选版本（{state.candidates.length}）</h3>
                    <ul className="_publication-review-list">
                      {[...state.candidates].reverse().map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            className="_publication-review-candidate"
                            aria-pressed={item.id === selectedId}
                            disabled={!!pending}
                            onClick={() => chooseCandidate(item.id)}
                          >
                            <strong>{stateLabels[item.state] ?? item.state}</strong>
                            <span className="_publication-review-id">{item.id}</span>
                            <span className="_publication-review-hint">
                              {Object.keys(item.documents).length} 份文档 · {item.sources.length}{' '}
                              项证据
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </aside>
                  {candidate && (
                    <div>
                      <section className="_publication-review-section">
                        <h3>校验结果 · {stateLabels[candidate.state] ?? candidate.state}</h3>
                        <p>
                          {candidate.validation.automatic ? '自动检查通过' : '需人工复核'}
                          {candidate.validation.requires_confirmation
                            ? ' · 包含高风险规则，需明确确认'
                            : ''}
                        </p>
                        {!!candidate.validation.hard_failures.length && (
                          <div className="_publication-review-error">
                            阻断项：{candidate.validation.hard_failures.join('、')}
                            。请创建修订候选后重新校验。
                          </div>
                        )}
                        {!!candidate.validation.issues.length && (
                          <p>待核对：{candidate.validation.issues.join('、')}</p>
                        )}
                        {!baseIsCurrent && ['candidate', 'validated'].includes(candidate.state) && (
                          <p className="_publication-review-error">
                            候选依据的发布版本已变化，请创建修订候选后重新校验。
                          </p>
                        )}
                        <details>
                          <summary>
                            逐条主张与校验依据（{candidate.validation.claims.length}）
                          </summary>
                          {candidate.validation.claims.map((claim, i) => (
                            <div key={i}>
                              <p className="_publication-review-id">
                                {claim.key} · 行 {claim.line}
                              </p>
                              <pre>{claim.text}</pre>
                              <p className="_publication-review-hint">
                                来源：{claim.source_ids.join('、') || '无匹配来源'} · 问题：
                                {claim.issues.join('、') || '无'}
                              </p>
                              {!!claim.literals.length && (
                                <p className="_publication-review-hint">
                                  命令 / 数字 / 版本等：{claim.literals.join('、')}
                                </p>
                              )}
                            </div>
                          ))}
                        </details>
                      </section>
                      <section className="_publication-review-section">
                        <h3>来源证据（{candidate.sources.length}）</h3>
                        {!candidate.sources.length && (
                          <p>
                            {result.can_review
                              ? '暂无来源证据，不能据此补写规则或结论。'
                              : '来源证据仅对审核人可见。'}
                          </p>
                        )}
                        {candidate.sources.map((source, i) => (
                          <details key={`${source.id}-${i}`}>
                            <summary>{source.id}</summary>
                            <pre>{source.content || '（来源正文为空）'}</pre>
                            <details>
                              <summary>来源、角色、时间与适用范围</summary>
                              <pre>{JSON.stringify(source.provenance, null, 2)}</pre>
                            </details>
                          </details>
                        ))}
                      </section>
                      <section className="_publication-review-section">
                        <h3>变更对比（只读）</h3>
                        <p className="_publication-review-hint">
                          逐份展示基线正文与候选正文；保留完整条件、例外和来源。
                        </p>
                        {candidate.base_release_id && !base && (
                          <p className="_publication-review-error">
                            基线版本不可用，无法完整核对差异。
                          </p>
                        )}
                        {Object.entries(candidate.documents).map(([key, doc]) => (
                          <details key={key} open>
                            <summary>
                              {key} ·{' '}
                              {doc === null ? '删除' : base?.documents[key] ? '修改' : '新增'}
                            </summary>
                            <div className="_publication-review-diff">
                              <div>
                                <h4>变更前 · 基线</h4>
                                <pre>{base?.documents[key]?.content ?? '（基线无此文档）'}</pre>
                              </div>
                              <div>
                                <h4>变更后 · 候选</h4>
                                <pre>
                                  {doc === null ? '（删除此文档）' : doc.content || '（空文档）'}
                                </pre>
                              </div>
                            </div>
                            {doc && (
                              <details>
                                <summary>候选来源与状态</summary>
                                <pre>{JSON.stringify(doc.provenance, null, 2)}</pre>
                              </details>
                            )}
                          </details>
                        ))}
                      </section>
                      {actions.includes('rollback') && historicalRelease && (
                        <section className="_publication-review-section">
                          <h3>回退影响（只读）</h3>
                          <p>回退将恢复此候选最近一次已发布的完整快照，并生成新的发布记录。</p>
                          <p className="_publication-review-id">目标发布：{historicalRelease.id}</p>
                          <SnapshotDiff
                            before={activeRelease?.documents ?? {}}
                            after={historicalRelease.documents}
                          />
                          <details>
                            <summary>索引对比</summary>
                            <div className="_publication-review-diff">
                              <div>
                                <h4>回退前索引</h4>
                                <pre>{JSON.stringify(activeRelease?.index ?? [], null, 2)}</pre>
                              </div>
                              <div>
                                <h4>回退后索引</h4>
                                <pre>{JSON.stringify(historicalRelease.index, null, 2)}</pre>
                              </div>
                            </div>
                          </details>
                        </section>
                      )}
                      {result.can_review && (
                        <section className="_publication-review-section">
                          <h3>审核决定</h3>
                          <div className="_publication-review-field">
                            <label htmlFor={`${id}-reason`}>审核说明（必填）</label>
                            <Input.TextArea
                              id={`${id}-reason`}
                              size="full"
                              value={reason}
                              onChange={setReason}
                              disabled={!canAct}
                              placeholder="说明校验、发布、拒绝、撤回或修订的依据"
                            />
                          </div>
                          <fieldset className="_publication-review-evidence" disabled={!canAct}>
                            <legend>已核对的来源证据（校验或回退时至少选择一项）</legend>
                            {candidate.sources.map((source, i) => (
                              <label key={`${source.id}-${i}`}>
                                <input
                                  type="checkbox"
                                  checked={evidenceRefs.includes(source.id)}
                                  onChange={(e) =>
                                    setEvidenceRefs((previous) =>
                                      e.target.checked
                                        ? [...new Set([...previous, source.id])]
                                        : previous.filter((ref) => ref !== source.id),
                                    )
                                  }
                                />
                                <span className="_publication-review-id">{source.id}</span>
                              </label>
                            ))}
                            {actions.includes('rollback') && historicalRelease && (
                              <label>
                                <input
                                  type="checkbox"
                                  checked={evidenceRefs.includes(historicalRelease.id)}
                                  onChange={(e) =>
                                    setEvidenceRefs((previous) =>
                                      e.target.checked
                                        ? [...new Set([...previous, historicalRelease.id])]
                                        : previous.filter((ref) => ref !== historicalRelease.id),
                                    )
                                  }
                                />
                                <span className="_publication-review-id">
                                  已核对回退目标快照与索引：{historicalRelease.id}
                                </span>
                              </label>
                            )}
                          </fieldset>
                          {requiresConfirmation && (
                            <p>
                              <Checkbox
                                value={confirmed}
                                onChange={setConfirmed}
                                disabled={!canAct}
                              >
                                我已核对适用范围、授权和来源，明确确认本次规则或版本回退
                              </Checkbox>
                            </p>
                          )}
                          {editing && (
                            <div className="_publication-review-edit">
                              <p>编辑副本并创建新候选；删除项保留为删除。</p>
                              {Object.entries(drafts).map(([key, content], i) => (
                                <div key={key} className="_publication-review-field">
                                  <label htmlFor={`${id}-draft-${i}`}>
                                    {key}
                                    {content === null ? '（删除项）' : ''}
                                  </label>
                                  {content !== null && (
                                    <Input.TextArea
                                      id={`${id}-draft-${i}`}
                                      size="full"
                                      value={content}
                                      disabled={!canAct}
                                      onChange={(value) =>
                                        setDrafts((previous) => ({ ...previous, [key]: value }))
                                      }
                                    />
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                          <div className="_publication-review-actions">
                            {editing ? (
                              <>
                                <Button
                                  type="primary"
                                  disabled={!canAct || !reason.trim()}
                                  loading={pending === 'revise'}
                                  onClick={() => void mutate('revise')}
                                >
                                  创建修订候选
                                </Button>
                                <Button
                                  disabled={!canAct}
                                  onClick={() => {
                                    setEditing(false);
                                    setDrafts({});
                                  }}
                                >
                                  取消修订
                                </Button>
                              </>
                            ) : (
                              <>
                                {actions.map((action) => (
                                  <Button
                                    key={action}
                                    type={
                                      action === 'publish'
                                        ? 'primary'
                                        : action === 'reject' || action === 'withdraw'
                                          ? 'error'
                                          : 'weak'
                                    }
                                    disabled={
                                      !canAct ||
                                      !reason.trim() ||
                                      (['validate', 'rollback'].includes(action) &&
                                        (!!candidate.validation.hard_failures.length ||
                                          !evidenceRefs.length ||
                                          (action === 'validate' &&
                                            !!candidate.base_release_id &&
                                            !base) ||
                                          (requiresConfirmation && !confirmed)))
                                    }
                                    loading={pending === action}
                                    onClick={() => void mutate(action)}
                                  >
                                    {actionLabels[action]}
                                  </Button>
                                ))}
                                {canRevise && (
                                  <Button
                                    disabled={!canAct}
                                    onClick={() => beginRevision(candidate)}
                                  >
                                    修订为新候选
                                  </Button>
                                )}
                              </>
                            )}
                          </div>
                          {!!pending && (
                            <p role="status">
                              正在{actionLabels[pending]}，请等待；本次决定提交期间已锁定操作。
                            </p>
                          )}
                        </section>
                      )}
                      <section className="_publication-review-section">
                        <h3>此候选审核记录</h3>
                        <History
                          entries={
                            candidate.history ??
                            state.history.filter((entry) => entry.candidate_id === candidate.id)
                          }
                        />
                      </section>
                    </div>
                  )}
                </div>
              )}
              {!!state?.releases.length && (
                <details>
                  <summary>已发布版本快照（{state.releases.length}）</summary>
                  {[...state.releases].reverse().map((release) => (
                    <details key={release.id}>
                      <summary>
                        {release.id}
                        {release.id === state.active_release_id ? ' · 当前生效' : ' · 历史版本'}
                      </summary>
                      {Object.entries(release.documents).map(([key, document]) => (
                        <details key={key}>
                          <summary>{key}</summary>
                          <pre>{document.content || '（空文档）'}</pre>
                          <details>
                            <summary>文档来源与状态</summary>
                            <pre>{JSON.stringify(document.provenance, null, 2)}</pre>
                          </details>
                        </details>
                      ))}
                      <details>
                        <summary>此版本索引</summary>
                        <pre>{JSON.stringify(release.index, null, 2)}</pre>
                      </details>
                    </details>
                  ))}
                </details>
              )}
              <details>
                <summary>全部发布与审核记录（{state?.history.length ?? 0}）</summary>
                <History entries={state?.history ?? []} />
              </details>
            </>
          )}
        </div>
      </Modal.Body>
      <Modal.Footer>
        <Button disabled={!!pending} onClick={onClose}>
          关闭
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
