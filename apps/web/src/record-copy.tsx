import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { api } from "./main.js";
import { ModalPanel } from "./layers.js";
import type { Project } from "../../../packages/contracts/src/index.js";
import type {
  RecordSource,
  WorkConversation,
} from "../../../packages/contracts/src/work-conversations.js";
export function RecordCopyDialog({
  source,
  projectId,
  onClose,
  onCopied,
}: {
  source: RecordSource;
  projectId: string;
  onClose: () => void;
  onCopied: (projectId: string, conversationId?: string) => void;
}) {
  const [projects, setProjects] = useState<Project[]>([]),
    [target, setTarget] = useState(projectId),
    [conversations, setConversations] = useState<WorkConversation[]>([]),
    [conversationId, setConversationId] = useState(""),
    [preview, setPreview] = useState<any>(),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [clientId] = useState(() => crypto.randomUUID());
  useEffect(() => {
    void api<Project[]>("/projects")
      .then(setProjects)
      .catch((e) => setNotice(e.message));
  }, []);
  useEffect(() => {
    let valid = true;
    setPreview(undefined);
    setConversationId("");
    setConversations([]);
    void api<WorkConversation[]>(`/projects/${target}/work-conversations`)
      .then((rows) => {
        if (valid) setConversations(rows);
      })
      .catch((e) => {
        if (valid) setNotice(e.message);
      });
    return () => {
      valid = false;
    };
  }, [target]);
  const destination = {
    projectId: target,
    ...(conversationId ? { conversationId } : {}),
  };
  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setNotice("");
    try {
      await fn();
    } catch (e: any) {
      setNotice(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <ModalPanel label="引用到另一处" onClose={onClose}>
      <div className="drawer-heading">
        <h2>引用到另一处</h2>
        <button aria-label="关闭引用" onClick={onClose}>
          <X size={18} />
        </button>
      </div>
      <p>
        选择具体记录和接收位置。只有你确认的这条记录会复制，不会带入全部聊天，也不会调用
        AI。
      </p>
      {notice && <p role="alert">{notice}</p>}
      <label>
        目标项目
        <select value={target} onChange={(e) => setTarget(e.target.value)}>
          {projects.map((p) => (
            <option value={p.id} key={p.id}>
              {p.name} · {p.visibility === "shared" ? "共享" : "私人"}
            </option>
          ))}
        </select>
      </label>
      <label>
        目标对话
        <select
          value={conversationId}
          onChange={(e) => {
            setConversationId(e.target.value);
            setPreview(undefined);
          }}
        >
          <option value="">普通聊天</option>
          {conversations.map((c) => (
            <option value={c.id} key={c.id}>
              AI 工作 · {c.title}
            </option>
          ))}
        </select>
      </label>
      <button
        disabled={busy}
        onClick={() =>
          void act(async () =>
            setPreview(
              await api("/record-copy/preview", { source, destination }),
            ),
          )
        }
      >
        预览将复制的记录
      </button>
      {preview && (
        <div className="record-preview">
          <strong>
            {preview.shared
              ? "目标为共享项目：所有当前及以后加入的成员都能阅读这份副本"
              : "目标为私人项目"}
          </strong>
          <p>{preview.source.label}</p>
          <pre>{preview.source.text}</pre>
          <p>{preview.disclosure}</p>
          <button
            className="primary"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await api("/record-copy", {
                  clientId,
                  source,
                  destination,
                  previewHash: preview.previewHash,
                });
                onCopied(target, conversationId || undefined);
                onClose();
              })
            }
          >
            确认复制（不调用 AI）
          </button>
        </div>
      )}
    </ModalPanel>
  );
}
