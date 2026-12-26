export type ThemeMode = "auto" | "light" | "dark";

const STORAGE_KEY = "zhihu_backup_theme";
const listeners = new Set<() => void>();

let currentMode: ThemeMode = "auto";
let mediaQuery: MediaQueryList | null = null;

function readStoredMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "auto") return raw;
  } catch { /* ignore storage errors */ }
  return "auto";
}

export function resolveEffectiveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

function applyThemeToDocument(mode: ThemeMode): void {
  if (typeof document === "undefined") return;
  const effective = resolveEffectiveTheme(mode);
  document.documentElement.dataset.theme = effective;
  document.documentElement.dataset.themeMode = mode;
}

export function initTheme(): void {
  currentMode = readStoredMode();
  applyThemeToDocument(currentMode);

  if (typeof window !== "undefined" && typeof window.matchMedia === "function" && !mediaQuery) {
    mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      if (currentMode === "auto") {
        applyThemeToDocument("auto");
        for (const fn of listeners) fn();
      }
    };
    mediaQuery.addEventListener?.("change", onChange);
  }
}

export function getThemeMode(): ThemeMode {
  return currentMode;
}

export function setThemeMode(mode: ThemeMode): void {
  currentMode = mode;
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch { /* ignore */ }
  applyThemeToDocument(mode);
  for (const fn of listeners) fn();
}

export function cycleThemeMode(): ThemeMode {
  const next: ThemeMode = currentMode === "auto" ? "dark" : currentMode === "dark" ? "light" : "auto";
  setThemeMode(next);
  return next;
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
