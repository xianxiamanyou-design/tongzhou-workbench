export const APPEARANCE_KEY = "relay-workspace-background";
export function validBackground(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}
export function savedBackground(storage: Pick<Storage, "getItem">): string | undefined {
  try {const value = storage.getItem(APPEARANCE_KEY); return validBackground(value) ? value.toLowerCase() : undefined;}
  catch { return undefined; }
}
export function applyBackground(value?: string) {
  // No arbitrary CSS, URLs, style text, or HTML from persisted preferences.
  if (validBackground(value)) {
    document.documentElement.style.setProperty("--workspace-tint", value);
    document.documentElement.dataset.customBackground = "true";
  } else {
    document.documentElement.style.removeProperty("--workspace-tint");
    delete document.documentElement.dataset.customBackground;
  }
}
