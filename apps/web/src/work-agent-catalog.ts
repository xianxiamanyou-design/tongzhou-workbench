import type { ReasoningEffort } from "../../../packages/contracts/src/index.js";

export type WorkModelOption = {
  key: string;
  connectionId: string;
  connectionName: string;
  ownerName?: string;
  deviceId?: string;
  defaultModel?: string;
  model: string;
  label: string;
  efforts: ReasoningEffort[];
  ready: boolean;
  uses: number;
};
export type WorkAgentChoice = {
  id: string;
  name: string;
  ownerName?: string;
  deviceId?: string;
  defaultModel?: string;
  models: WorkModelOption[];
  uses: number;
};

/** A connection, not its product name or a model, is one selectable identity. */
export function groupWorkAgents(
  options: WorkModelOption[],
  mode: string,
): WorkAgentChoice[] {
  const connections = new Map<string, WorkAgentChoice>();
  for (const option of options) {
    let c = connections.get(option.connectionId);
    if (!c) {
      c = {
        id: option.connectionId,
        name: option.connectionName,
        ownerName: option.ownerName,
        deviceId: option.deviceId,
        defaultModel: option.defaultModel,
        models: [],
        uses: 0,
      };
      connections.set(c.id, c);
    }
    c.models.push(option);
    c.uses += option.uses;
  }
  const result = [...connections.values()];
  if (mode === "usage") result.sort((a, b) => b.uses - a.uses);
  return result;
}

export function workDeviceLabel(device?: string) {
  return device === "local-mac" ? "本机 Mac" : device || "设备未记录";
}
