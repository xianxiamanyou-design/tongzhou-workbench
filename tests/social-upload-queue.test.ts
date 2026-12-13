import { describe, expect, it } from 'vitest';
import { SocialUploadQueue, type SocialUploadTask, type SocialUploadObserver, type SocialUploadUpdate } from '../apps/web/src/social-upload-queue.js';

function fixture() {
  const attempts: { task: SocialUploadTask<string>; observer: SocialUploadObserver<string>; aborted: boolean }[] = [];
  const updates: { task: SocialUploadTask<string>; update: SocialUploadUpdate<string> }[] = [];
  const queue = new SocialUploadQueue<string, string>('owner', (task, observer) => {
    const attempt = { task, observer, aborted: false }; attempts.push(attempt);
    return () => { attempt.aborted = true; observer.failed('late abort event'); };
  }, (task, update) => updates.push({ task, update }));
  const add = (key: string, conversationId = 'original') => queue.add({ key, userId: 'owner', conversationId, payload: `file-${key}` });
  return { queue, attempts, updates, add };
}

describe('social upload queue boundaries', () => {
  it('five files start in two slots and automatically advance only the not-yet-started files', () => {
    const f = fixture();
    for (const key of ['1', '2', '3', '4', '5']) expect(f.add(key)).toBe(true);
    expect(f.attempts.map(item => item.task.key)).toEqual(['1', '2']);
    expect(f.updates.filter(item => item.update.state === 'queued')).toHaveLength(5);
    f.attempts[0].observer.ready('one');
    expect(f.attempts.map(item => item.task.key)).toEqual(['1', '2', '3']);
    f.attempts[1].observer.ready('two'); f.attempts[2].observer.ready('three');
    f.attempts[3].observer.ready('four'); f.attempts[4].observer.ready('five');
    expect(f.updates.filter(item => item.update.state === 'ready').map(item => item.update.result)).toEqual(['one', 'two', 'three', 'four', 'five']);
    expect(f.attempts).toHaveLength(5);
  });
  it('queued cancel sends nothing; active cancel retires late progress/load before explicit retry in the original conversation', () => {
    const f = fixture(); f.add('a'); f.add('b'); f.add('waiting');
    f.queue.cancel('waiting');
    expect(f.attempts).toHaveLength(2);
    f.queue.cancel('a'); expect(f.attempts[0].aborted).toBe(true);
    expect(f.add('a', 'original')).toBe(true);
    const retried = f.attempts[2]; expect(retried.task.conversationId).toBe('original');
    const count = f.updates.length;
    f.attempts[0].observer.progress(99); f.attempts[0].observer.ready('stale attachment');
    expect(f.updates).toHaveLength(count);
    retried.observer.ready('new attachment');
    expect(f.updates.at(-1)?.update.result).toBe('new attachment');
  });
  it('an unconfirmed request failure never repeats itself when the next queued file starts', () => {
    const f = fixture(); f.add('lost'); f.add('second'); f.add('third');
    f.attempts[0].observer.failed('网络中断，上传结果未确认');
    expect(f.attempts.map(item => item.task.key)).toEqual(['lost', 'second', 'third']);
    f.attempts[1].observer.ready('second'); f.attempts[2].observer.ready('third');
    expect(f.attempts.filter(item => item.task.key === 'lost')).toHaveLength(1);
    expect(f.updates.filter(item => item.task.key === 'lost' && item.update.state === 'failed')).toHaveLength(1);
  });
  it('logout/hide stops active and queued work, cannot enqueue another account, and ignores every old callback', () => {
    const f = fixture(); f.add('one'); f.add('two'); f.add('waiting');
    expect(f.queue.add({ key: 'foreign', userId: 'other', conversationId: 'other-private', payload: 'foreign' })).toBe(false);
    f.queue.stop(); f.queue.stop();
    expect(f.attempts).toHaveLength(2); expect(f.attempts.every(item => item.aborted)).toBe(true);
    expect(f.add('after')).toBe(false);
    expect(f.updates.filter(item => item.update.state === 'failed')).toHaveLength(3);
    const count = f.updates.length;
    for (const attempt of f.attempts) { attempt.observer.ready('old-user-data'); attempt.observer.progress(90); attempt.observer.failed('old error'); }
    expect(f.updates).toHaveLength(count);
  });
  it('queued tasks retain a snapshot of account and conversation even if the caller changes selection', () => {
    const f = fixture(); f.add('one'); f.add('two');
    const mutable = { key: 'waiting', userId: 'owner', conversationId: 'original', payload: 'file' };
    expect(f.queue.add(mutable)).toBe(true);
    mutable.userId = 'other'; mutable.conversationId = 'different-conversation';
    f.attempts[0].observer.ready('done');
    expect(f.attempts[2].task).toMatchObject({ key: 'waiting', userId: 'owner', conversationId: 'original' });
  });
  it('synchronous transport failures finish cleanly and closing inside handoff still aborts the returned transport', () => {
    const results: SocialUploadUpdate<string>[] = [];
    let aborts = 0;
    const failed = new SocialUploadQueue<string, string>('owner', () => { throw Error('cannot create transport'); }, (_task, update) => results.push(update));
    expect(failed.add({ key: 'failure', userId: 'owner', conversationId: 'group', payload: 'file' })).toBe(true);
    expect(results.at(-1)?.state).toBe('failed');
    let closing!: SocialUploadQueue<string, string>;
    closing = new SocialUploadQueue<string, string>('owner', () => { closing.stop(); return () => { aborts++; }; }, () => {});
    closing.add({ key: 'close', userId: 'owner', conversationId: 'group', payload: 'file' });
    expect(aborts).toBe(1);
  });
});
