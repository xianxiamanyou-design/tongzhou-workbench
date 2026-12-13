/** Unconfirmed sends are separate from editable drafts and retain their exact retry identity. */
type SendStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export const PENDING_SEND_PREFIX = 'tongzhou-pending-send:v1:';
export const pendingSendKey = (kind: 'project' | 'work' | 'social', userId: string, scopeId: string) =>
  `${PENDING_SEND_PREFIX}${kind}:${encodeURIComponent(userId)}:${encodeURIComponent(scopeId)}`;

function frozenSnapshot<T>(value: T): T {
  const copy: T = JSON.parse(JSON.stringify(value));
  const freeze = (item: unknown) => {
    if (!item || typeof item !== 'object' || Object.isFrozen(item)) return;
    for (const child of Object.values(item)) freeze(child);
    Object.freeze(item);
  };
  freeze(copy); return copy;
}

export class PendingSendStore<T extends { clientId: string }> {
  private values = new Map<string, T[]>();
  private sending = new Set<string>();
  constructor(private validate: (value: unknown) => value is T, private storage?: SendStorage) {}
  private browserStorage() { return this.storage ?? sessionStorage; }
  read(key: string): T[] {
    if (!this.values.has(key)) {
      let items: T[] = [];
      try {
        const raw = this.browserStorage().getItem(key);
        const saved: unknown = raw && raw.length <= 1_000_000 ? JSON.parse(raw) : [];
        if (Array.isArray(saved) && saved.length <= 50 && saved.every(this.validate)) items = saved;
      } catch { /* Callers require a successful durable write before dispatching. */ }
      this.values.set(key, frozenSnapshot(items));
    }
    return this.values.get(key)!;
  }
  private write(key: string, items: T[]) {
    const snapshot = frozenSnapshot(items);
    try {
      if (snapshot.length) this.browserStorage().setItem(key, JSON.stringify(snapshot));
      else this.browserStorage().removeItem(key);
      // The cache represents durable state only. A failed write must never make
      // a later remember() take the already-persisted fast path.
      this.values.set(key, snapshot);
      return true;
    } catch { return false; }
  }
  remember(key: string, value: T) {
    const snapshot: T = JSON.parse(JSON.stringify(value));
    if (!this.validate(snapshot)) throw Error('发送内容无效，草稿已保留。');
    const items = this.read(key), existing = items.find(item => item.clientId === snapshot.clientId);
    if (existing && JSON.stringify(existing) !== JSON.stringify(snapshot)) throw Error('待核对消息的内容不能改变，请保留原消息并另写草稿。');
    if (existing) return true;
    if (items.length >= 50) throw Error('待核对消息较多，请先处理原消息；当前草稿已保留。');
    return this.write(key, [...items, snapshot]);
  }
  forget(key: string, clientId: string) { return this.write(key, this.read(key).filter(item => item.clientId !== clientId)); }
  acquire(key: string, clientId: string) {
    const identity = `${key}:${clientId}`;
    if (this.sending.has(identity)) return false;
    this.sending.add(identity); return true;
  }
  release(key: string, clientId: string) { this.sending.delete(`${key}:${clientId}`); }
}

export const validSendId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
export function validSendText(value: unknown, limit = 8000): value is string { return typeof value === 'string' && value.length <= limit; }
export function validSendStrings(value: unknown, limit: number): value is string[] { return Array.isArray(value) && value.length <= limit && value.every(id => typeof id === 'string' && id.length > 0 && id.length <= 200); }
export function clearPendingSends(kinds: ('project' | 'work' | 'social')[]) {
  try {
    for (let index = sessionStorage.length - 1; index >= 0; index--) {
      const key = sessionStorage.key(index);
      if (key && kinds.some(kind => key.startsWith(`${PENDING_SEND_PREFIX}${kind}:`))) sessionStorage.removeItem(key);
    }
  } catch { /* Server logout remains authoritative. */ }
}

/** Empty means no saved position; zero is a valid reading position at the beginning. */
export function restoreChatScroll(node: { scrollTop: number; scrollHeight: number; clientHeight: number }, saved: string) {
  const value = saved.trim() === '' ? NaN : Number(saved);
  node.scrollTop = Number.isFinite(value) && value >= 0
    ? Math.min(value, Math.max(0, node.scrollHeight - node.clientHeight))
    : node.scrollHeight;
  return node.scrollHeight - node.scrollTop - node.clientHeight < 48;
}
