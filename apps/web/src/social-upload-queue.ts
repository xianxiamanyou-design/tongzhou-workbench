export interface SocialUploadTask<T> {
  readonly key: string;
  readonly userId: string;
  readonly conversationId: string;
  readonly payload: T;
}
export interface SocialUploadUpdate<R> {
  state: 'queued' | 'uploading' | 'ready' | 'failed';
  progress: number;
  result?: R;
  error?: string;
}
export interface SocialUploadObserver<R> {
  progress(value: number): void;
  ready(result: R): void;
  failed(error: string): void;
}
type Entry<T> = { task: SocialUploadTask<T>; state: 'queued' | 'uploading'; progress: number; abort?: () => void };

/** Only not-yet-started uploads advance automatically. Failed requests need an explicit new attempt. */
export class SocialUploadQueue<T, R> {
  private readonly entries = new Map<string, Entry<T>>();
  private closed = false;
  private draining = false;
  constructor(
    private readonly userId: string,
    private readonly run: (task: SocialUploadTask<T>, observer: SocialUploadObserver<R>) => (() => void),
    private readonly changed: (task: SocialUploadTask<T>, update: SocialUploadUpdate<R>) => void,
  ) {}

  add(task: SocialUploadTask<T>): boolean {
    if (this.closed || !this.userId || task.userId !== this.userId || !task.key || !task.conversationId || this.entries.has(task.key)) return false;
    // A caller cannot redirect an already queued request by mutating its input.
    const entry: Entry<T> = { task: Object.freeze({ ...task }), state: 'queued', progress: 0 };
    this.entries.set(task.key, entry);
    this.changed(entry.task, { state: 'queued', progress: 0 });
    this.drain();
    return true;
  }
  cancel(key: string, error = '上传已取消，可重试或移除。'): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    // Retire the attempt before abort(): onabort and any buffered onload are late results.
    this.entries.delete(key);
    this.changed(entry.task, { state: 'failed', progress: entry.progress, error });
    try { entry.abort?.(); } catch { /* Retired requests are never restarted by a transport failure. */ }
    this.drain();
  }
  stop(): void {
    if (this.closed) return;
    this.closed = true;
    for (const key of this.entries.keys()) this.cancel(key, '上传已暂停，请手动重试或移除。');
  }
  private current(entry: Entry<T>) {
    return !this.closed && this.entries.get(entry.task.key) === entry && entry.state === 'uploading';
  }
  private finish(entry: Entry<T>, update: SocialUploadUpdate<R>) {
    if (!this.current(entry)) return;
    this.entries.delete(entry.task.key);
    this.changed(entry.task, update);
    this.drain();
  }
  private drain() {
    if (this.closed || this.draining) return;
    this.draining = true;
    try {
      while (!this.closed && [...this.entries.values()].filter(entry => entry.state === 'uploading').length < 2) {
        const entry = [...this.entries.values()].find(item => item.state === 'queued');
        if (!entry) break;
        entry.state = 'uploading';
        this.changed(entry.task, { state: 'uploading', progress: 0 });
        if (!this.current(entry)) continue;
        try {
          const abort = this.run(entry.task, {
            progress: value => {
              if (!this.current(entry) || !Number.isFinite(value)) return;
              entry.progress = Math.max(0, Math.min(100, Math.round(value)));
              this.changed(entry.task, { state: 'uploading', progress: entry.progress });
            },
            ready: result => this.finish(entry, { state: 'ready', progress: 100, result }),
            failed: error => this.finish(entry, { state: 'failed', progress: entry.progress, error }),
          });
          if (this.current(entry)) entry.abort = abort;
          else abort();
        } catch {
          this.finish(entry, { state: 'failed', progress: entry.progress, error: '上传结果未确认，请手动重试或移除。' });
        }
      }
    } finally { this.draining = false; }
  }
}
