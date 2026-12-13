/** Candidate policy for the independent Host adapter, not a verified sandbox.
 * Kept separate from desktop configuration; never merge user/project settings here.
 * Not sufficient on its own: workspace/ancestor discovery and runtime tools need gates.
 */
export const ZCODE_POLICY_VERSION = "isolated-host-v1";

export function createZCodeIsolatedConfig(controlledMcp = false) {
  return {
    features: { compact: false, rewind: false, subagent: false, memory: false, skill: false, mcp: controlledMcp },
    memory: { use: false },
    mcp: { servers: {} },
    hooks: { enabled: false, events: {} },
    plugins: { enabled: false, dirs: [], enabledPlugins: {}, extraKnownMarketplaces: {} },
    skills: { enabled: false, includeInstructions: false, roots: [] },
  };
}

/** No implicit native tools, title sidecar, or native continuous execution. */
export function createZCodeSessionRestrictions() {
  return {
    persistence: "deferred" as const,
    titleGenerationEnabled: false,
    toolAllowlist: [] as string[],
    toolDenylist: [] as string[],
    mcpServers: [],
    offPeakToolEnabled: false,
    dynamicWorkflowEnabled: false,
  };
}
