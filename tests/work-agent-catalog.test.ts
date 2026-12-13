import { describe, it, expect } from "vitest";
import {
  groupWorkAgents,
  workDeviceLabel,
  type WorkModelOption,
} from "../apps/web/src/work-agent-catalog.js";
const option = (
  connectionId: string,
  model: string,
  uses = 0,
  deviceId = "local-mac",
): WorkModelOption => ({
  key: `${connectionId}::${model}`,
  connectionId,
  connectionName: "同名 Agent",
  ownerName: connectionId,
  deviceId,
  model,
  label: model,
  efforts: [],
  ready: true,
  uses,
});
describe("Agent-first selection", () => {
  it("lists one connection once with nested models and aggregate usage", () => {
    const groups = groupWorkAgents(
      [option("a", "m1", 2), option("a", "m2", 3), option("b", "m1", 4)],
      "usage",
    );
    expect(groups.map((g) => g.id)).toEqual(["a", "b"]);
    expect(groups[0].models).toHaveLength(2);
    expect(groups[0].uses).toBe(5);
  });
  it("does not merge same-name connections owned by different people or devices", () => {
    const groups = groupWorkAgents(
      [option("a", "m1"), option("b", "m1", 0, "other-mac")],
      "added",
    );
    expect(groups).toHaveLength(2);
    expect(groups[1].deviceId).toBe("other-mac");
    expect(groups[1].ownerName).toBe("b");
  });
  it("preserves explicit order, has stable usage ties, and never invents an unknown device", () => {
    const options = [option("b", "m2"), option("a", "m1"), option("b", "m1")];
    expect(groupWorkAgents(options, "custom").map((g) => g.id)).toEqual([
      "b",
      "a",
    ]);
    expect(groupWorkAgents(options, "usage").map((g) => g.id)).toEqual([
      "b",
      "a",
    ]);
    expect(workDeviceLabel()).toBe("设备未记录");
    expect(workDeviceLabel("local-mac")).toBe("本机 Mac");
  });
});
