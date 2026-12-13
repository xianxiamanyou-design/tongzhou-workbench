import { describe, expect, it } from "vitest";
import { createZCodeIsolatedConfig, createZCodeSessionRestrictions } from "../apps/worker/src/zcode-policy.js";

describe("ZCode independent Host candidate policy", () => {
  it("controlled MCP enables transport only, never preconfigured servers or plugins", () => {
    const config = createZCodeIsolatedConfig(true);
    expect(config.features.mcp).toBe(true);
    expect(config.mcp.servers).toEqual({});
    expect(config.plugins.enabled).toBe(false);
    expect(config.hooks.enabled).toBe(false);
    expect(createZCodeIsolatedConfig().features.mcp).toBe(false);
  });
  it("disables process-producing extension paths, not just model-visible tools", () => {
    const config = createZCodeIsolatedConfig();
    expect(config.features.mcp).toBe(false);
    expect(config.mcp.servers).toEqual({});
    expect(config.hooks).toEqual({ enabled: false, events: {} });
    expect(config.plugins.enabled).toBe(false);
    expect(config.plugins.dirs).toEqual([]);
    expect(config.skills).toEqual({ enabled: false, includeInstructions: false, roots: [] });
    expect(config.features.subagent).toBe(false);
    expect(config.memory.use).toBe(false);
  });
  it("does not allow background title, workflow, or native tool execution", () => {
    expect(createZCodeSessionRestrictions()).toEqual({ persistence: "deferred", titleGenerationEnabled: false,
      toolAllowlist: [], toolDenylist: [], mcpServers: [], offPeakToolEnabled: false, dynamicWorkflowEnabled: false });
  });
  it("returns independent objects so one preparation cannot widen the next", () => {
    const first = createZCodeIsolatedConfig();
    first.features.mcp = true;
    const session = createZCodeSessionRestrictions();
    session.toolAllowlist.push("Bash");
    expect(createZCodeIsolatedConfig().features.mcp).toBe(false);
    expect(createZCodeSessionRestrictions().toolAllowlist).toEqual([]);
  });
});
