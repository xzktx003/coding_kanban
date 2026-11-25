import { expect, it } from "vitest";
import { nestedScrollerOwnsInput } from "./transcriptNestedScroll";

function readOwnership(
  scrollTop: number,
  direction: "up" | "down",
  { reversed = false, contained = false, range = 240 } = {},
) {
  const viewport = document.createElement("div");
  const panel = document.createElement("div");
  const text = document.createElement("span");
  panel.style.overflowY = "auto";
  panel.style.overscrollBehaviorY = contained ? "contain" : "auto";
  if (reversed) {
    panel.style.display = "flex";
    panel.style.flexDirection = "column-reverse";
  }
  Object.defineProperties(panel, {
    scrollHeight: { value: 144 + range },
    clientHeight: { value: 144 },
  });
  panel.scrollTop = scrollTop;
  panel.append(text);
  viewport.append(panel);
  document.body.append(viewport);
  try {
    let owned: boolean | undefined;
    viewport.addEventListener("wheel", (event) => {
      owned = nestedScrollerOwnsInput(event, viewport, direction);
    });
    text.dispatchEvent(new Event("wheel", { bubbles: true }));
    return owned;
  } finally {
    viewport.remove();
  }
}

it("gives a regular scroll area the gesture until it reaches the requested edge", () => {
  expect(readOwnership(20, "up")).toBe(true);
  expect(readOwnership(0, "up")).toBe(false);
  expect(readOwnership(0, "down")).toBe(true);
  expect(readOwnership(240, "down")).toBe(false);
  expect(readOwnership(0, "down", { range: 0 })).toBe(false);
});

it("compares both signed ends of reverse command output", () => {
  const reversed = { reversed: true };
  expect(readOwnership(0, "up", reversed)).toBe(true);
  expect(readOwnership(-240, "up", reversed)).toBe(false);
  expect(readOwnership(-120, "down", reversed)).toBe(true);
  expect(readOwnership(0, "down", reversed)).toBe(false);
});

it("honors explicit scroll chaining containment even at an edge", () => {
  expect(readOwnership(0, "up", { contained: true })).toBe(true);
  expect(readOwnership(240, "down", { contained: true })).toBe(true);
});
