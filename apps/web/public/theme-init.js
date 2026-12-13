// Restore before first paint without weakening the self-only script policy.
try {
  const theme = localStorage.getItem("relay-theme");
  document.documentElement.dataset.theme = theme === "dark" || theme === "light" ? theme : "system";
  const color = localStorage.getItem("relay-workspace-background");
  if (typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)) {
    document.documentElement.style.setProperty("--workspace-tint", color);
    document.documentElement.dataset.customBackground = "true";
  }
} catch { /* CSS follows the operating system when storage is unavailable. */ }
