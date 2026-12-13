import { SidebarContent, useWorkspaceSidebar } from './workspace-shell.js';
import { ComposerFrame, ComposerInput } from './composer-ui.js';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, CheckCheck, FileText, MessageCircle, Paperclip, Plus, Search, Send, Settings2, Smile, Users, X } from 'lucide-react';
import QRCode from 'qrcode';
import { api, getCsrf } from './main.js';
import { PendingSendStore, pendingSendKey, validSendId, validSendText, validSendStrings, clearPendingSends } from './chat-send-state.js';
import { ModalPanel } from './layers.js';
import { subscribePageEvents } from './page-events.js';
import { SocialUploadQueue, type SocialUploadTask, type SocialUploadObserver } from './social-upload-queue.js';
import type { SocialProfile, SocialFriends, SocialConversationView, SocialMessageView, SocialMessages, SocialInvitationView, SocialAttachmentView } from '../../../packages/contracts/src/social.js';
import './social-ui.css';

const DRAFT = 'tongzhou-social-draft:';
const SCROLL = 'tongzhou-social-scroll:';
const REPLY = 'tongzhou-social-reply:';
const stored = (key: string) => { try { return sessionStorage.getItem(key) ?? ''; } catch { return ''; } };
const store = (key: string, value: string) => { try { value ? sessionStorage.setItem(key, value) : sessionStorage.removeItem(key); } catch { /* in-memory input remains available */ } };
type ReadingPosition = { scope: string; messageId: string; seq: number; offset: number; top: number };
function storedReadingPosition(key: string): ReadingPosition | number | null {
  const value = stored(key);
  if (!value) return null;
  try {
    const position = JSON.parse(value);
    // Keep the former pixel-only value readable; new values contain no message body.
    if (typeof position === 'number') return Number.isFinite(position) && position >= 0 ? position : null;
    return position && typeof position.scope === 'string' && typeof position.messageId === 'string'
      && Number.isSafeInteger(position.seq) && position.seq > 0 && Number.isFinite(position.offset)
      && Number.isFinite(position.top) && position.top >= 0 ? position : null;
  } catch { return null; }
}
export function clearSocialSessionState() {
  clearPendingSends(['social']);
  try { for (let i = sessionStorage.length - 1; i >= 0; i--) { const key = sessionStorage.key(i); if (key?.startsWith(DRAFT) || key?.startsWith(SCROLL) || key?.startsWith(REPLY)) sessionStorage.removeItem(key); } } catch { /* a browser may disable session storage */ }
}
export type TogetherContext = { userIds: string[]; conversationId?: string; selectedMessages?: SocialMessageView[] };
type Upload = { key: string; userId: string; conversationId: string; file: File; state: 'queued'|'uploading'|'ready'|'failed'; progress: number; attachment?: SocialAttachmentView; error?: string };
type Outgoing = { clientId: string; text: string; replyToId?: string; attachmentIds: string[]; files?: SocialAttachmentView[] };
function validSocialSend(value: unknown): value is Outgoing {
  if (!value || typeof value !== 'object') return false;
  const item = value as Outgoing;
  return validSendId(item.clientId) && validSendText(item.text) && validSendStrings(item.attachmentIds, 5) &&
    (item.replyToId === undefined || validSendId(item.replyToId)) &&
    (item.files === undefined || Array.isArray(item.files) && item.files.length <= 5 && item.files.every(file => typeof file?.id === 'string' && typeof file.name === 'string'));
}
type SocialConfirmation = { kind: 'group'|'profile'; scope: string; epoch: number; revision: number; conversationId?: string; profileId?: string; title: string; message: string; label: string; execute: () => Promise<unknown> };
type FriendListRefresh = { request: number; scope: string; friends: SocialFriends };
const changedConfirmationNotice = '成员或好友状态已变化，请重新打开操作并确认。';
const emptyFriends: SocialFriends = { friends: [], incoming: [], outgoing: [], blocked: [] };
const friendStateScope = (fs: SocialFriends) => JSON.stringify([
  fs.friends.map(person => person.userId).sort(), fs.blocked.map(person => person.userId).sort(),
  fs.incoming.map(request => request.id).sort(), fs.outgoing.map(request => request.id).sort(),
]);
const sizeLabel = (n: number) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;
const when = (date: string) => new Date(date).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const roleName = { owner: '群主', admin: '管理员', member: '成员' };
const socialPath = (id: string) => `/social/conversations/${encodeURIComponent(id)}`;
export const socialError = (error: unknown) => {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /[\u3400-\u9fff]/u.test(message) ? message : '连接暂时未完成，请稍后重试。';
};

function Avatar({ profile, group = false }: { profile?: SocialProfile; group?: boolean }) {
  return <span className={`social-avatar ${group ? 'is-group' : ''}`} aria-hidden="true">{group ? <Users size={21} /> : profile?.nickname.slice(0, 1) || '舟'}</span>;
}
function SocialDialog({ title, close, children, error }: { title: string; close: () => void; children: React.ReactNode; error?: string }) {
  return <ModalPanel label={title} onClose={close} className="social-dialog"><header><h2>{title}</h2><button type="button" className="icon-button" aria-label={`关闭${title}`} onClick={close}><X size={19} /></button></header>{error && <p className="alert" role="alert">{error}</p>}{children}</ModalPanel>;
}
function ProfileQR({ link }: { link: string }) {
  const code = QRCode.create(link, { errorCorrectionLevel: 'M' });
  const dimension = code.modules.size;
  const points: string[] = [];
  for (let y = 0; y < dimension; y++) for (let x = 0; x < dimension; x++) if (code.modules.get(y, x)) points.push(`M${x + 4} ${y + 4}h1v1h-1z`);
  return <svg role="img" aria-label="同舟个人名片二维码" className="social-qr" viewBox={`0 0 ${dimension + 8} ${dimension + 8}`} shapeRendering="crispEdges"><rect width="100%" height="100%" fill="white" /><path d={points.join('')} fill="#182b2b" /></svg>;
}

