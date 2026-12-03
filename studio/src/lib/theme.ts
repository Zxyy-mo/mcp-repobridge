import * as React from "react";

export type ColorSchemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

const STORAGE_KEY = "studio-color-scheme";

function getSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function readStoredPreference(): ColorSchemePreference {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    if (value === "light" || value === "dark") return value;
  } catch {
    // Ignore restricted storage.
  }
  return "system";
}

function applyColorSchemeMeta(pref: ColorSchemePreference): void {
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) {
    meta.setAttribute("content", pref === "system" ? "light dark" : pref);
  }
}

export function useColorScheme(): {
  preference: ColorSchemePreference;
  resolved: ResolvedTheme;
  toggle: () => void;
} {
  const [preference, setPreference] = React.useState<ColorSchemePreference>(() => readStoredPreference());
  const [systemTheme, setSystemTheme] = React.useState<ResolvedTheme>(() => getSystemTheme());

  React.useEffect(() => {
    applyColorSchemeMeta(preference);
  }, [preference]);

  React.useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onMediaChange = (event: MediaQueryListEvent) => {
      setSystemTheme(event.matches ? "dark" : "light");
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) {
        const next = readStoredPreference();
        setPreference(next);
        applyColorSchemeMeta(next);
      }
    };
    media.addEventListener("change", onMediaChange);
    window.addEventListener("storage", onStorage);
    return () => {
      media.removeEventListener("change", onMediaChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const resolved: ResolvedTheme = preference === "system" ? systemTheme : preference;

  const toggle = React.useCallback(() => {
    const currentSystem = getSystemTheme();
    const target: ResolvedTheme = resolved === "dark" ? "light" : "dark";
    const nextPref: ColorSchemePreference = target === currentSystem ? "system" : target;
    try {
      if (nextPref === "system") {
        localStorage.removeItem(STORAGE_KEY);
      } else {
        localStorage.setItem(STORAGE_KEY, nextPref);
      }
    } catch {
      // Theme still applies in-memory even if persistence is blocked.
    }
    setPreference(nextPref);
    applyColorSchemeMeta(nextPref);
  }, [resolved]);

  return { preference, resolved, toggle };
}
