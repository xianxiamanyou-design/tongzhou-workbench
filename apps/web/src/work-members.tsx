import { useEffect, useRef, useState } from "react";
import { Users, UserPlus, X, ShieldCheck, ChevronRight } from "lucide-react";
import { api } from "./main.js";
import { ModalPanel, Popover } from "./layers.js";
import type { WorkAccess } from "../../../packages/contracts/src/work-conversations.js";
export type MemberCard = {
  id: string;
  username: string;
  owner: boolean;
  canWrite: boolean;
  joinedAt?: string;
  sharedConnections: { id: string; name?: string; agent: string }[];
};
export type ProjectWorkAccess = WorkAccess & {
  canWrite: boolean;
  ownerId: string;
  members: MemberCard[];
};
export function MemberControl({
  projectId,
  userId,
  count,
  shared,
  onChanged,
}: {
  projectId: string;
  userId: string;
  count: number;
  shared: boolean;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false),
    [details, setDetails] = useState(false),
    [selected, setSelected] = useState<string>(),
    [data, setData] = useState<ProjectWorkAccess>(),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [invite, setInvite] = useState<{ id: string; token: string }>(),
    [remove, setRemove] = useState<string>();
  const trigger = useRef<HTMLButtonElement>(null);
  async function load() {
    setData(await api<ProjectWorkAccess>(`/projects/${projectId}/work-access`));
  }
  useEffect(() => {
    if (open || details) void load().catch((e) => setNotice(e.message));
  }, [projectId, open, details]);
  async function act(fn: () => Promise<unknown>, leaving = false) {
    setBusy(true);
    setNotice("");
    try {
      await fn();
      if (!leaving) await load();
      onChanged();
    } catch (e: any) {
      setNotice(e.message);
    } finally {
      setBusy(false);
    }
  }
  const owner = data?.ownerId === userId,
    member = data?.members.find((m) => m.id === selected);
  return (
    <>
      <button
        ref={trigger}
        className="local-pill member-trigger"
        aria-label={`查看 ${count} 位成员`}
        aria-expanded={open}
        title="成员信息、邀请与工作权限"
        onClick={() => setOpen(!open)}
      >
        <Users size={14} />
        {count} 位成员
      </button>
      <Popover
        open={open}
        anchor={trigger}
        onClose={() => setOpen(false)}
        label="项目成员概览"
        className="member-popover"
      >
        <header>
          <strong>一起工作的人</strong>
          <small>项目内公开信息</small>
        </header>
        {notice && <p role="alert">{notice}</p>}
        {data?.members.map((m) => (
          <button
            key={m.id}
            className="member-summary"
            onClick={() => {
              setSelected(m.id);
              setOpen(false);
              setDetails(true);
            }}
          >
            <span className="member-avatar">{m.username.slice(0, 1)}</span>
            <span>
              <strong>
                {m.username}
                {m.id === userId ? " · 我" : ""}
              </strong>
              <small>
                {m.owner
                  ? "项目负责人"
                  : m.canWrite
                    ? "成员 · 可在 AI 工作发言"
                    : "成员 · AI 工作只读"}
              </small>
            </span>
            <ChevronRight size={14} />
          </button>
        ))}
        <div className="member-actions">
          <button
            onClick={() => {
              setOpen(false);
              setDetails(true);
              setSelected(undefined);
            }}
          >
            成员详情
          </button>
          {owner && shared && (
            <button
              onClick={() => {
                setOpen(false);
                setDetails(true);
                setSelected(undefined);
                void act(async () =>
                  setInvite(
                    await api(`/projects/${projectId}/invitations`, {}),
                  ),
                );
              }}
            >
              <UserPlus size={14} />
              邀请成员
            </button>
          )}
        </div>
      </Popover>
      {details && (
        <ModalPanel
          label="成员详情"
          onClose={() => setDetails(false)}
          className="members-modal"
        >
          <div className="drawer-heading">
            <h2>成员详情</h2>
            <button aria-label="关闭成员详情" onClick={() => setDetails(false)}>
              <X size={18} />
            </button>
          </div>
          <p className="muted">
            发言权限和 AI
            调用授权分别管理。能发送工作消息，不代表能直接消耗别人的额度。
          </p>
          {notice && <p role="alert">{notice}</p>}
          <div className="member-detail-tabs">
            {data?.members.map((m) => (
              <button
                key={m.id}
                aria-pressed={selected === m.id}
                onClick={() => setSelected(m.id)}
              >
                {m.username}
              </button>
            ))}
          </div>
          {(member ? [member] : (data?.members ?? [])).map((m) => (
            <article className="member-detail-card" key={m.id}>
              <div className="member-summary">
                <span className="member-avatar">{m.username.slice(0, 1)}</span>
                <div>
                  <h3>{m.username}</h3>
                  <small>
                    {m.owner ? "项目负责人" : "项目成员"} · 加入于{" "}
                    {m.joinedAt
                      ? new Date(m.joinedAt).toLocaleString()
                      : "历史未记录"}
                  </small>
                </div>
              </div>
              <p>
                <ShieldCheck size={15} />{" "}
                {m.canWrite
                  ? "可在 AI 工作区发送请求"
                  : "可以阅读工作记录、参与普通聊天；AI 工作区只读"}
              </p>
              <div>
                <strong>已向本项目提供的连接</strong>
                {m.sharedConnections.length ? (
                  <ul>
                    {m.sharedConnections.map((c) => (
                      <li key={c.id}>
                        {c.name ?? c.agent} ·{" "}
                        {c.agent === "model-api" ? "API" : "Agent"}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">
                    暂无。私人连接与精确额度不在这里展示。
                  </p>
                )}
              </div>
              {owner && !m.owner && (
                <label className="inline-check">
                  <input
                    type="checkbox"
                    checked={m.canWrite}
                    disabled={busy}
                    onChange={(e) =>
                      void act(() =>
                        api(`/projects/${projectId}/work-access`, {
                          revision: data!.revision,
                          writerIds: e.target.checked
                            ? [
                                ...data!.members
                                  .filter((x) => !x.owner && x.canWrite)
                                  .map((x) => x.id),
                                m.id,
                              ]
                            : data!.members
                                .filter(
                                  (x) =>
                                    !x.owner && x.canWrite && x.id !== m.id,
                                )
                                .map((x) => x.id),
                        }),
                      )
                    }
                  />
                  允许在 AI 工作中发言
                </label>
              )}
              {((owner && !m.owner) || (!m.owner && m.id === userId)) && (
                <button
                  className="danger"
                  disabled={busy}
                  onClick={() => setRemove(m.id)}
                >
                  {m.id === userId ? "退出项目" : "移除成员"}
                </button>
              )}
              {remove === m.id && (
                <div role="alert">
                  <p>
                    确认{m.id === userId ? "退出" : "移除该成员"}
                    ？会撤销项目访问、关闭待执行请求并请求停止相关执行。已分享的内容保留。
                  </p>
                  <button
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        await api(
                          `/projects/${projectId}/members/${m.id}/remove`,
                          {},
                        );
                        setRemove(undefined);
                        if (m.id === userId) setDetails(false);
                      }, m.id === userId)
                    }
                  >
                    确认移除
                  </button>
                  <button onClick={() => setRemove(undefined)}>取消</button>
                </div>
              )}
            </article>
          ))}
          {owner && !shared && (
            <p className="muted">
              这是个人项目。请先在“项目信息”中明确转为共享项目，再邀请成员；个人历史不会自动分享给其他项目。
            </p>
          )}
          {owner && shared && (
            <div className="member-invite">
              <button
                disabled={busy}
                onClick={() =>
                  void act(async () =>
                    setInvite(
                      await api(`/projects/${projectId}/invitations`, {}),
                    ),
                  )
                }
              >
                <UserPlus size={16} />
                邀请成员
              </button>
              <small>
                当前版本验证同机两账号。加入后能看到本项目全部已分享历史。
              </small>
              {invite && (
                <>
                  <label>
                    一次性邀请凭证
                    <input readOnly value={invite.token} />
                  </label>
                  <button
                    onClick={() =>
                      void navigator.clipboard
                        .writeText(invite.token)
                        .then(() => setNotice("已复制邀请凭证"))
                        .catch(() =>
                          setNotice("无法访问剪贴板，请选中文字复制"),
                        )
                    }
                  >
                    复制邀请凭证
                  </button>
                  <button
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        await api(
                          `/projects/${projectId}/invitations/${invite.id}/revoke`,
                          {},
                        );
                        setInvite(undefined);
                      })
                    }
                  >
                    撤销邀请
                  </button>
                </>
              )}
            </div>
          )}
        </ModalPanel>
      )}
    </>
  );
}
