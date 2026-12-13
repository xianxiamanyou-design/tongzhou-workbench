import { validBackground } from "./appearance.js";

/** Fixed, bundled photos and original CSS scenes; persisted settings cannot supply a URL. */
export const BACKGROUND_PRESETS = [
  { id: "photo-stars", name: "银河之夜", description: "真实银河与静谧夜空", image: "/backgrounds/photo-stars.webp", author: "Andy Holmes", source: "https://unsplash.com/photos/rCbdp8VCYhQ" },
  { id: "photo-aurora", name: "北境极光", description: "夜空中的翠绿光带", image: "/backgrounds/photo-aurora.webp", author: "Vincent Guth", source: "https://unsplash.com/photos/62V7ntlKgL8" },
  { id: "photo-lake", name: "翡翠山湖", description: "群山、湖水与岸边木屋", image: "/backgrounds/photo-lake.webp", author: "Luca Bravo", source: "https://unsplash.com/photos/hFzIoD0F_i8" },
  { id: "photo-forest", name: "晨光森林", description: "阳光穿过安静的森林", image: "/backgrounds/photo-forest.webp", author: "Sebastian Unrau", source: "https://unsplash.com/photos/sp-p7uuT0tw" },
  { id: "photo-coast", name: "晴日海岸", description: "蔚蓝海面与阳光下的礁岸", image: "/backgrounds/photo-coast.webp", author: "Luca Bravo", source: "https://unsplash.com/photos/03b7JRdv0Io" },
  { id: "stars", name: "深空星河", description: "静谧星光与深蓝夜色" },
  { id: "aurora", name: "极光帷幕", description: "青绿与紫色光晕" },
  { id: "ink", name: "水墨山水", description: "层叠山影与留白" },
  { id: "mist", name: "远山晨雾", description: "雾蓝山色与清晨微光" },
  { id: "blueprint", name: "指挥舱蓝图", description: "克制的网格与蓝色光线" },
] as const;
export type BackgroundPreset = (typeof BACKGROUND_PRESETS)[number]["id"];
export const BACKGROUND_PHOTOS = BACKGROUND_PRESETS.filter(preset => "image" in preset);
export const BACKGROUND_SCENES = BACKGROUND_PRESETS.filter(preset => !("image" in preset));
export function backgroundPresetImage(id?: BackgroundPreset): string | undefined {
  const preset = BACKGROUND_PRESETS.find(value => value.id === id);
  return preset && "image" in preset ? preset.image : undefined;
}
export type BackgroundPreference = { mode: "color" | "preset" | "image"; color?: string; preset?: BackgroundPreset; dim: number; chatTransparency: number; imageId?:string; sidebarTransparency?:number; chatBlur?:number; sidebarBlur?:number; slideshow?:{enabled:boolean;interval:number} };
export const BACKGROUND_APPEARANCE_PRESETS=[
  {id:'work',name:'工作清晰',description:'背景柔和，文字更集中',values:{dim:32,chatTransparency:32,sidebarTransparency:15,chatBlur:8,sidebarBlur:14}},
  {id:'balanced',name:'轻盈玻璃',description:'看见风景，保留阅读层次',values:{dim:20,chatTransparency:58,sidebarTransparency:38,chatBlur:6,sidebarBlur:10}},
  {id:'scenery',name:'背景更明显',description:'更多风景，消息和输入仍清楚',values:{dim:12,chatTransparency:76,sidebarTransparency:62,chatBlur:2,sidebarBlur:6}},
] as const;
export function backgroundPreferenceKey(userId: string): string { return `relay-workspace-appearance:${encodeURIComponent(userId)}`; }
export function isBackgroundPreset(value: unknown): value is BackgroundPreset { return BACKGROUND_PRESETS.some(preset => preset.id === value); }
export function parseBackgroundPreference(value: string | null, legacyColor?: string): BackgroundPreference {
  const fallback: BackgroundPreference = { mode: "color", color: validBackground(legacyColor) ? legacyColor : undefined, dim: 24, chatTransparency: 55 };
  if (!value) return fallback;
  try {
    const stored: unknown = JSON.parse(value);
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return fallback;
    const candidate = stored as Record<string, unknown>;
    if (!["color", "preset", "image"].includes(String(candidate.mode))) return fallback;
    if (candidate.color !== undefined && !validBackground(candidate.color)) return fallback;
    if (candidate.mode === "preset" && !isBackgroundPreset(candidate.preset)) return fallback;
    if (typeof candidate.dim !== "number" || !Number.isFinite(candidate.dim) || candidate.dim < 0 || candidate.dim > 70) return fallback;
    const extras:Partial<BackgroundPreference>={};
    if(typeof candidate.imageId==='string'&&/^[a-f0-9]{64}$/.test(candidate.imageId))extras.imageId=candidate.imageId;
    for(const [key,max] of [['sidebarTransparency',80],['chatBlur',20],['sidebarBlur',20]] as const)if(typeof candidate[key]==='number'&&Number.isInteger(candidate[key])&&candidate[key]>=0&&candidate[key]<=max)extras[key]=candidate[key] as number;
    const slideshow=candidate.slideshow as Record<string,unknown>|undefined;
    if(slideshow&&typeof slideshow.enabled==='boolean'&&typeof slideshow.interval==='number'&&[30,60,120,300].includes(slideshow.interval))extras.slideshow={enabled:slideshow.enabled,interval:slideshow.interval};
    return { ...extras,mode: candidate.mode as BackgroundPreference["mode"], color: validBackground(candidate.color) ? candidate.color.toLowerCase() : undefined,
      preset: isBackgroundPreset(candidate.preset) ? candidate.preset : undefined, dim: candidate.dim,
      chatTransparency: typeof candidate.chatTransparency === "number" && Number.isInteger(candidate.chatTransparency) && candidate.chatTransparency >= 0 && candidate.chatTransparency <= 80 ? candidate.chatTransparency : 55 };
  } catch { return fallback; }
}