export function SocialApp({ active=true, user, page, profileId, onOpenProject, onTogetherWork, onOpenMessages, workInbox, accountInvitationEntry, workCardChooser }: {
  active?: boolean; user: { id: string; username: string }; page: 'friends'|'messages'; profileId?: string;
  onOpenProject: (projectId: string, taskId?: string, versionId?: string) => void;
  onTogetherWork: (context: TogetherContext) => void;
  onOpenMessages: () => void;
  workInbox?: React.ReactNode;
  accountInvitationEntry?: React.ReactNode;
  workCardChooser?: (conversationId: string, onClose: () => void) => React.ReactNode;
}) {
  const shellSidebar=useWorkspaceSidebar();
  const [profile, setProfile] = useState<SocialProfile>();
  const [friends, setFriends] = useState<SocialFriends>(emptyFriends);
  const [conversations, setConversations] = useState<SocialConversationView[]>([]);
  const [invitations, setInvitations] = useState<SocialInvitationView[]>([]);
  const [selected, setSelected] = useState('');
  const [conversation, setConversation] = useState<SocialConversationView>();
  const [messages, setMessages] = useState<SocialMessageView[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmation, setConfirmation] = useState<SocialConfirmation>();
  const confirmationRef = useRef<SocialConfirmation | undefined>(undefined);
  const confirmationRevision = useRef(0);
  const confirming = useRef(false);
  const [draft, setDraft] = useState('');
  const [reply, setReplyState] = useState<SocialMessageView>();
  const [replyPending, setReplyPending] = useState(false);
  const [uploadBuckets, setUploadBuckets] = useState<Record<string, Upload[]>>({});
  const [failedByConversation, setFailedByConversation] = useState<Record<string, Outgoing[]>>({});
  const outgoingStore = useRef(new PendingSendStore<Outgoing>(validSocialSend));
  const [selectedMessages, setSelectedMessages] = useState<SocialMessageView[]>([]);
  const [details, setDetails] = useState(false);
  const [mobileList, setMobileList] = useState(true);
  const [search, setSearch] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SocialMessageView[] | undefined>();
  const [peopleSearch, setPeopleSearch] = useState('');
  const [card, setCard] = useState<SocialProfile>();
  const cardRef = useRef<SocialProfile | undefined>(undefined);
  useLayoutEffect(() => { cardRef.current = card; }, [card]);
  const [ownCard, setOwnCard] = useState(false);
  const [editingNickname, setEditingNickname] = useState(false);
  const [nicknameDraft, setNicknameDraft] = useState('');
  const [createGroup, setCreateGroup] = useState(false);
  const [inviteGroup, setInviteGroup] = useState(false);
  const [shareWork, setShareWork] = useState(false);
  const [groupTitle, setGroupTitle] = useState('');
  const [inviteUsers, setInviteUsers] = useState<string[]>([]);
  const selectedRef = useRef('');
  const generation = useRef(0);
  const conversationRequest = useRef(0);
  const searchRequest = useRef(0);
  const sending = useRef(false);
  const feed = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const detailsToggle = useRef<HTMLButtonElement>(null);
  const detailsClose = useRef<HTMLButtonElement>(null);
  const detailsFocus = useRef<{ conversationId: string; epoch: number } | undefined>(undefined);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadBucketsRef = useRef<Record<string, Upload[]>>({});
  const uploadQueue = useRef<SocialUploadQueue<File, SocialAttachmentView> | undefined>(undefined);
  const sessionEpoch = useRef(0);
  useLayoutEffect(() => {
    const intent = detailsFocus.current;
    if (!details || intent?.conversationId !== selected || intent.epoch !== sessionEpoch.current) {
      detailsFocus.current = undefined; return;
    }
    if (detailsClose.current) {
      detailsFocus.current = undefined;
      detailsClose.current.focus({ preventScroll: true });
    }
  }, [details, selected, conversation?.id]);
  function closeDetails() {
    detailsFocus.current = undefined; setDetails(false);
    detailsToggle.current?.focus({ preventScroll: true });
  }
  function toggleDetails() {
    if (details) { closeDetails(); return; }
    if (!conversation) return;
    detailsFocus.current = { conversationId: selected, epoch: sessionEpoch.current }; setDetails(true);
  }
  const groupInvitation = useRef<{ conversationId: string; ids: Map<string, string> } | undefined>(undefined);
  const restoreScroll = useRef<ReadingPosition | number | null>(null);
  const readingPositions = useRef<Record<string, ReadingPosition | number>>({});
  const followBottom = useRef(true);
  const [showLatest, setShowLatest] = useState(false);
  const composing = useRef(false);
  const groupClientId = useRef<string>('');
  const readSeq = useRef<Record<string, number>>({});
  const historyScope = useRef<Record<string, string>>({});
  const listRequest = useRef(0);
  const latestListRefresh = useRef<Promise<FriendListRefresh | undefined> | undefined>(undefined);
  const friendScope = useRef<string | undefined>(undefined);
  const myKey = `${user.id}:${selected}`;
  function setReply(value: SocialMessageView | undefined) {
    setReplyState(value);
    setReplyPending(false);
    const id = selectedRef.current;
    store(REPLY + `${user.id}:${id}`, value ? JSON.stringify({ id: value.id, seq: value.seq, scope: historyScope.current[id] }) : '');
  }
  const uploads = uploadBuckets[selected] ?? [];
  const setUploads = (fn: ((current: Upload[]) => Upload[]) | Upload[], id = selectedRef.current) => {
    const current = uploadBucketsRef.current;
    const next = { ...current, [id]: typeof fn === 'function' ? fn(current[id] ?? []) : fn };
    uploadBucketsRef.current = next; setUploadBuckets(next);
  };
  const failed = failedByConversation[selected] ?? [];
  const setFailed = (fn: (current: Outgoing[]) => Outgoing[], id = selectedRef.current) => {
    const key = pendingSendKey('social', user.id, id), old = outgoingStore.current.read(key), next = fn(old);
    for (const item of old) if (!next.some(candidate => candidate.clientId === item.clientId)) outgoingStore.current.forget(key, item.clientId);
    for (const item of next) outgoingStore.current.remember(key, item);
    setFailedByConversation(current => ({ ...current, [id]: outgoingStore.current.read(key) }));
  };

  async function refreshList(): Promise<FriendListRefresh | undefined> {
    const request = ++listRequest.current, epoch = sessionEpoch.current;
    const refresh = (async () => {
      const [me, fs, cs, invites] = await Promise.all([
        api<SocialProfile>('/social/profile'), api<SocialFriends>('/social/friends'),
        api<SocialConversationView[]>('/social/conversations'), api<SocialInvitationView[]>('/social/invitations'),
      ]);
      if (epoch !== sessionEpoch.current) return;
      // An event may overtake an action's read. Await its accepted result without
      // fetching again or turning a successful action into a missing notice.
      if (request !== listRequest.current) return latestListRefresh.current;
      const scope = friendStateScope(fs);
      if (friendScope.current !== undefined && friendScope.current !== scope) setNotice(current => current === changedConfirmationNotice ? current : '');
      friendScope.current = scope;
      setProfile(me); setFriends(fs); setConversations(cs); setInvitations(invites);
      return { request, scope, friends: fs };
    })();
    latestListRefresh.current = refresh;
    return refresh;
  }
  async function refreshConversation(id: string, replace = false) {
    if (!id) return;
    const currentGeneration = generation.current;
    const request = ++conversationRequest.current;
    const stillCurrent = () => selectedRef.current === id && currentGeneration === generation.current && request === conversationRequest.current;
    const position = restoreScroll.current;
    const replaceHistory = replace || position !== null;
    try {
      let [info, history] = await Promise.all([api<SocialConversationView>(socialPath(id)), api<SocialMessages>(`${socialPath(id)}/messages?limit=50`)]);
      if (!stillCurrent()) return;
      let scope = `${info.membership.id}:${info.membership.history}:${info.membership.joinedSeq}:${info.membership.leftAt ?? ''}`;
      if (replaceHistory && position && typeof position !== 'number') {
        if (position.scope === scope) {
          // Re-read older pages through current permissions rather than retaining their bodies.
          let paged = false;
          while (history.hasMore && history.items.length && history.items[0].seq > position.seq) {
            const earlier = await api<SocialMessages>(`${socialPath(id)}/messages?before=${history.items[0].seq}&limit=100`);
            if (!stillCurrent()) return;
            paged = true;
            if (!earlier.items.length || earlier.items.at(-1)!.seq >= history.items[0].seq) break;
            history = { items: [...earlier.items, ...history.items], hasMore: earlier.hasMore };
          }
          if (paged) {
            const latestInfo = await api<SocialConversationView>(socialPath(id));
            if (!stillCurrent()) return;
            const latestScope = `${latestInfo.membership.id}:${latestInfo.membership.history}:${latestInfo.membership.joinedSeq}:${latestInfo.membership.leftAt ?? ''}`;
            info = latestInfo;
            if (latestScope !== scope) {
              // A grant or membership changed during paging. Discard the entire restored range.
              history = await api<SocialMessages>(`${socialPath(id)}/messages?limit=50`);
              if (!stillCurrent()) return;
            }
            scope = latestScope;
          }
        }
        if (position.scope !== scope || !history.items.some(message => message.id === position.messageId && message.seq === position.seq)) {
          restoreScroll.current = null; followBottom.current = true;
          delete readingPositions.current[id]; store(SCROLL + `${user.id}:${id}`, '');
        }
      }
      // Retain only reply identity locally; re-read its body through current message permissions.
      const replyKey = REPLY + `${user.id}:${id}`, replyMarker = stored(replyKey);
      let restoredReply: SocialMessageView | undefined;
      let replyLookupFailed = false;
      if (replyMarker) {
        let saved: any;
        try { saved = JSON.parse(replyMarker); } catch { /* Invalid local identity is not a network failure. */ }
        if (saved && typeof saved === 'object') {
          if (info.canSend && saved.scope === scope && typeof saved.id === 'string' && Number.isSafeInteger(saved.seq) && saved.seq > 0 && saved.seq < Number.MAX_SAFE_INTEGER) {
            restoredReply = history.items.find(message => message.id === saved.id && message.seq === saved.seq);
            if (!restoredReply) {
              let range: SocialMessages | undefined, freshInfo: SocialConversationView | undefined;
              try {
                range = await api<SocialMessages>(`${socialPath(id)}/messages?before=${saved.seq + 1}&limit=1`);
                if (!stillCurrent()) return;
                freshInfo = await api<SocialConversationView>(socialPath(id));
                if (!stillCurrent()) return;
              } catch { replyLookupFailed = true; }
              if (range && freshInfo) {
                const freshScope = `${freshInfo.membership.id}:${freshInfo.membership.history}:${freshInfo.membership.joinedSeq}:${freshInfo.membership.leftAt ?? ''}`;
                if (freshScope === scope && freshInfo.canSend) restoredReply = range.items.find(message => message.id === saved.id && message.seq === saved.seq);
                else {
                  info = freshInfo; scope = freshScope;
                  // If permissions changed, a failed replacement read must take
                  // the outer error path, never render the previous history.
                  history = await api<SocialMessages>(`${socialPath(id)}/messages?limit=50`);
                  if (!stillCurrent()) return;
                }
              }
            }
          }
        }
        if (!stillCurrent()) return;
      }
      setConversation(info);
      const changedScope = historyScope.current[id] !== scope;
      historyScope.current[id] = scope;
      if (stored(replyKey) === replyMarker) {
        setReplyPending(replyLookupFailed);
        if (replyMarker && !restoredReply && !replyLookupFailed) { store(replyKey, ''); setNotice('原引用当前不可读取，已取消引用；正文草稿保留。'); }
        setReplyState(restoredReply);
      } else if (changedScope) {
        // A user can cancel/change the reply while a read is pending. Do not resurrect it.
        try { if (JSON.parse(stored(replyKey)).scope !== scope) { store(replyKey, ''); setReplyState(undefined); setReplyPending(false); } }
        catch { setReplyState(undefined); setReplyPending(false); }
      }
      setMessages(current => replaceHistory || changedScope ? history.items : [...current.filter(m => m.seq < (history.items[0]?.seq ?? Infinity) && (info.kind !== 'group' || info.membership.history === 'all' || m.seq > info.membership.joinedSeq)), ...history.items]);
      if (changedScope) {
        searchRequest.current++; setSearching(false); setSearch(''); setResults(undefined);
        setSelectedMessages([]); setShareWork(false); setHasMore(history.hasMore);
        if (!replaceHistory) { delete readingPositions.current[id]; store(SCROLL + `${user.id}:${id}`, ''); followBottom.current = true; }
      }
      if (replaceHistory) setHasMore(history.hasMore);
    } catch (e: any) {
      if (selectedRef.current === id && currentGeneration === generation.current && request === conversationRequest.current) {
        delete historyScope.current[id];
        searchRequest.current++; setSearching(false); setSearch(''); setConversation(undefined); setMessages([]); setResults(undefined);
        // A transport error (including page reload aborts) cannot revoke a saved reply ID.
        // Hide its body now; the next successful read must verify scope and permissions again.
        setReplyState(undefined); setReplyPending(!!stored(REPLY + `${user.id}:${id}`)); setSelectedMessages([]); setShareWork(false); setDetails(false); setHasMore(false);
        setError(socialError(e));
      }
    }
  }
  async function act(fn: () => Promise<unknown>, message?: string, stillTrue?: (fs: SocialFriends) => boolean) {
    if (busy) return;
    const epoch = sessionEpoch.current, currentGeneration = generation.current;
    const id = selectedRef.current, profileId = cardRef.current?.tongzhouId;
    setBusy(true); setError(''); setNotice('');
    try {
      await fn();
      await refreshList();
      await refreshConversation(selectedRef.current);
      const list = await latestListRefresh.current;
      if (list && epoch === sessionEpoch.current && currentGeneration === generation.current &&
        id === selectedRef.current && profileId === cardRef.current?.tongzhouId &&
        list.request === listRequest.current && list.scope === friendScope.current &&
        message !== undefined && (!stillTrue || stillTrue(list.friends))) setNotice(message);
    }
    catch (e: any) {
      if (epoch === sessionEpoch.current && currentGeneration === generation.current &&
        id === selectedRef.current && profileId === cardRef.current?.tongzhouId) setError(socialError(e));
    }
    finally { setBusy(false); }
  }
  function confirmationScope(kind: SocialConfirmation['kind'], info = conversation, fs = friends, person = card) {
    return kind === 'group'
      ? JSON.stringify([user.id, selected, info?.id, info?.title, info?.ownerId, info?.dissolvedAt,
        info?.membership.id, info?.membership.role, info?.membership.history,
        info?.members.map(m => [m.id, m.userId, m.role, m.history, m.profile.nickname])])
      : JSON.stringify([user.id, person?.userId, person?.nickname, fs.friends.some(p => p.userId === person?.userId),
        fs.blocked.some(p => p.userId === person?.userId), fs.incoming.find(r => r.fromUserId === person?.userId)?.id,
        fs.outgoing.find(r => r.toUserId === person?.userId)?.id]);
  }
  function closeConfirmation() { confirmationRef.current = undefined; setConfirmation(undefined); }
  function invalidateConfirmation() {
    confirmationRevision.current++;
    if (confirmationRef.current) { closeConfirmation(); setNotice(changedConfirmationNotice); }
  }
  function askConfirmation(kind: SocialConfirmation['kind'], title: string, message: string, execute: () => Promise<unknown>) {
    if (busy || confirming.current) return;
    const pending = { kind, title, message, label: `确认${title}`, execute, scope: confirmationScope(kind), epoch: sessionEpoch.current,
      revision: confirmationRevision.current, conversationId: kind === 'group' ? selected : undefined, profileId: kind === 'profile' ? card?.tongzhouId : undefined };
    confirmationRef.current = pending; setConfirmation(pending);
  }
  async function confirmAction() {
    const pending = confirmationRef.current;
    if (!pending || busy || confirming.current) return;
    closeConfirmation();
    if (pending.epoch !== sessionEpoch.current || pending.scope !== confirmationScope(pending.kind)) {
      setError(changedConfirmationNotice); return;
    }
    confirming.current = true;
    try { await act(async () => {
      const freshScope = pending.kind === 'group'
        ? confirmationScope('group', await api<SocialConversationView>(socialPath(pending.conversationId!)))
        : await Promise.all([api<SocialFriends>('/social/friends'), api<SocialProfile>(`/social/profiles/${encodeURIComponent(pending.profileId!)}`)])
          .then(([fs, person]) => confirmationScope('profile', undefined, fs, person));
      if (pending.epoch !== sessionEpoch.current || pending.revision !== confirmationRevision.current ||
        (pending.kind === 'group' && pending.conversationId !== selectedRef.current) ||
        (pending.kind === 'profile' && pending.profileId !== cardRef.current?.tongzhouId) || pending.scope !== freshScope)
        throw Error(changedConfirmationNotice);
      await pending.execute();
    }); } finally { confirming.current = false; }
  }
  useEffect(() => {
    if (confirmation && (confirmation.epoch !== sessionEpoch.current || confirmation.scope !== confirmationScope(confirmation.kind))) {
      invalidateConfirmation();
    }
  }, [confirmation, conversation, friends, card, selected, user.id]);
  useEffect(() => {
    let active = true;
    sessionEpoch.current++;
    const queue = new SocialUploadQueue<File, SocialAttachmentView>(user.id, runUpload, (task, update) => {
      if (task.userId !== user.id) return;
      setUploads(items => items.map(item => item.key === task.key && item.userId === task.userId ? { ...item, state: update.state, progress: update.progress, error: update.error, attachment: update.result } : item), task.conversationId);
    });
    uploadQueue.current = queue;
    void refreshList().catch(e => active && setError(socialError(e))).finally(() => active && setLoading(false));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onEvent = () => {
      invalidateConfirmation();
      // Read receipts also refresh this stream. Keep the user's pending search;
      // it rechecks current membership before rendering. Scope changes, failed
      // refreshes, a new query or a different conversation still invalidate it.
      conversationRequest.current++;
      clearTimeout(timer);
      timer = setTimeout(() => { if (active) void refreshList().then(() => refreshConversation(selectedRef.current)).catch(e => setError(socialError(e))); }, 100);
    };
    const unsubscribe = subscribePageEvents('/api/social/events', {
      onRefresh: onEvent,
      onOpen: onEvent,
      onError: () => { if (active) setNotice('消息连接暂时中断，恢复后会更新；不会重复发送。'); },
    });
    return () => {
      active = false; unsubscribe(); clearTimeout(timer); sessionEpoch.current++;
      queue.stop(); if (uploadQueue.current === queue) uploadQueue.current = undefined;
      groupInvitation.current = undefined; setInviteGroup(false);
    };
  }, [user.id]);
  useEffect(() => {
    if (!profileId) return;
    let active = true;
    void api<SocialProfile>(`/social/profiles/${encodeURIComponent(profileId)}`).then(value => active && setCard(value)).catch(e => active && setError(socialError(e)));
    return () => { active = false; };
  }, [profileId, user.id]);
  useEffect(() => {
    selectedRef.current = selected; generation.current++; searchRequest.current++;
    if (groupInvitation.current && groupInvitation.current.conversationId !== selected) { groupInvitation.current = undefined; setInviteGroup(false); setInviteUsers([]); }
    setConversation(undefined); setMessages([]); setResults(undefined); setSearch(''); setReplyState(undefined); setSelectedMessages([]); setShareWork(false);
    setReplyPending(!!stored(REPLY + myKey));
    setSearching(false); composing.current = false; followBottom.current = true; setShowLatest(false);
    setDraft(stored(DRAFT + myKey)); restoreScroll.current = readingPositions.current[selected] ?? storedReadingPosition(SCROLL + myKey);
    setFailedByConversation(current => ({ ...current, [selected]: outgoingStore.current.read(pendingSendKey('social', user.id, selected)) }));
    if (!selected) return;
    setDetailLoading(true);
    void refreshConversation(selected, true).finally(() => selectedRef.current === selected && setDetailLoading(false));
  }, [selected, user.id]);
  useLayoutEffect(() => {
    if (!feed.current || !messages.length || detailLoading) return;
    if (restoreScroll.current !== null) {
      const position = restoreScroll.current;
      if (typeof position === 'number') feed.current.scrollTop = position;
      else {
        const anchor = Array.from(feed.current.querySelectorAll<HTMLElement>('[data-message-id]')).find(element => element.dataset.messageId === position.messageId);
        if (anchor) feed.current.scrollTop += anchor.getBoundingClientRect().top - feed.current.getBoundingClientRect().top - position.offset;
        else feed.current.scrollTop = feed.current.scrollHeight;
      }
      restoreScroll.current = null;
    }
    else if (followBottom.current) feed.current.scrollTop = feed.current.scrollHeight;
    followBottom.current = feed.current.scrollHeight - feed.current.scrollTop - feed.current.clientHeight < 100;
    setShowLatest(!followBottom.current);
  }, [messages, myKey, detailLoading]);
  useEffect(() => {
    if (page !== 'messages' || !conversation || !messages.length) return;
    const seq = messages.at(-1)!.seq;
    if ((readSeq.current[selected] ?? 0) >= seq) return;
    const id = selected, currentGeneration = generation.current, epoch = sessionEpoch.current;
    const stillCurrent = () => selectedRef.current === id && generation.current === currentGeneration && sessionEpoch.current === epoch;
    readSeq.current[id] = seq;
    void api(`${socialPath(id)}/read`, { seq }).then(() => { if (stillCurrent()) return refreshList(); }).catch(e => {
      readSeq.current[id] = 0;
      if (stillCurrent()) setError(socialError(e));
    });
  }, [messages, conversation?.id, page]);
  function saveReadingPosition() {
    const element = feed.current;
    if (!element || !conversation || conversation.id !== selectedRef.current || selected !== selectedRef.current || detailLoading || results || !messages.length || restoreScroll.current !== null) return;
    const bounds = element.getBoundingClientRect();
    const anchor = Array.from(element.querySelectorAll<HTMLElement>('[data-message-id]')).find(item => {
      const rect = item.getBoundingClientRect(); return rect.bottom > bounds.top && rect.top < bounds.bottom;
    });
    const message = messages.find(item => item.id === anchor?.dataset.messageId);
    const position = anchor && message ? { scope: historyScope.current[selected], messageId: message.id, seq: message.seq, offset: anchor.getBoundingClientRect().top - bounds.top, top: element.scrollTop } : element.scrollTop;
    readingPositions.current[selected] = position;
    store(SCROLL + myKey, JSON.stringify(position));
    followBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 100;
    setShowLatest(!followBottom.current);
  }
  function openConversation(id: string) {
    shellSidebar?.close();
    saveReadingPosition();
    // An operation may refresh immediately, before React commits the new selection.
    // Retire errors from the previous conversation without hiding a new read failure.
    if (id !== selectedRef.current) { setError(''); setNotice(''); setDetailLoading(true); }
    selectedRef.current = id;
    setSelected(id); setMobileList(false); setDetails(false);
  }
  function showCreateGroup() { groupInvitation.current = undefined; groupClientId.current = crypto.randomUUID(); setInviteGroup(false); setInviteUsers([]); setGroupTitle(''); setCreateGroup(true); }
  function showInviteGroup() { groupInvitation.current = { conversationId: selectedRef.current, ids: new Map() }; setCreateGroup(false); setInviteUsers([]); setInviteGroup(true); }
  function closeGroupDialog() { groupInvitation.current = undefined; setCreateGroup(false); setInviteGroup(false); setInviteUsers([]); }
  const eligibleInvitees = friends.friends.filter(person => createGroup || (conversation && groupInvitation.current?.conversationId === conversation.id && !conversation.members.some(member => member.userId === person.userId)));
  useEffect(() => {
    if (!createGroup && !inviteGroup) return;
    const eligible = new Set(eligibleInvitees.map(person => person.userId));
    for (const id of groupInvitation.current?.ids.keys() ?? []) if (!eligible.has(id)) groupInvitation.current?.ids.delete(id);
    setInviteUsers(current => {
      const next = current.filter(id => eligible.has(id));
      return next.length === current.length ? current : next;
    });
  }, [friends, conversation, createGroup, inviteGroup]);
  async function direct(target: SocialProfile) {
    await act(async () => { const result = await api<SocialConversationView>('/social/conversations', { kind: 'direct', userId: target.userId, clientId: crypto.randomUUID() }); openConversation(result.id); onOpenMessages(); setCard(undefined); });
  }
  const friend = (id: string) => friends.friends.some(f => f.userId === id);
  const outgoing = (id: string) => friends.outgoing.find(r => r.toUserId === id);
  const incoming = (id: string) => friends.incoming.find(r => r.fromUserId === id);
  const blocked = (id: string) => friends.blocked.some(f => f.userId === id);
  async function findPerson(event: React.FormEvent) {
    event.preventDefault();
    await act(async () => {
      const id = peopleSearch.trim();
      if (!/^TZ[0-9A-F]{12}$/i.test(id)) throw Error('请输入朋友的完整同舟号（TZ 开头），昵称和登录用户名不能用于搜索。也可以打开朋友分享的名片链接。');
      setCard(await api<SocialProfile>(`/social/profiles/${encodeURIComponent(id)}`));
    });
  }
  async function older() {
    const id = selected, before = messages[0]?.seq;
    if (!before || busy) return;
    const currentGeneration = generation.current, epoch = sessionEpoch.current, scope = historyScope.current[id];
    const stillSelected = () => selectedRef.current === id && generation.current === currentGeneration && sessionEpoch.current === epoch;
    setBusy(true); setError('');
    try {
      const history = await api<SocialMessages>(`${socialPath(id)}/messages?before=${before}&limit=50`);
      if (!stillSelected()) return;
      // Refresh events also include our own read receipts. Recheck the current
      // permission scope instead of silently losing a valid paging click. An
      // event arriving during this check still invalidates that check's result.
      for (let check = 0; check < 3; check++) {
        const request = conversationRequest.current;
        const info = await api<SocialConversationView>(socialPath(id));
        if (!stillSelected()) return;
        if (request !== conversationRequest.current) continue;
        const latestScope = `${info.membership.id}:${info.membership.history}:${info.membership.joinedSeq}:${info.membership.leftAt ?? ''}`;
        if (scope !== latestScope || scope !== historyScope.current[id]) {
          await refreshConversation(id, true);
          return;
        }
        const oldHeight = feed.current?.scrollHeight ?? 0, oldTop = feed.current?.scrollTop ?? 0;
        followBottom.current = false; setConversation(info);
        setMessages(current => {
          const present = new Set(current.map(message => message.id));
          return [...history.items.filter(message => !present.has(message.id)), ...current];
        });
        setHasMore(history.hasMore);
        requestAnimationFrame(() => { if (feed.current && stillSelected()) feed.current.scrollTop = oldTop + feed.current.scrollHeight - oldHeight; });
        return;
      }
      throw Error('聊天正在更新，请再点一次“查看更早消息”。');
    } catch (e) {
      if (stillSelected()) {
        // A rejected current membership also clears previously displayed pages.
        await refreshConversation(id, true);
        if (stillSelected()) setError(socialError(e));
      }
    }
    finally { setBusy(false); }
  }
  async function searchMessages(event: React.FormEvent) {
    event.preventDefault();
    const id = selected, currentGeneration = generation.current, epoch = sessionEpoch.current;
    const scope = historyScope.current[id], request = ++searchRequest.current;
    const stillCurrent = () => id === selectedRef.current && generation.current === currentGeneration &&
      sessionEpoch.current === epoch && request === searchRequest.current;
    setSearching(true); setError('');
    try {
      const result = await api<SocialMessages>(`${socialPath(id)}/messages?q=${encodeURIComponent(search.trim())}&limit=100`);
      if (!stillCurrent()) return;
      // A disconnected event stream cannot report revocation. Check current
      // membership before displaying bodies obtained under the earlier scope.
      for (let check = 0; check < 3; check++) {
        const refresh = conversationRequest.current;
        const info = await api<SocialConversationView>(socialPath(id));
        if (!stillCurrent()) return;
        if (refresh !== conversationRequest.current) continue;
        const latestScope = `${info.membership.id}:${info.membership.history}:${info.membership.joinedSeq}:${info.membership.leftAt ?? ''}`;
        if (scope !== latestScope || scope !== historyScope.current[id]) {
          await refreshConversation(id, true);
          return;
        }
        setConversation(info); setResults(result.items);
        return;
      }
      throw Error('聊天正在更新，请重新搜索。');
    } catch (e) {
      if (stillCurrent()) {
        await refreshConversation(id, true);
        if (stillCurrent()) setError(socialError(e));
      }
    }
    finally { if (request === searchRequest.current) setSearching(false); }
  }
  function runUpload(task: SocialUploadTask<File>, observer: SocialUploadObserver<SocialAttachmentView>) {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api' + socialPath(task.conversationId) + '/attachments'); xhr.setRequestHeader('X-Relay-CSRF', getCsrf());
    xhr.upload.onprogress = event => event.lengthComputable && observer.progress(event.loaded * 100 / event.total);
    xhr.onload = () => {
      let result: any; try { result = JSON.parse(xhr.responseText); } catch { result = { error: '上传响应无法识别，请重试。' }; }
      if (xhr.status >= 200 && xhr.status < 300 && result && typeof result.id === 'string' && /^[0-9a-f-]{36}$/i.test(result.id) && result.name === task.payload.name.normalize('NFC') && result.size === task.payload.size && result.downloadUrl === `/api/social/attachments/${result.id}/download`) observer.ready(result);
      else observer.failed(socialError(result?.error ?? '上传结果未确认，请手动重试或移除。'));
    };
    xhr.onerror = () => observer.failed('网络中断，上传结果未确认；请手动重试或移除。');
    xhr.onabort = () => observer.failed('上传已取消，可重试或移除。');
    const form = new FormData(); form.append('file', task.payload); xhr.send(form);
    return () => xhr.abort();
  }
  function startUpload(file: File, key: string = crypto.randomUUID(), conversationId = selectedRef.current, userId = user.id) {
    if (!uploadQueue.current || userId !== user.id || !conversationId) { setError('当前上传已暂停，请重新打开对话后重试。'); return; }
    setUploads(items => [...items.filter(item => item.key !== key), { key, userId, conversationId, file, state: 'queued', progress: 0 }], conversationId);
    if (!uploadQueue.current.add({ key, userId, conversationId, payload: file })) setUploads(items => items.map(item => item.key === key ? { ...item, state: 'failed', error: '上传未开始，请手动重试或移除。' } : item), conversationId);
  }
  function cancelUpload(upload: Upload) { if (upload.userId === user.id) uploadQueue.current?.cancel(upload.key); }
  function removeUpload(upload: Upload) {
    if (upload.userId !== user.id) return;
    cancelUpload(upload);
    if (upload.attachment) void api(`/social/attachments/${upload.attachment.id}/cancel`, {}).catch(e => setError(socialError(e)));
    setUploads(items => items.filter(item => item.key !== upload.key), upload.conversationId);
  }
  function addFiles(files: FileList | File[]) {
    if (busy || !conversation?.canSend) return;
    const next = Array.from(files), pending = uploadBucketsRef.current[selectedRef.current] ?? [];
    if (pending.length + next.length > 5) { setError('每条消息最多添加 5 个文件。'); return; }
    if (pending.reduce((n, u) => n + u.file.size, 0) + next.reduce((n, f) => n + f.size, 0) > 50 * 1048576) { setError('每条消息文件总计不能超过 50 MB。'); return; }
    setError(''); next.forEach(file => startUpload(file));
  }
  async function inviteSelectedFriends() {
    const context = groupInvitation.current, epoch = sessionEpoch.current;
    if (!context || context.conversationId !== selectedRef.current) throw Error('当前群聊已变化，请重新打开邀请。');
    const stillCurrent = () => context === groupInvitation.current && epoch === sessionEpoch.current && !!uploadQueue.current && context.conversationId === selectedRef.current;
    const [latest, latestFriends] = await Promise.all([api<SocialConversationView>(socialPath(context.conversationId)), api<SocialFriends>('/social/friends')]);
    if (!stillCurrent()) return false;
    const eligible = new Set(latestFriends.friends.filter(person => !latest.members.some(member => member.userId === person.userId)).map(person => person.userId));
    const targets = inviteUsers.filter(id => eligible.has(id));
    setInviteUsers(current => current.filter(id => eligible.has(id)));
    if (!targets.length) throw Error('选中的好友已入群或无法邀请，请重新选择。');
    for (const targetUserId of targets) {
      if (!stillCurrent()) return false;
      const clientId = context.ids.get(targetUserId) ?? crypto.randomUUID(); context.ids.set(targetUserId, clientId);
      await api(`${socialPath(context.conversationId)}/invitations`, { targetUserId, clientId });
      if (!stillCurrent()) return false;
      setInviteUsers(current => current.filter(id => id !== targetUserId));
    }
    if (!stillCurrent()) return false;
    groupInvitation.current = undefined; setInviteGroup(false); return true;
  }
  async function submitGroup() {
    const epoch = sessionEpoch.current;
    await act(async () => {
      if (createGroup) {
        const eligible = new Set(eligibleInvitees.map(person => person.userId));
        const inviteeIds = inviteUsers.filter(id => eligible.has(id));
        const info = await api<SocialConversationView>('/social/conversations', { kind: 'group', title: groupTitle.trim(), inviteeIds, clientId: groupClientId.current });
        if (epoch !== sessionEpoch.current || !uploadQueue.current) return;
        openConversation(info.id); closeGroupDialog(); setNotice(inviteeIds.length ? '邀请已发出，朋友点击接受后加入。' : '群聊已创建，可在详情中邀请好友。');
      } else if (await inviteSelectedFriends()) setNotice('邀请已发出，朋友点击接受后加入。');
    });
  }
  async function send(payload?: Outgoing) {
    if (busy || sending.current || !conversation?.canSend) return;
    if (!payload && replyPending) { setError('请先重新核对引用，或取消引用后发送；正文草稿已保留。'); return; }
    const next = payload ?? { clientId: crypto.randomUUID(), text: draft.trim(), replyToId: reply?.id, attachmentIds: uploads.flatMap(u => u.attachment ? [u.attachment.id] : []), files: uploads.flatMap(u => u.attachment ? [u.attachment] : []) };
    if (!next.text && !next.attachmentIds.length) return;
    if (!payload && uploads.some(u => u.state !== 'ready')) { setError('请等待文件上传完成，或移除失败的文件。'); return; }
    const id = selected, epoch = sessionEpoch.current, key = pendingSendKey('social', user.id, selected);
    try {
      if (!outgoingStore.current.remember(key, next)) { outgoingStore.current.forget(key, next.clientId); setError('浏览器暂时无法保存待核对消息，原草稿已保留。请恢复本地存储后再发送。'); return; }
    } catch (cause) { setError(socialError(cause)); return; }
    if (!outgoingStore.current.acquire(key, next.clientId)) return;
    sending.current = true; setBusy(true); setError('');
    setFailedByConversation(current => ({ ...current, [id]: outgoingStore.current.read(key) }));
    if (!payload) {
      // The exact outgoing payload is durable before its editable draft is cleared.
      store(DRAFT + `${user.id}:${id}`, ''); store(REPLY + `${user.id}:${id}`, ''); setUploads([], id);
      setDraft(''); setReply(undefined);
    }
    let confirmed = false;
    try {
      const { files: _files, ...body } = outgoingStore.current.read(key).find(item => item.clientId === next.clientId)!;
      await api<SocialMessageView>(`${socialPath(id)}/messages`, body);
      if (epoch !== sessionEpoch.current) return;
      confirmed = true;
      setFailed(current => current.filter(item => item.clientId !== next.clientId), id);
      if (id !== selectedRef.current) { await refreshList(); return; }
      followBottom.current = true;
      await refreshConversation(id); await refreshList();
      requestAnimationFrame(() => { if (epoch !== sessionEpoch.current || id !== selectedRef.current) return; if (feed.current) feed.current.scrollTop = feed.current.scrollHeight; input.current?.focus(); });
    } catch (e: any) {
      if (epoch === sessionEpoch.current && id === selectedRef.current) setError(confirmed ? `消息已保存，页面刷新未完成：${socialError(e)}` : socialError(e));
    } finally { outgoingStore.current.release(key, next.clientId); sending.current = false; setBusy(false); }
  }
  function showOwnCard() { setEditingNickname(false); setNicknameDraft(profile?.nickname ?? ''); setOwnCard(true); }
  async function saveNickname(event: React.FormEvent) {
    event.preventDefault();
    const nickname = nicknameDraft.trim().normalize('NFC');
    if (!nickname || Array.from(nickname).length > 32) { setError('聊天昵称需为 1–32 个字。'); return; }
    if (/[\p{Cc}\p{Cf}]/u.test(nickname)) { setError('聊天昵称不能包含换行或不可见字符。'); return; }
    await act(async () => { const value = await api<SocialProfile>('/social/profile', { nickname: nicknameDraft }); setProfile(value); setEditingNickname(false); }, '昵称已更新，同舟号保持不变。');
  }
  const member = conversation?.membership;
  const canManage = conversation?.kind === 'group' && (member?.role === 'owner' || member?.role === 'admin') && !conversation.dissolvedAt;
  const visibleMessages = results ?? messages;
  const cardLink = profile ? `${window.location.origin}${window.location.pathname}#people/${encodeURIComponent(profile.tongzhouId)}` : '';
  const peers = conversation?.members.filter(m => !m.leftAt && m.userId !== user.id).map(m => m.userId) ?? [];
  const receivedInvitations = invitations.filter(item => item.toUserId === user.id);
  const sentInvitations = invitations.filter(item => item.fromUserId === user.id && item.conversationId === selected);
  const allBusy = busy || detailLoading;

  function renderMessage(message: SocialMessageView) {
    const mine = message.author.userId === user.id;
    return <article className={`social-message ${mine ? 'mine' : ''}`} key={message.id} data-message-id={message.id}>
      <button className="social-avatar-button" aria-label={`查看${message.author.nickname}的名片`} onClick={() => setCard(message.author)}><Avatar profile={message.author} /></button>
      <div className="social-message-content"><div className="social-message-meta"><strong>{message.author.nickname}</strong><time dateTime={message.createdAt}>{when(message.createdAt)}</time></div>
        {message.reply && <blockquote className="social-reply">{message.reply.hidden ? '引用的消息当前不可查看' : <><strong>{message.reply.author?.nickname}</strong> {message.reply.text}</>}</blockquote>}
        {message.text && <p className="social-message-text">{message.text}</p>}
        {!!message.attachments.length && <div className="social-message-files">{message.attachments.map(attachment => <a key={attachment.id} className={`social-file ${attachment.thumbnailUrl ? 'image' : ''}`} href={attachment.downloadUrl} download={attachment.name}>
          {attachment.thumbnailUrl ? <img src={attachment.thumbnailUrl} alt={attachment.name} loading="lazy" /> : <FileText size={19} />}<span>{attachment.name}<small>{sizeLabel(attachment.size)} · 下载</small></span>
        </a>)}</div>}
        {message.workCard && <button className="social-work-card" onClick={() => onOpenProject(message.workCard!.projectId, message.workCard!.taskId, message.workCard!.versionId)}><FileText size={19} /><span><small>{message.workCard.kind === 'version' ? '固定成果' : message.workCard.kind === 'task' ? '工作事项' : '共享项目'}</small><strong>{message.workCard.title}</strong></span><span>打开 →</span></button>}
        <div className="social-message-actions"><button type="button" disabled={!conversation?.canSend} onClick={() => { setReply(message); input.current?.focus(); }}>引用回复</button><label><input type="checkbox" aria-label={`选择${message.author.nickname}的消息`} checked={selectedMessages.some(item => item.id === message.id)} onChange={event => setSelectedMessages(current => event.target.checked ? [...current.filter(item => item.id !== message.id), message] : current.filter(item => item.id !== message.id))} />选择</label></div>
      </div>
    </article>;
  }
  return <main className={`social-layout ${page === 'messages' && details && conversation ? 'with-details' : ''} ${mobileList ? 'show-list' : 'show-chat'}`} aria-label={page === 'friends' ? '好友' : '消息'}>
    <SidebarContent active={active}><aside className="social-list-pane"><header><div><p className="social-eyebrow">同舟 · 人与人的连接</p><h1>{page === 'friends' ? '好友' : '消息'}</h1></div><button className="icon-button" aria-label="查看我的名片" onClick={showOwnCard}><Avatar profile={profile} /></button></header>
      {(error || notice) && (page === 'friends' || mobileList) && <div className={`social-banner social-list-banner ${error ? 'error' : ''}`} role={error ? 'alert' : 'status'}><span>{error || notice}</span><button className="icon-button" aria-label="关闭列表提示" onClick={() => { setError(''); setNotice(''); }}><X size={15} /></button></div>}
      {page === 'friends' ? <><form className="social-person-search" onSubmit={findPerson}><label htmlFor="social-person-id">搜索准确同舟号</label><div><input id="social-person-id" value={peopleSearch} onChange={event => setPeopleSearch(event.target.value)} placeholder="输入朋友的同舟号" required /><button disabled={busy} aria-label="搜索同舟号"><Search size={17} /></button></div></form>
        <div className="social-list-scroller">
          {accountInvitationEntry}{workInbox}
          <section><h2>好友 <span>{friends.friends.length}</span></h2>{friends.friends.map(person => <button key={person.id} className="social-person-row" onClick={() => setCard(person)}><Avatar profile={person} /><span><strong>{person.nickname}</strong><small>{person.tongzhouId}</small></span><MessageCircle size={16} /></button>)}{!friends.friends.length && <p className="social-list-empty">添加朋友后，可以聊天，也可以一起工作。</p>}</section>
          <section><h2>收到的申请 <span>{friends.incoming.length}</span></h2>{friends.incoming.map(request => <div key={request.id} className="social-request"><button className="social-person-row" onClick={() => setCard(request.from)}><Avatar profile={request.from} /><span><strong>{request.from.nickname}</strong><small>想添加你为好友</small></span></button><div className="social-row-actions"><button disabled={busy} onClick={() => void act(() => api(`/social/friend-requests/${request.id}/reject`, {}))}>拒绝</button><button className="primary" disabled={busy} onClick={() => void act(() => api(`/social/friend-requests/${request.id}/accept`, {}), '已成为好友，可以开始聊天。', fs => fs.friends.some(person => person.userId === request.fromUserId))}>接受</button></div></div>)}</section>
          <section><h2>已发出的申请 <span>{friends.outgoing.length}</span></h2>{friends.outgoing.map(request => <div key={request.id} className="social-request"><button className="social-person-row" onClick={() => setCard(request.to)}><Avatar profile={request.to} /><span><strong>{request.to.nickname}</strong><small>等待对方接受</small></span></button><button disabled={busy} onClick={() => void act(() => api(`/social/friend-requests/${request.id}/cancel`, {}))}>取消申请</button></div>)}</section>
          {!!friends.blocked.length && <section><h2>已拉黑</h2>{friends.blocked.map(person => <div key={person.id} className="social-request"><span>{person.nickname}</span><button disabled={busy} onClick={() => void act(() => api(`/social/blocks/${person.userId}/remove`, {}))}>解除拉黑</button></div>)}</section>}
        </div>
      </> : <><button className="social-create-group" onClick={showCreateGroup}><Plus size={17} />新建群聊</button><div className="social-list-scroller">
        {!!receivedInvitations.length && <section><h2>群聊邀请 <span>{receivedInvitations.length}</span></h2>{receivedInvitations.map(invitation => <div key={invitation.id} className="social-request"><strong>{invitation.title}</strong><small>{invitation.from.nickname}邀请你加入</small><div className="social-row-actions"><button disabled={busy} onClick={() => void act(() => api(`/social/invitations/${invitation.id}/reject`, {}))}>拒绝</button><button className="primary" disabled={busy} onClick={() => void act(async () => { const info = await api<SocialInvitationView>(`/social/invitations/${invitation.id}/accept`, {}); openConversation(info.conversationId); })}>接受邀请</button></div></div>)}</section>}
        {conversations.map(info => <button className={`social-conversation-row ${selected === info.id ? 'selected' : ''}`} key={info.id} onClick={() => openConversation(info.id)} aria-pressed={selected === info.id}><Avatar profile={info.members.find(m => m.userId !== user.id)?.profile} group={info.kind === 'group'} /><span><strong>{info.title}</strong><small>{info.dissolvedAt ? '群聊已解散，保留可查看的记录' : info.lastMessage?.text || (info.lastMessage?.attachments.length ? '[文件]' : '还没有消息')}</small></span><span className="social-conversation-flags">{info.muted && <small title="新消息不计入顶部提醒">免打扰</small>}{info.unread > 0 && (info.muted ? <small className="social-unread-muted" aria-label={`${info.unread}条未读，免打扰`}>{info.unread > 99 ? '99+' : info.unread}</small> : <b aria-label={`${info.unread}条未读`}>{info.unread > 99 ? '99+' : info.unread}</b>)}</span></button>)}
        {!loading && !conversations.length && <p className="social-list-empty">从好友名片开始聊天，或建立一个小群。</p>}
      </div></>}
      <footer><CheckCheck size={15} /><span>普通聊天不会调用 AI</span></footer>
    </aside></SidebarContent>
    <section className="social-chat-pane" aria-label="社交对话">
      {(error || notice) && page !== 'friends' && <div className={`social-banner social-chat-banner ${error ? 'error' : ''}`} role={error ? 'alert' : 'status'}><span>{error || notice}</span><button className="icon-button" aria-label="关闭消息提示" onClick={() => { setError(''); setNotice(''); }}><X size={15} /></button></div>}
      {loading ? <div className="social-empty"><MessageCircle size={38} /><h2>正在读取好友和消息…</h2></div> : page === 'friends' ? <div className="social-empty"><Users size={40} /><h2>找到朋友，开始一段共同的旅程</h2><p>使用同舟号或分享自己的名片。成为好友后，可以直接聊天，再决定一起做什么。</p><button className="primary" onClick={showOwnCard}>分享我的名片</button></div> : !selected ? <div className="social-empty"><MessageCircle size={40} /><h2>从一句话开始</h2><p>选择左侧对话，或者从好友名片发起聊天。需要一起做事时，再点击“一起工作”。</p><button onClick={showCreateGroup}>建立群聊</button></div> : !conversation && !detailLoading ? <div className="social-empty"><MessageCircle size={40} /><h2>暂时无法打开对话</h2><p>请从左侧选择其他对话，或稍后重试。重新打开时会核对你当前的访问权限。</p><button disabled={busy} onClick={() => { const id = selected; setDetailLoading(true); void refreshConversation(id, true).finally(() => selectedRef.current === id && setDetailLoading(false)); }}>重新打开对话</button></div> : <>
        <header className="social-chat-header"><button className="icon-button social-mobile-back" aria-label="返回消息列表" onClick={() => {setMobileList(true);shellSidebar?.open();}}><ArrowLeft size={19} /></button><div><h2>{conversation?.title || '正在打开对话…'}</h2><p>{conversation?.kind === 'group' ? `${conversation.members.length}位成员 · ${conversation.dissolvedAt ? '已解散' : member?.history === 'all' ? '可查看全部历史' : '当前只查看加入后的消息'}` : '好友之间的独立对话'}</p></div><div className="social-header-actions"><button disabled={!conversation || conversation.dissolvedAt !== undefined} onClick={() => onTogetherWork({ userIds: peers, conversationId: selected, selectedMessages })}><Users size={16} />一起工作</button><button ref={detailsToggle} className="icon-button" aria-label={details ? '收起会话详情' : '展开会话详情'} aria-expanded={details} onClick={toggleDetails}><Settings2 size={18} /></button></div></header>
        <form className="social-chat-search" onSubmit={searchMessages}><Search size={16} /><input aria-label="搜索当前对话" value={search} onChange={event => { searchRequest.current++; setSearching(false); setSearch(event.target.value); if (!event.target.value) setResults(undefined); }} placeholder="搜索你有权查看的消息" /><button disabled={searching || !conversation || !search.trim()}>搜索</button>{results && <button type="button" onClick={() => { searchRequest.current++; setSearching(false); setSearch(''); setResults(undefined); }}>返回对话</button>}{conversation?.canSend && workCardChooser && <button type="button" onClick={() => setShareWork(true)}>分享工作</button>}</form>
        <div ref={feed} className="social-message-feed" aria-label="对话消息" onWheel={event => { if (event.deltaY < 0) followBottom.current = false; }} onScroll={saveReadingPosition}>
          {detailLoading && <p className="social-history-note">正在读取消息…</p>}{hasMore && !results && <button className="social-load-more" disabled={allBusy} onClick={() => void older()}>查看更早消息</button>}
          {conversation?.kind === 'group' && member?.history !== 'all' && <p className="social-history-note">仅显示本次加入后的消息。需要旧消息时，可在会话详情中申请。</p>}
          {results && <p className="social-history-note">找到 {results.length} 条消息{results.length === 100 ? '，请缩小关键词范围' : ''}</p>}
          {visibleMessages.map(renderMessage)}{!detailLoading && !visibleMessages.length && <p className="social-history-note">{results ? '没有找到匹配的消息。' : conversation?.dissolvedAt ? '群聊已解散，当前没有可查看的记录。' : '还没有可查看的消息，打个招呼吧。'}</p>}
          {failed.map(payload => <div className="social-failed-message" key={payload.clientId}><p>{payload.text || '[文件消息]'}</p>{payload.files?.map(file => <p className="social-failed-file" key={file.id}><FileText size={13} />{file.name}</p>)}<span>发送未确认</span><button disabled={busy || !conversation?.canSend} onClick={() => void send(payload)}>重新发送</button><button disabled={busy} onClick={() => { payload.files?.forEach(file => void api(`/social/attachments/${file.id}/cancel`, {}).catch(e => setError(socialError(e)))); setFailed(items => items.filter(item => item.clientId !== payload.clientId)); }}>放弃发送</button><small>重试会先核对原消息，避免重复。</small></div>)}
        </div>
        {showLatest && !results && <button type="button" className="social-jump-latest" onClick={() => { if (!feed.current) return; followBottom.current = true; feed.current.scrollTop = feed.current.scrollHeight; setShowLatest(false); saveReadingPosition(); }}>回到最新消息</button>}
        {!!selectedMessages.length && <div className="social-selection-bar"><span>已选 {selectedMessages.length} 条消息</span><button onClick={() => onTogetherWork({ userIds: peers, conversationId: selected, selectedMessages })}>整理到工作项目</button><button onClick={() => setSelectedMessages([])}>取消选择</button></div>}
        <ComposerFrame entry={conversation?.kind==='group'?'group':'direct'} className="social-composer" onSubmit={event => { event.preventDefault(); void send(); }} onDragOver={event => { event.preventDefault(); }} onDrop={event => { event.preventDefault(); addFiles(event.dataTransfer.files); }}>
          {replyPending && <div className="social-reply-pending" role="status"><span>引用暂时无法核对，正文草稿已保留；核对后再发送。</span><button type="button" disabled={busy} onClick={() => void refreshConversation(selected)}>重新核对引用</button><button type="button" aria-label="取消引用回复" onClick={() => setReply(undefined)}>取消引用</button></div>}
          {reply && <div className="social-composer-reply"><span>回复 {reply.author.nickname}：{reply.text.slice(0, 100) || '[文件]'}</span><button type="button" className="icon-button" aria-label="取消引用回复" onClick={() => { setReply(undefined); input.current?.focus({ preventScroll: true }); }}><X size={15} /></button></div>}
          {!!uploads.length && <div className="social-upload-list">{uploads.map(upload => <div className="social-upload" key={upload.key}>
            {upload.attachment?.thumbnailUrl ? <img className="social-upload-preview" src={upload.attachment.thumbnailUrl} alt={upload.file.name} /> : <FileText size={16} />}
            <span>{upload.file.name}<small>{upload.state === 'ready' ? `${sizeLabel(upload.file.size)} · 待发送，仅你可见` : upload.state === 'failed' ? upload.error : upload.state === 'queued' ? '等待上传' : `上传中 ${upload.progress}%`}</small></span>
            {upload.state === 'uploading' && <progress value={upload.progress} max={100} aria-label={`${upload.file.name}上传进度`} />}
            {(upload.state === 'queued' || upload.state === 'uploading') && <button type="button" disabled={busy} onClick={() => cancelUpload(upload)}>取消</button>}
            {upload.state === 'failed' && <button type="button" disabled={busy || !conversation?.canSend} onClick={() => startUpload(upload.file, upload.key, upload.conversationId, upload.userId)}>重试</button>}
            <button className="icon-button" type="button" disabled={busy} aria-label={`移除${upload.file.name}`} onClick={() => removeUpload(upload)}><X size={15} /></button>
          </div>)}</div>}
          <ComposerInput ref={input} aria-label="社交聊天消息" value={draft} maxLength={8000} disabled={busy || !conversation?.canSend} placeholder={!conversation?.canSend ? conversation?.dissolvedAt ? '群聊已解散，可继续查看原有记录' : '当前不能发送消息；成为好友后可以继续聊天' : '写一句话…  Enter 发送，Shift + Enter 换行'} onChange={event => { setDraft(event.target.value); store(DRAFT + myKey, event.target.value); }} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !composing.current && event.keyCode !== 229) { event.preventDefault(); void send(); } }} />
          <div className="social-composer-toolbar"><div><button type="button" className="icon-button" aria-label="添加聊天文件" disabled={busy || !conversation?.canSend} onClick={() => fileInput.current?.click()}><Paperclip size={19} /></button><input className="social-hidden-file" ref={fileInput} type="file" multiple accept=".png,.jpg,.jpeg,.webp,.txt,.md,.csv,.pdf,.docx,.xlsx,.pptx,.zip" onChange={event => { if (event.target.files) addFiles(event.target.files); event.target.value = ''; }} /><button type="button" className="icon-button" aria-label="插入表情" disabled={busy || !conversation?.canSend} onClick={() => { const next = draft + ' 😊'; setDraft(next); store(DRAFT + myKey, next); input.current?.focus(); }}><Smile size={19} /></button><small>也可拖入图片或文件</small></div><button className="primary" type="submit" disabled={busy || replyPending || !conversation?.canSend || (!draft.trim() && !uploads.some(u => u.state === 'ready')) || uploads.some(u => u.state !== 'ready')}><Send size={15} />{busy ? '发送中…' : '发送'}</button></div>
        </ComposerFrame>
      </>}
    </section>
    {page === 'messages' && details && conversation && <aside className="social-detail-pane" aria-label="会话详情" onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); closeDetails(); } }}><header><h2>会话详情</h2><button ref={detailsClose} className="icon-button" aria-label="收起会话详情" onClick={closeDetails}><X size={18} /></button></header><label className="social-preference"><input type="checkbox" checked={conversation.muted} disabled={busy} onChange={event => { const muted = event.target.checked; setConversation(current => current ? { ...current, muted } : current); void act(async () => { try { await api(`${socialPath(selected)}/preferences`, { muted }); } catch (error) { setConversation(current => current ? { ...current, muted: !muted } : current); throw error; } }); }} />会话免打扰</label><p className="muted">消息和未读数仍保留；免打扰后不显示醒目圆点，也不计入顶部“消息”提醒。</p>
      {conversation.kind === 'group' && <><h3>成员 · {conversation.members.length}</h3><div className="social-members">{conversation.members.map(item => <div className="social-member" key={item.id}><button className="social-person-row" onClick={() => setCard(item.profile)}><Avatar profile={item.profile} /><span><strong>{item.profile.nickname}</strong><small>{roleName[item.role]} · {item.history === 'all' ? '全部历史' : '加入后历史'}</small></span></button>{canManage && item.userId !== user.id && item.role !== 'owner' && <div className="social-member-actions">
        {item.historyRequest?.state === 'pending' && <><button disabled={busy} onClick={() => void act(() => api(`${socialPath(selected)}/history-requests/${item.historyRequest!.id}/approve`, {}))}>批准历史申请</button><button disabled={busy} onClick={() => void act(() => api(`${socialPath(selected)}/history-requests/${item.historyRequest!.id}/reject`, {}))}>拒绝申请</button></>}
        {item.history === 'all' && <button disabled={busy} onClick={() => void act(() => api(`${socialPath(selected)}/members/${item.userId}/history/revoke`, {}))}>收回历史权限</button>}
        {member?.role === 'owner' && <><button disabled={busy} onClick={() => void act(() => api(`${socialPath(selected)}/members/${item.userId}/role`, { role: item.role === 'admin' ? 'member' : 'admin' }))}>{item.role === 'admin' ? '取消管理员' : '设为管理员'}</button><button disabled={busy} onClick={() => askConfirmation('group', '转让群主', `将“${conversation.title}”的群主转让给${item.profile.nickname}？你将成为管理员。`, () => api(`${socialPath(selected)}/transfer`, { userId: item.userId }))}>转让群主</button></>}
        {item.role === 'member' && <button disabled={busy} onClick={() => askConfirmation('group', '移出群聊', `将${item.profile.nickname}移出“${conversation.title}”？对方将失去群消息和文件访问权。`, () => api(`${socialPath(selected)}/members/${item.userId}/remove`, {}))}>移出群聊</button>}
      </div>}</div>)}</div>
      {!conversation.dissolvedAt && member?.history !== 'all' && <div className="social-history-request"><p>新成员默认只看本次加入后的消息。</p><button disabled={busy || member?.historyRequest?.state === 'pending'} onClick={() => void act(() => api(`${socialPath(selected)}/history-requests`, {}))}>{member?.historyRequest?.state === 'pending' ? '已申请，等待管理员批准' : '申请查看全部历史'}</button></div>}
      {sentInvitations.length > 0 && <section><h3>等待好友加入</h3>{sentInvitations.map(invitation => <div className="social-request" key={invitation.id}><span>{invitation.to.nickname}</span><button disabled={busy} onClick={() => void act(() => api(`/social/invitations/${invitation.id}/cancel`, {}))}>撤销群聊邀请</button></div>)}</section>}
      {canManage && <button disabled={busy} onClick={showInviteGroup}>邀请好友入群</button>}
      {!conversation.dissolvedAt && (member?.role === 'owner' ? <button className="social-danger" disabled={busy} onClick={() => askConfirmation('group', '解散群聊', `解散“${conversation.title}”？成员可保留各自有权查看的历史，但不能继续发送。`, () => api(`${socialPath(selected)}/dissolve`, {}))}>解散群聊</button> : <button className="social-danger" disabled={busy} onClick={() => askConfirmation('group', '退出群聊', `退出“${conversation.title}”后将失去群消息和文件访问权；再次加入需要重新申请旧历史。`, async () => { const epoch = sessionEpoch.current; await api(`${socialPath(selected)}/leave`, {}); if (selectedRef.current === selected && epoch === sessionEpoch.current) setSelected(''); })}>退出群聊</button>)}</>}
      {conversation.kind === 'direct' && <><p>好友关系与项目成员资格分别管理。删除好友后，已有对话仍可查看。</p><button onClick={() => { const peer = conversation.members.find(m => m.userId !== user.id); if (peer) setCard(peer.profile); }}>查看好友名片</button></>}
    </aside>}
    {shareWork && conversation?.canSend && workCardChooser?.(selected, () => setShareWork(false))}
    {ownCard && profile && <SocialDialog error={error} title="我的同舟名片" close={() => setOwnCard(false)}><div className="social-own-card"><Avatar profile={profile} /><h3>{profile.nickname}</h3>{editingNickname ? <form className="social-nickname-form" onSubmit={event => void saveNickname(event)}><label>聊天昵称<input value={nicknameDraft} maxLength={64} required autoFocus onChange={event => setNicknameDraft(event.target.value)} /></label><small>最多 32 个字，同舟号和登录用户名保持不变。</small><div className="social-row-actions"><button type="button" disabled={busy} onClick={() => setEditingNickname(false)}>取消</button><button className="primary" disabled={busy || !nicknameDraft.trim()}>{busy ? '保存中…' : '保存昵称'}</button></div></form> : <button className="social-edit-nickname" onClick={() => { setNicknameDraft(profile.nickname); setEditingNickname(true); }}>修改昵称</button>}<p>同舟号：<strong>{profile.tongzhouId}</strong></p><ProfileQR link={cardLink} /><p className="muted">朋友登录同一个同舟后，可以通过名片添加你。</p><label>名片链接<input readOnly value={cardLink} /></label><button className="primary" onClick={() => void navigator.clipboard.writeText(cardLink).then(() => setNotice('名片链接已复制。')).catch(() => setError('复制未完成，请选中名片链接手动复制。'))}>复制名片链接</button></div></SocialDialog>}
    {card && <SocialDialog error={error} title="同舟名片" close={() => setCard(undefined)}><div className="social-own-card"><Avatar profile={card} /><h3>{card.nickname}</h3><p>同舟号：<strong>{card.tongzhouId}</strong></p>{card.userId === user.id ? <p className="muted">这是你自己的名片。</p> : <div className="social-card-actions">
      {blocked(card.userId) ? <button disabled={busy} onClick={() => void act(() => api(`/social/blocks/${card.userId}/remove`, {}), '已解除拉黑。')}>解除拉黑</button> : friend(card.userId) ? <><button className="primary" disabled={busy} onClick={() => void direct(card)}><MessageCircle size={16} />开始聊天</button><button onClick={() => { onTogetherWork({ userIds: [card.userId] }); setCard(undefined); }}>一起工作</button><button disabled={busy} onClick={() => askConfirmation('profile', '删除好友', `删除好友${card.nickname}？保留已有私聊，但停止新私信。项目成员资格不会改变。`, () => api(`/social/friends/${card.userId}/remove`, {}))}>删除好友</button></> : incoming(card.userId) ? <button className="primary" disabled={busy} onClick={() => void act(() => api(`/social/friend-requests/${incoming(card.userId)!.id}/accept`, {}), '已成为好友。', fs => fs.friends.some(person => person.userId === card.userId))}>接受好友申请</button> : outgoing(card.userId) ? <button disabled={busy} onClick={() => void act(() => api(`/social/friend-requests/${outgoing(card.userId)!.id}/cancel`, {}))}>取消已发申请</button> : <button className="primary" disabled={busy} onClick={() => void act(() => api('/social/friend-requests', { targetUserId: card.userId, clientId: crypto.randomUUID() }), '好友申请已发出。', fs => fs.outgoing.some(request => request.toUserId === card.userId))}>添加好友</button>}
      {!blocked(card.userId) && <button className="social-danger" disabled={busy} onClick={() => askConfirmation('profile', '拉黑', `拉黑${card.nickname}后停止彼此的新好友申请和私信；群聊与项目成员资格不会改变。`, () => api(`/social/blocks/${card.userId}/add`, {}))}>拉黑</button>}
    </div>}</div></SocialDialog>}
    {confirmation && <SocialDialog title={confirmation.title} close={closeConfirmation}><p>{confirmation.message}</p><div className="social-row-actions"><button type="button" onClick={closeConfirmation}>取消</button><button type="button" className="social-danger" disabled={busy} onClick={() => void confirmAction()}>{confirmation.label}</button></div></SocialDialog>}
    {(createGroup || inviteGroup) && <SocialDialog error={error} title={createGroup ? '新建群聊' : '邀请好友入群'} close={closeGroupDialog}><form className="social-group-form" onSubmit={event => { event.preventDefault(); void submitGroup(); }}>
      {createGroup && <label>群聊名称<input required maxLength={80} disabled={busy} value={groupTitle} onChange={event => setGroupTitle(event.target.value)} /></label>}<p className="muted">选择好友发送邀请。新成员加入后只看到之后的消息，旧历史需另外申请。</p><fieldset><legend>选择要邀请的好友</legend>{eligibleInvitees.map(person => <label className="social-check-person" key={person.id}><input type="checkbox" aria-label={person.nickname} disabled={busy} checked={inviteUsers.includes(person.userId)} onChange={event => { if (!event.target.checked) groupInvitation.current?.ids.delete(person.userId); setInviteUsers(current => event.target.checked ? [...current, person.userId] : current.filter(id => id !==person.userId)); }} /><Avatar profile={person} /><span>{person.nickname}</span></label>)}{!friends.friends.length && <p>还没有好友。可以先添加朋友，再发出邀请。</p>}</fieldset><div className="social-row-actions"><button type="button" onClick={closeGroupDialog}>取消</button><button className="primary" disabled={busy || (!createGroup && !inviteUsers.some(id => eligibleInvitees.some(person => person.userId === id)))}>{busy ? '处理中…' : createGroup ? inviteUsers.some(id => eligibleInvitees.some(person => person.userId === id)) ? '创建并发送邀请' : '创建群聊' : '发送群聊邀请'}</button></div>
    </form></SocialDialog>}
  </main>;
}
