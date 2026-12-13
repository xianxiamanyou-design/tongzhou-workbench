import { useEffect, useRef, useState, type ReactNode } from "react";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { defaultKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import * as Y from "yjs";
import {
  SHARED_DRAFT_LIMIT,
  SHARED_DRAFT_WS_PATH,
  type SharedDraftExpected,
  type SharedDraftSaved,
  type SharedDraftSnapshot,
  type SharedDraftTicket,
} from "../../../packages/contracts/src/shared-drafts.js";
import {
  sharedDraftLocalKey,
  prepareSharedLocalDraft,
  reconcileSharedLocalDraft,
  writeSharedLocalDraft,
  dismissSharedLocalDraft,
  type SharedLocalDraft,
} from "./shared-drafts-local.js";
import "./shared-drafts.css";

type LocalDraft = SharedLocalDraft;
type Peer = SharedDraftTicket["user"];
export interface SharedDraftEditorProps {
  taskId: string;
  userId: string;
  /** Existing cookie + CSRF JSON request helper. Never store the ticket. */
  request: <T>(path: string, body?: unknown) => Promise<T>;
  /** Publish this exact immutable snapshot via manualVersion. AI requests must
   * reference the resulting fixed version, never the editor's moving text. */
  onSaveSnapshot: (snapshot: SharedDraftSnapshot) => Promise<void>;
  renderMarkdown?: (content: string) => ReactNode;
  onContentChange?: (content: string) => void;
}
const stateVector = (doc: Y.Doc) => {
  let result = "";
  for (const byte of Y.encodeStateVector(doc))
    result += String.fromCharCode(byte);
  return btoa(result);
};
const localKey = (taskId: string, userId: string) =>
  sharedDraftLocalKey(location.origin, taskId, userId);
export function readSharedDraftStyleNonce(
  root: Pick<Document, "querySelector">,
) {
  return root.querySelector<HTMLMetaElement>(
    'meta[name="tongzhou-style-nonce"]',
  )?.content;
}
export function SharedDraftPreview({
  content,
  renderMarkdown,
}: {
  content: string;
  renderMarkdown?: (content: string) => ReactNode;
}) {
  return (
    <div className="shared-draft-preview">
      {renderMarkdown ? renderMarkdown(content) : <pre>{content}</pre>}
    </div>
  );
}

/** Reconnection always creates a fresh Y.Doc. An old account, permission grant,
 * or offline CRDT state is never replayed automatically into the shared draft. */
export function SharedDraftEditor(props: SharedDraftEditorProps) {
  const host = useRef<HTMLDivElement>(null),
    current = useRef<
      | {
          doc: Y.Doc;
          ticket: SharedDraftTicket;
          saved?: SharedDraftSaved;
          pending: number;
          connected: boolean;
          synced: boolean;
        }
      | undefined
    >(undefined);
  const latest = useRef(props);
  latest.current = props;
  const [round, setRound] = useState(0),
    [status, setStatus] = useState("正在连接共同文稿…"),
    [error, setError] = useState("");
  const [online, setOnline] = useState(false),
    [canWrite, setCanWrite] = useState(false),
    [saved, setSaved] = useState(false),
    [busy, setBusy] = useState(false);
  const [content, setContent] = useState(""),
    [preview, setPreview] = useState(false),
    [peers, setPeers] = useState<Peer[]>([]);
  const [local, setLocal] = useState<LocalDraft>(),
    [localOpen, setLocalOpen] = useState(false),
    [storageFailed, setStorageFailed] = useState(false);

  useEffect(() => {
    let disposed = false,
      connectionEnded = false,
      provider: HocuspocusProvider | undefined,
      socket: HocuspocusProviderWebsocket | undefined,
      view: EditorView | undefined,
      doc: Y.Doc | undefined;
    const key = localKey(props.taskId, props.userId);
    try {
      setLocal(prepareSharedLocalDraft(key));
    } catch {
      setStorageFailed(true);
    }
    setOnline(false);
    setSaved(false);
    setError("");
    setCanWrite(false);
    setStatus("正在复核登录与项目权限…");
    const editable = new Compartment();
    const updateStatus = () => {
      const active = current.current;
      if (!active || disposed) return;
      const durable =
        active.connected &&
        active.synced &&
        active.pending === 0 &&
        !!active.saved &&
        stateVector(active.doc) === active.saved.stateVector;
      setSaved(durable);
      setStatus(
        !active.connected
          ? connectionEnded
            ? "连接已断开 · 编辑保留在本机"
            : "正在连接共同文稿…"
          : !active.synced
            ? "正在同步…"
            : durable
              ? "已保存到共享服务"
              : "正在保存…",
      );
    };
    const preserve = () => {
      const active = current.current;
      if (!active?.synced) return;
      const draft: LocalDraft = {
        content: active.doc.getText("content").toString(),
        epoch: active.ticket.state.epoch,
        at: new Date().toISOString(),
      };
      try {
        writeSharedLocalDraft(key, draft);
      } catch {
        setStorageFailed(true);
      }
    };
    const disconnect = () => {
      if (disposed) return;
      connectionEnded = true;
      const active = current.current;
      if (active) {
        active.connected = false;
        preserve();
      }
      socket?.disconnect();
      setOnline(false);
      updateStatus();
      setError("连接已结束。重新连接会先检查当前身份；本地草稿需要手动处理。");
    };
    const begin = async () => {
      try {
        const ticket = await latest.current.request<SharedDraftTicket>(
          `/api/tasks/${encodeURIComponent(props.taskId)}/shared-draft/ticket`,
          {},
        );
        if (disposed) return;
        if (ticket.user.id !== props.userId)
          throw Error("当前登录身份已改变，请刷新后再试");
        try {
          setLocal(reconcileSharedLocalDraft(key, ticket.state.content));
        } catch {
          setStorageFailed(true);
        }
        doc = new Y.Doc();
        const text = doc.getText("content");
        current.current = {
          doc,
          ticket,
          pending: 0,
          connected: false,
          synced: false,
        };
        setCanWrite(ticket.state.canWrite);
        const url = new URL(SHARED_DRAFT_WS_PATH, location.origin);
        url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
        socket = new HocuspocusProviderWebsocket({
          url: url.href,
          autoConnect: false,
          maxAttempts: 1,
        });
        provider = new HocuspocusProvider({
          websocketProvider: socket,
          name: ticket.documentName,
          token: ticket.token,
          document: doc,
          onStatus: ({ status: next }) => {
            if (disposed) return;
            if (current.current)
              current.current.connected = next === "connected";
            setOnline(next === "connected");
            updateStatus();
          },
          onSynced: ({ state }) => {
            if (disposed) return;
            const active = current.current;
            if (active) active.synced = state;
            view?.dispatch({
              effects: editable.reconfigure(
                EditorView.editable.of(state && ticket.state.canWrite),
              ),
            });
            updateStatus();
          },
          onUnsyncedChanges: ({ number }) => {
            if (disposed) return;
            if (current.current) current.current.pending = number;
            updateStatus();
          },
          onStateless: ({ payload }) => {
            if (disposed) return;
            try {
              const next = JSON.parse(payload) as SharedDraftSaved;
              if (
                next.type === "persisted" &&
                Number.isSafeInteger(next.revision) &&
                typeof next.stateVector === "string" &&
                current.current
              ) {
                current.current.saved = next;
                updateStatus();
              }
            } catch {
              /* Ignore unknown extension messages. */
            }
          },
          onAuthenticationFailed: ({ reason }) => {
            disconnect();
            setError(reason || "协作许可失效，请重新连接");
          },
          onDisconnect: disconnect,
          onClose: disconnect,
          onAwarenessChange: ({ states }) => {
            if (disposed) return;
            const users = new Map<string, Peer>();
            for (const state of states) {
              const user = state.user as Peer | undefined;
              if (
                user &&
                typeof user.id === "string" &&
                typeof user.name === "string"
              )
                users.set(user.id, user);
            }
            setPeers([...users.values()]);
          },
        });
        const undoManager = new Y.UndoManager(text);
        if (!host.current) return;
        const nonce = readSharedDraftStyleNonce(document);
        view = new EditorView({
          parent: host.current,
          state: EditorState.create({
            doc: "",
            extensions: [
              lineNumbers(),
              EditorView.lineWrapping,
              ...(nonce ? [EditorView.cspNonce.of(nonce)] : []),
              markdown(),
              keymap.of([...yUndoManagerKeymap, ...defaultKeymap]),
              yCollab(text, provider.awareness, { undoManager }),
              editable.of(EditorView.editable.of(false)),
              EditorView.contentAttributes.of({
                "aria-label": "共同编辑文稿",
                spellcheck: "true",
              }),
              placeholder("正在读取共享文稿…"),
              EditorState.transactionFilter.of((transaction) => {
                if (!transaction.docChanged) return transaction;
                if (
                  new TextEncoder().encode(transaction.newDoc.toString())
                    .length > SHARED_DRAFT_LIMIT
                ) {
                  setError("文稿超过 200,000 字节上限，请缩短后再试");
                  return [];
                }
                return transaction;
              }),
            ],
          }),
        });
        const changed = () => {
          if (disposed) return;
          const value = text.toString();
          setContent(value);
          latest.current.onContentChange?.(value);
          if (current.current?.synced) preserve();
          updateStatus();
        };
        text.observe(changed);
        provider.attach();
        provider.setAwarenessField("user", ticket.user);
        await socket.connect();
      } catch (e: any) {
        if (!disposed) {
          setError(e.message || "共享文稿连接失败");
          setStatus("未连接，原文稿保持");
          setOnline(false);
        }
      }
    };
    void begin();
    window.addEventListener("offline", disconnect);
    window.addEventListener("pagehide", preserve);
    return () => {
      preserve();
      disposed = true;
      window.removeEventListener("offline", disconnect);
      window.removeEventListener("pagehide", preserve);
      socket?.disconnect();
      provider?.destroy();
      socket?.destroy();
      view?.destroy();
      doc?.destroy();
      current.current = undefined;
    };
  }, [props.taskId, props.userId, round]);

  const save = async () => {
    const active = current.current;
    if (
      !active?.connected ||
      !active.synced ||
      active.pending ||
      !active.saved ||
      !saved
    ) {
      setError("请等当前内容保存完成后再保存固定版本");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const expected: SharedDraftExpected = {
        revision: active.saved.revision,
        stateVector: active.saved.stateVector,
      };
      const snapshot = await props.request<SharedDraftSnapshot>(
        `/api/tasks/${encodeURIComponent(props.taskId)}/shared-draft/snapshot`,
        expected,
      );
      if (
        current.current !== active ||
        latest.current.userId !== props.userId ||
        latest.current.taskId !== props.taskId
      )
        throw Error(
          "登录身份或当前文稿已改变，固定快照已保留，请重新核对后保存",
        );
      await props.onSaveSnapshot(snapshot);
      setStatus(`已保存固定版本 · 共享修订 ${snapshot.revision}`);
    } catch (e: any) {
      setError(e.message || "固定版本保存失败，共同文稿已保留");
    } finally {
      setBusy(false);
    }
  };
  const appendLocal = async () => {
    if (!local) return;
    setBusy(true);
    setError("");
    try {
      // Fresh HTTP authorization and compare protect against stale grants.
      const ticket = await props.request<SharedDraftTicket>(
        `/api/tasks/${encodeURIComponent(props.taskId)}/shared-draft/ticket`,
        {},
      );
      const active = current.current;
      if (
        !ticket.state.canWrite ||
        !active?.connected ||
        !active.synced ||
        ticket.user.id !== props.userId ||
        ticket.state.epoch !== active.ticket.state.epoch
      )
        throw Error("当前权限或文稿身份已改变，请先重新连接");
      const text = active.doc.getText("content"),
        addition = `${text.length ? "\n\n" : ""}${local.content}`;
      if (
        new TextEncoder().encode(text.toString() + addition).length >
        SHARED_DRAFT_LIMIT
      )
        throw Error("合并后的文稿超过上限，请先手动缩短本地稿");
      text.insert(text.length, addition);
      dismissLocal();
    } catch (e: any) {
      setError(e.message || "本地稿未提交");
    } finally {
      setBusy(false);
    }
  };
  const dismissLocal = () => {
    const key = localKey(props.taskId, props.userId);
    try {
      if (local) dismissSharedLocalDraft(key, local);
    } catch {
      setStorageFailed(true);
    }
    setLocal(undefined);
    setLocalOpen(false);
  };
  const editRecoveredLocal = (content: string) => {
    if (!local) return;
    const next = { ...local, content, at: new Date().toISOString() };
    setLocal(next);
    try {
      writeSharedLocalDraft(
        `${localKey(props.taskId, props.userId)}:recovery`,
        next,
      );
    } catch {
      setStorageFailed(true);
    }
  };
  return (
    <section className="shared-draft" aria-label="多人共同文稿">
      <div className="shared-draft-toolbar">
        <div>
          <strong>共同文稿</strong>
          <span
            className={`shared-draft-status ${saved ? "is-saved" : ""}`}
            role="status"
          >
            {status}
          </span>
        </div>
        <div className="shared-draft-actions">
          <button type="button" onClick={() => setPreview((v) => !v)}>
            {preview ? "继续编辑" : "预览"}
          </button>
          {!online && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setRound((v) => v + 1)}
            >
              复核并重新连接
            </button>
          )}
          <button
            type="button"
            disabled={!canWrite || !saved || busy}
            onClick={() => void save()}
          >
            {busy ? "处理中…" : "保存固定版本"}
          </button>
        </div>
      </div>
      <div className="shared-draft-presence" aria-label="当前协作者">
        {peers.map((peer) => (
          <span key={peer.id} className="shared-draft-peer">
            <i
              style={{
                backgroundColor: /^#[0-9a-f]{6}$/i.test(peer.color)
                  ? peer.color
                  : "#157f74",
              }}
            />
            {peer.name}
            {peer.id === props.userId ? "（我）" : ""}
          </span>
        ))}
        {!canWrite && <span>当前只有阅读权限</span>}
      </div>
      {error && (
        <p className="shared-draft-error" role="alert">
          {error}
        </p>
      )}
      {storageFailed && (
        <p className="shared-draft-error" role="alert">
          浏览器未允许本地保存，请复制需要保留的内容。
        </p>
      )}
      {local && (
        <div className="shared-draft-local">
          <span>发现本人上次本地草稿，尚未加入共同文稿。</span>
          <button type="button" onClick={() => setLocalOpen((v) => !v)}>
            {localOpen ? "收起本地稿" : "查看并处理"}
          </button>
          {localOpen && (
            <>
              <textarea
                aria-label="待处理的本人本地草稿"
                value={local.content}
                onChange={(e) => editRecoveredLocal(e.target.value)}
              />
              <p>
                请先核对当前共同文稿。以下操作会把本地内容追加到末尾，之后可继续整理。
              </p>
              <button
                type="button"
                disabled={!online || !canWrite || busy}
                onClick={() => void appendLocal()}
              >
                复核权限并追加本地稿
              </button>
              <button type="button" onClick={dismissLocal}>
                本次忽略
              </button>
            </>
          )}
        </div>
      )}
      <div ref={host} className="shared-draft-editor" hidden={preview} />
      {preview && (
        <SharedDraftPreview
          content={content}
          renderMarkdown={props.renderMarkdown}
        />
      )}
      <p className="shared-draft-footnote">
        实时编辑保存在共享草稿；保存固定版本后可用于 AI 修订。AI
        返回的结果保留为独立版本。
      </p>
    </section>
  );
}
