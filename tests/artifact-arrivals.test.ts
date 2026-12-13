import { describe, it, expect } from "vitest";
import { artifactArrival } from "../apps/web/src/artifact-arrivals.js";
describe("right pane artifact arrivals", () => {
  const old = { key: "project:conversation", plans: ["p1"], versions: ["v1"] };
  it("does not open history on initial load or conversation switch", () => {
    expect(artifactArrival(undefined, old)).toBeUndefined();
    expect(artifactArrival(old, {...old,key:"other"})).toBeUndefined();
  });
  it("opens newly saved plans and versions", () => {
    expect(artifactArrival(old,{...old,plans:["p1","p2"]})).toEqual({kind:"plan",id:"p2"});
    expect(artifactArrival(old,{...old,versions:["v1","v2"]})).toEqual({kind:"result",id:"v2"});
  });
  it("does not repeatedly open on polls, reorder or removal", () => {
    expect(artifactArrival(old,old)).toBeUndefined();
    expect(artifactArrival(old,{...old,plans:[],versions:[]})).toBeUndefined();
  });
});
