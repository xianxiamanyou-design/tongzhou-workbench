export type WorkspacePage = "personal" | "shared" | "legacy";
export type AppView = { page: WorkspacePage } | { page: "connections"; connectionId?: string } | { page: "messages" | "friends"; profileId?: string } | { page: 'agent' };
export type NavigationState = { current: AppView; past: AppView[]; workspace: WorkspacePage };
export type NavigationAction =
  | { type: "visit"; view: AppView }
  | { type: "connection"; id: string; replace?: boolean }
  | { type: "back" }
  | { type: "reset" };

// This is in-app history only: never send the user back to an external site or
// persist credentials/form bodies. Logout discards history and mounted views.
export const initialNavigation: NavigationState = { current: { page: "shared" }, past: [], workspace: "shared" };
export function isAgentEntry(pathname: string): boolean { return pathname === '/agent' || pathname === '/agent/'; }
// Only public, credential-free entry points are accepted from a URL.
export function connectionFromHash(hash: string): string | undefined {
  return hash === '#connections/add' ? 'product:add' : hash === '#connections/devices' ? 'product:devices' : undefined;
}
export function connectionHash(id?: string): string {
  return id === 'product:add' ? '#connections/add' : id === 'product:devices' ? '#connections/devices' : '';
}
export function profileFromHash(hash: string): string | undefined {
  const match = /^#people\/([A-Za-z0-9-]{4,40})$/.exec(hash);
  return match?.[1];
}
export function profileHash(id?: string): string { return id ? `#people/${encodeURIComponent(id)}` : ''; }
const isWorkspace = (view: AppView): view is { page: WorkspacePage } => ['personal', 'shared', 'legacy'].includes(view.page);
export function navigationReducer(state: NavigationState, action: NavigationAction): NavigationState {
  if (action.type === "reset") return initialNavigation;
  if (action.type === "back") {
    const previous = state.past.at(-1);
    return previous ? { current: previous, past: state.past.slice(0, -1),
      workspace: isWorkspace(previous) ? previous.page : state.workspace } : state;
  }
  if (action.type === "connection" && state.current.page !== "connections") return state;
  const next: AppView = action.type === "connection" ? { page: "connections", connectionId: action.id } : action.view;
  if (next.page === state.current.page && (next.page === "connections" ?
    state.current.page === "connections" && (!next.connectionId || next.connectionId === state.current.connectionId) :
    next.page === 'friends' || next.page === 'messages' ?
      (state.current.page === 'friends' || state.current.page === 'messages') && next.profileId === state.current.profileId : true)) return state;
  return { current: next,
    past: action.type === "connection" && action.replace ? state.past : [...state.past.slice(-49), state.current],
    workspace: isWorkspace(next) ? next.page : state.workspace };
}
