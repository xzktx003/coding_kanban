import { create } from "zustand";
import {
  createPerFieldStorage,
  createStorageSync,
  oneOf,
} from "@session/lib/perFieldStorage";

export type Theme = "light" | "dark" | "system";
export type Accent =
  | "default"
  | "ghibli"
  | "black"
  | "pink"
  | "blue"
  | "green"
  | "purple"
  | "orange";

interface ThemePreferences {
  theme: Theme;
  accent: Accent;
  starfield: boolean;
  backgroundImage: string | null;
}

interface ThemeState extends ThemePreferences {
  setTheme: (theme: Theme) => void;
  toggleTheme: () => void;
  setAccent: (accent: Accent) => void;
  setStarfield: (starfield: boolean) => void;
  setBackgroundImage: (backgroundImage: string | null) => void;
}

const storage = createPerFieldStorage<ThemePreferences>({
  legacyKey: "kanban.session.theme-storage",
  version: 1,
  defaults: {
    theme: "dark",
    accent: "default",
    starfield: false,
    backgroundImage: null,
  },
  validators: {
    theme: oneOf("light", "dark", "system"),
    accent: oneOf(
      "default",
      "ghibli",
      "black",
      "pink",
      "blue",
      "green",
      "purple",
      "orange",
    ),
    starfield: (value) => typeof value === "boolean",
    backgroundImage: (value) => value === null || typeof value === "string",
  },
  migrateLegacy(state, version) {
    // Version 0 used Ghibli as the default accent.
    return version < 1 && state.accent === "ghibli"
      ? { ...state, accent: "default" }
      : state;
  },
});

export const useThemeStore = create<ThemeState>((set, get) => {
  function choose(patch: Partial<ThemePreferences>) {
    storage.save(patch);
    set(patch);
  }

  return {
    ...storage.readAll(),
    setTheme: (theme) => choose({ theme }),
    toggleTheme: () => {
      const { theme } = get();
      const dark =
        theme === "system"
          ? window.matchMedia("(prefers-color-scheme: dark)").matches
          : theme === "dark";
      choose({ theme: dark ? "light" : "dark" });
    },
    setAccent: (accent) => choose({ accent }),
    setStarfield: (starfield) => choose({ starfield }),
    setBackgroundImage: (backgroundImage) => choose({ backgroundImage }),
  };
});

const sync = createStorageSync(() => {
  const patch = storage.changes(useThemeStore.getState());
  if (Object.keys(patch).length) useThemeStore.setState(patch);
}, storage.owns);

export const startThemeStorageSync = sync.start;
import.meta.hot?.dispose(() => sync.detach());
