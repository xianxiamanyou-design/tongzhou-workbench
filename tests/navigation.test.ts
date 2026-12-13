import { describe, expect, it } from "vitest";
import { initialNavigation, navigationReducer, profileFromHash, profileHash, isAgentEntry } from "../apps/web/src/navigation.js";

describe("in-app back navigation", () => {
  it('opens the credential-free Agent entry and returns to the same workspace', () => {
    let state = navigationReducer(initialNavigation, { type: 'visit', view: { page: 'personal' } });
    state = navigationReducer(state, { type: 'visit', view: { page: 'connections', connectionId: 'original-agent' } });
    state = navigationReducer(state, { type: 'visit', view: { page: 'agent' } });
    expect(state.workspace).toBe('personal');
    expect(navigationReducer(state, { type: 'back' }).current).toEqual({ page: 'connections', connectionId: 'original-agent' });
    expect(isAgentEntry('/agent')).toBe(true);
    expect(isAgentEntry('/agent/')).toBe(true);
    expect(isAgentEntry('/agent/skill.md')).toBe(false);
    expect(isAgentEntry('/agent?token=secret')).toBe(false);
    expect(navigationReducer(state, { type: 'reset' })).toEqual(initialNavigation);
  });
  it('keeps workspace selection through social pages and only accepts credential-free profile links', () => {
    let state = navigationReducer(initialNavigation, { type: 'visit', view: { page: 'personal' } });
    state = navigationReducer(state, { type: 'visit', view: { page: 'friends', profileId: 'TZ012345ABCDEF' } });
    state = navigationReducer(state, { type: 'visit', view: { page: 'messages' } });
    expect(state.workspace).toBe('personal');
    state = navigationReducer(state, { type: 'back' });
    expect(state.current).toEqual({ page: 'friends', profileId: 'TZ012345ABCDEF' });
    expect(state.workspace).toBe('personal');
    expect(profileFromHash(profileHash('TZ012345ABCDEF'))).toBe('TZ012345ABCDEF');
    expect(profileFromHash('#people/../../login')).toBeUndefined();
    expect(profileFromHash('#people/TZ012345ABCDEF?token=secret')).toBeUndefined();
  });
  it("returns through connection details to the previous workspace without making duplicate history", () => {
    let state = navigationReducer(initialNavigation, { type: "visit", view: { page: "personal" } });
    state = navigationReducer(state, { type: "visit", view: { page: "connections" } });
    state = navigationReducer(state, { type: "connection", id: "codex", replace: true });
    expect(state.past.map(v => v.page)).toEqual(["shared", "personal"]);
    expect(navigationReducer(state, { type: "visit", view: { page: "connections" } })).toBe(state);
    state = navigationReducer(state, { type: "connection", id: "product:api" });
    state = navigationReducer(state, { type: "back" });
    expect(state.current).toEqual({ page: "connections", connectionId: "codex" });
    expect(state.workspace).toBe("personal");
    state = navigationReducer(state, { type: "back" });
    expect(state.current.page).toBe("personal");
    state = navigationReducer(state, { type: "back" });
    expect(state).toEqual(initialNavigation);
    expect(navigationReducer(state, { type: "back" })).toBe(state);
  });
  it("clears history at logout and ignores late connection refresh after leaving the page", () => {
    const state = navigationReducer(initialNavigation, { type: "visit", view: { page: "legacy" } });
    expect(navigationReducer(state, { type: "connection", id: "stale", replace: true })).toBe(state);
    expect(navigationReducer(state, { type: "reset" })).toEqual(initialNavigation);
    let many = state;
    for (let i = 0; i < 120; i++) many = navigationReducer(many, { type: "visit", view: { page: i % 2 ? "personal" : "shared" } });
    expect(many.past).toHaveLength(50);
    expect(state.past).toEqual([{ page: "shared" }]);
  });
});
