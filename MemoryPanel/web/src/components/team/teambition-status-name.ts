export type TeambitionStatusNamesState =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'empty'
  | 'error'
  | 'unauthorized';

export function createStatusDisplayNameForState(
  state: TeambitionStatusNamesState,
  statusNames: Record<string, string>,
  loadingLabel: string,
  unavailableLabel: string,
  statusIds: readonly string[] = [],
): (statusId: string) => string {
  if (state === 'loading') return () => loadingLabel;
  return createStatusDisplayName(statusNames, unavailableLabel, statusIds);
}

export function statusIdTail(statusId: string, peerIds: readonly string[] = []): string {
  const normalized = statusId.trim();
  let length = Math.min(6, normalized.length);
  while (
    length < normalized.length &&
    peerIds.some((peerId) => {
      const peer = peerId.trim();
      return peer !== normalized && peer.slice(-length) === normalized.slice(-length);
    })
  ) {
    length += 1;
  }
  return normalized.slice(-length);
}

export function createStatusDisplayName(
  statusNames: Record<string, string>,
  unavailableLabel: string,
  statusIds: readonly string[] = [],
): (statusId: string) => string {
  const allIds = [...new Set([...Object.keys(statusNames), ...statusIds])];
  const baseName = (statusId: string) => {
    const rawName = Object.prototype.hasOwnProperty.call(statusNames, statusId)
      ? statusNames[statusId]
      : undefined;
    return typeof rawName === 'string' && rawName.trim() ? rawName.trim() : unavailableLabel;
  };

  return (statusId) => {
    const name = baseName(statusId);
    const peers = allIds.filter((otherId) => baseName(otherId) === name);
    if (name !== unavailableLabel && peers.length === 1) return name;
    return `${name} · ${statusIdTail(statusId, peers)}`;
  };
}

export function statusDisplayName(
  statusId: string,
  statusNames: Record<string, string>,
  unavailableLabel: string,
): string {
  return createStatusDisplayName(statusNames, unavailableLabel, [statusId])(statusId);
}
