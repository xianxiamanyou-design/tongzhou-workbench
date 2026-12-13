import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ConversationItem } from '../../../packages/contracts/src/index.js';
import { validSendId } from './chat-send-state.js';

export const PROJECT_REPLY_PREFIX = 'tongzhou-project-reply:';
const readIdentity = (key: string) => {
  try { const id = sessionStorage.getItem(key); return validSendId(id) ? id : undefined; }
  catch { return undefined; }
};

/** Persist only an identity. Reload the text through the current account's project permissions. */
export function useProjectReplyDraft(
  userId: string,
  projectId: string,
  read: (projectId: string, entryId: string) => Promise<{ items: ConversationItem[] }>,
) {
  const key = `${PROJECT_REPLY_PREFIX}${userId}:${projectId}`;
  const reader = useRef(read); reader.current = read;
  const current = useRef({ key, id: projectId ? readIdentity(key) : undefined });
  const request = useRef(0);
  const [state, setState] = useState<{ key: string; item?: ConversationItem; pending: boolean; loading: boolean }>({ key, pending: !!current.current.id, loading: false });
  const [storageWarning, setStorageWarning] = useState({ key, text: '' });
  useLayoutEffect(() => {
    current.current = { key, id: projectId ? readIdentity(key) : undefined };
    setState({ key, pending: !!current.current.id, loading: false });
    setStorageWarning({ key, text: '' });
    return () => { request.current++; };
  }, [key, projectId]);

  const recheck = async () => {
    const id = current.current.id, generation = ++request.current;
    if (!projectId || current.current.key !== key || !id) return;
    setState({ key, pending: true, loading: true });
    try {
      const result = await reader.current(projectId, id);
      if (generation !== request.current || current.current.key !== key || current.current.id !== id) return;
      const item = result.items.find(item => item.id === id && item.projectId === projectId && (item.kind === 'message' || item.kind === 'answer'));
      setState({ key, item, pending: !item, loading: false });
    } catch {
      if (generation === request.current && current.current.key === key && current.current.id === id)
        setState({ key, pending: true, loading: false });
    }
  };
  useEffect(() => { void recheck(); }, [key]);

  const select = (item?: ConversationItem) => {
    if (item && (item.projectId !== projectId || !validSendId(item.id))) return;
    request.current++;
    current.current = { key, id: item?.id };
    try {
      if (item) sessionStorage.setItem(key, item.id);
      else sessionStorage.removeItem(key);
      setStorageWarning({ key, text: '' });
    } catch {
      setStorageWarning({ key, text: '浏览器无法保存引用变化；当前可继续编辑，刷新后请重新核对引用。' });
    }
    setState({ key, item, pending: false, loading: false });
  };
  return {
    reply: state.key === key ? state.item : undefined,
    pending: state.key === key ? state.pending : !!(projectId && readIdentity(key)),
    loading: state.key === key && state.loading,
    storageWarning: storageWarning.key === key ? storageWarning.text : '',
    select,
    recheck,
  };
}
