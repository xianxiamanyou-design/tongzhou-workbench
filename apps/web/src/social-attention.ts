import type { SocialConversationView } from '../../../packages/contracts/src/social.js';

export type SocialAttentionState = {
  actorId: string;
  status: 'pending' | 'ready' | 'failed' | 'offline';
  unread?: number;
};

/** Count only the authenticated actor's already permission-filtered conversations. */
export function socialAttentionUnread(actorId: string, conversations: SocialConversationView[]): number {
  if (!Array.isArray(conversations)) throw Error('消息摘要无法核实');
  const ids = new Set<string>();
  let unread = 0;
  for (const conversation of conversations) {
    if (!conversation || typeof conversation.id !== 'string' || ids.has(conversation.id) ||
        conversation.membership?.userId !== actorId || conversation.membership.leftAt ||
        typeof conversation.muted !== 'boolean' || !Number.isSafeInteger(conversation.unread) || conversation.unread < 0)
      throw Error('消息摘要无法核实');
    ids.add(conversation.id);
    if (!conversation.muted) unread += conversation.unread;
    if (!Number.isSafeInteger(unread)) throw Error('消息摘要无法核实');
  }
  return unread;
}

/** One read in flight, a single trailing refresh, and no automatic retry after a failed read. */
export class SocialAttention {
  private retired = false;
  private paused = false;
  private offline = false;
  private dirty = false;
  private inFlight = false;
  private revision = 0;
  private lastStarted = -Infinity;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    readonly actorId: string,
    private load: () => Promise<SocialConversationView[]>,
    private publish: (state: SocialAttentionState) => void,
    private intervalMs = 1000,
    private cancelRead?: () => void,
  ) {}

  refresh() {
    if (this.retired) return;
    this.revision++;
    if (this.paused) return;
    // A permission/membership event retires the old number immediately, including a late response.
    this.publish({ actorId: this.actorId, status: 'pending' });
    this.dirty = true;
    this.schedule();
  }
  retry() {
    if (this.retired) return;
    this.paused = false;
    this.refresh();
  }
  reconnected() {
    if (this.retired) return;
    this.offline = false;
    this.retry();
  }
  disconnected() {
    if (this.retired) return;
    this.revision++;
    this.offline = true;
    this.paused = true;
    this.dirty = false;
    clearTimeout(this.timer); this.timer = undefined;
    this.publish({ actorId: this.actorId, status: 'offline' });
  }
  stop() {
    this.retired = true;
    this.revision++;
    this.dirty = false;
    clearTimeout(this.timer); this.timer = undefined;
    this.cancelRead?.();
  }
  private schedule() {
    if (this.retired || this.paused || this.inFlight || this.timer !== undefined || !this.dirty) return;
    // Do not continually reset the timer when messages arrive: the coalesced read has a finite deadline.
    const delay = Math.max(0, this.lastStarted + this.intervalMs - Date.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.read();
    }, delay);
  }
  private async read() {
    if (this.retired || this.paused || !this.dirty) return;
    this.dirty = false; this.inFlight = true; this.lastStarted = Date.now();
    const revision = this.revision;
    try {
      const conversations = await this.load();
      if (this.retired || this.paused || revision !== this.revision) return;
      const unread = socialAttentionUnread(this.actorId, conversations);
      this.publish(this.offline ? { actorId: this.actorId, status: 'offline' } : { actorId: this.actorId, status: 'ready', unread });
    } catch {
      // A failed/expired read pauses refreshes even if a newer event was coalesced behind it.
      if (this.retired || this.paused) return;
      this.paused = true; this.dirty = false;
      this.publish({ actorId: this.actorId, status: 'failed' });
    } finally {
      this.inFlight = false;
      this.schedule();
    }
  }
}
