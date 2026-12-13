import { describe, expect, it } from "vitest";
import { backgroundPreferenceKey, parseBackgroundPreference } from "../apps/web/src/background-presets";

describe("personal background preferences", () => {
  it("retains a valid existing solid color when stored settings are absent or corrupt", () => {
    const expected = { mode: "color", color: "#abcdef", dim: 24, chatTransparency: 55 };
    for (const value of [null, "{broken", "[]", "null", '"text"', '{"mode":"unknown","dim":24}']) {
      expect(parseBackgroundPreference(value, "#abcdef")).toEqual(expected);
    }
    expect(parseBackgroundPreference(null, "url(javascript:alert(1))")).toEqual({ mode: "color", color: undefined, dim: 24, chatTransparency: 55 });
  });
  it("normalizes valid colors and refuses CSS, URLs and unexpected color syntax", () => {
    expect(parseBackgroundPreference('{"mode":"color","color":"#AABBCC","dim":0}')).toEqual({ mode: "color", color: "#aabbcc", preset: undefined, dim: 0, chatTransparency: 55 });
    for (const color of ["#aabbcc;background:url(https://example.com)", "url(data:image/svg+xml,<svg/>)", "javascript:alert(1)", "var(--unsafe)"]) {
      expect(parseBackgroundPreference(JSON.stringify({ mode: "color", color, dim: 24 }), "#112233")).toEqual({ mode: "color", color: "#112233", dim: 24, chatTransparency: 55 });
    }
  });
  it("uses the fixed scene list and bounds shade settings rather than trusting stored arbitrary values", () => {
    expect(parseBackgroundPreference('{"mode":"preset","preset":"aurora","dim":70}')).toMatchObject({ mode: "preset", preset: "aurora", dim: 70 });
    for (const settings of [{ mode: "preset", preset: "url(https://example.com)", dim: 24 }, { mode: "preset", preset: "invented-scene", dim: 24 }, { mode: "image", dim: -1 }, { mode: "image", dim: 71 }, { mode: "image", dim: "24" }]) {
      expect(parseBackgroundPreference(JSON.stringify(settings))).toEqual({ mode: "color", color: undefined, dim: 24, chatTransparency: 55 });
    }
  });
  it("discards URL, CSS and prototype fields instead of forwarding persisted objects to the UI", () => {
    const result = parseBackgroundPreference('{"mode":"image","dim":24,"chatTransparency":80,"url":"javascript:alert(1)","css":"background:url(https://example.com)","newSetting":true,"__proto__":{"polluted":true}}');
    expect(result).toEqual({ mode: "image", color: undefined, preset: undefined, dim: 24, chatTransparency: 80 });
    expect(result).not.toHaveProperty("url"); expect(result).not.toHaveProperty("css");
    expect(result).not.toHaveProperty("newSetting");
    expect(result).not.toHaveProperty("polluted"); expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  });
  it("adds the default transparency to old preferences without changing their scene, image, color or shade", () => {
    for (const preference of [{ mode: "preset", preset: "stars", color: "#aabbcc", dim: 70 }, { mode: "image", color: "#112233", dim: 0 }, { mode: "color", color: "#123456", dim: 30 }]) {
      expect(parseBackgroundPreference(JSON.stringify(preference))).toMatchObject({ ...preference, chatTransparency: 55 });
    }
  });
  it("accepts integer transparency at both boundaries and preserves valid background choices", () => {
    for (const chatTransparency of [0, 55, 80]) {
      const preference = { mode: "preset", preset: "aurora", color: "#aabbcc", dim: 42, chatTransparency };
      expect(parseBackgroundPreference(JSON.stringify(preference))).toEqual(preference);
    }
  });
  it("defaults only invalid transparency while retaining the selected scene and shade", () => {
    for (const chatTransparency of [-1, 81, 55.5, "55", null, true, {}, []]) {
      expect(parseBackgroundPreference(JSON.stringify({ mode: "preset", preset: "ink", color: "#AABBCC", dim: 30, chatTransparency }))).toEqual({ mode: "preset", preset: "ink", color: "#aabbcc", dim: 30, chatTransparency: 55 });
    }
    expect(parseBackgroundPreference('{"mode":"image","dim":12,"chatTransparency":1e999}')).toEqual({ mode: "image", color: undefined, preset: undefined, dim: 12, chatTransparency: 55 });
  });
  it("keeps different account IDs in distinct, encoded storage keys", () => {
    expect(backgroundPreferenceKey("user-a")).not.toBe(backgroundPreferenceKey("user-b"));
    expect(backgroundPreferenceKey("a/b")).toBe("relay-workspace-appearance:a%2Fb");
    expect(backgroundPreferenceKey("a%2Fb")).not.toBe(backgroundPreferenceKey("a/b"));
  });
  it('bounds independent glass controls and playback while retaining the old picture and shade',()=>{
    const id='a'.repeat(64),value=parseBackgroundPreference(JSON.stringify({mode:'image',imageId:id,dim:31,chatTransparency:67,sidebarTransparency:80,chatBlur:20,sidebarBlur:0,slideshow:{enabled:true,interval:30}}));
    expect(value).toMatchObject({imageId:id,dim:31,chatTransparency:67,sidebarTransparency:80,chatBlur:20,sidebarBlur:0,slideshow:{enabled:true,interval:30}});
    const invalid=parseBackgroundPreference(JSON.stringify({...value,imageId:'https://not-a-picture',sidebarTransparency:81,chatBlur:-1,sidebarBlur:'20',slideshow:{enabled:true,interval:1}}));
    expect(invalid).toMatchObject({mode:'image',dim:31,chatTransparency:67});for(const field of ['imageId','sidebarTransparency','chatBlur','sidebarBlur','slideshow'])expect(invalid).not.toHaveProperty(field);
  });
});
