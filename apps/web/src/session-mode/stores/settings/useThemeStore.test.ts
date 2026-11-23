import { beforeEach, expect, it, vi } from "vitest";

const legacyKey = "kanban.session.theme-storage";
const themeKey = legacyKey + ".v1.theme";

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

it("restores the existing appearance and stores only the fields explicitly selected", async () => {
  const backgroundImage = "data:image/png;base64,fixture";
  const legacy = JSON.stringify({
    version: 1,
    state: {
      theme: "light",
      accent: "ghibli",
      starfield: true,
      backgroundImage,
    },
  });
  localStorage.setItem(legacyKey, legacy);
  const { useThemeStore } = await import("./useThemeStore");
  expect(useThemeStore.getState()).toMatchObject({
    theme: "light",
    accent: "ghibli",
    starfield: true,
    backgroundImage,
  });

  useThemeStore.getState().setTheme("dark");
  expect(localStorage.getItem(themeKey)).toBe('"dark"');
  expect(localStorage.getItem(legacyKey)).toBe(legacy);

  vi.resetModules();
  const reopened = (await import("./useThemeStore")).useThemeStore;
  expect(reopened.getState()).toMatchObject({
    theme: "dark",
    accent: "ghibli",
    starfield: true,
    backgroundImage,
  });
});

it("uses the valid legacy system choice when a stored color mode is invalid", async () => {
  localStorage.setItem(
    legacyKey,
    JSON.stringify({
      version: 0,
      state: { theme: "system", accent: "ghibli" },
    }),
  );
  localStorage.setItem(themeKey, '"unknown"');
  const { useThemeStore } = await import("./useThemeStore");
  expect(useThemeStore.getState()).toMatchObject({
    theme: "system",
    accent: "default",
  });
});
