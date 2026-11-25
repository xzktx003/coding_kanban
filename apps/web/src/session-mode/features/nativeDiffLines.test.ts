import { expect, it } from "vitest";
import { nativeDiffOpenLine } from "./nativeDiffLines";

it.each([
  {
    kind: "a replacement with surrounding lines",
    patch: "@@ -70,3 +90,3 @@\n before\n-old\n+new\n after\n",
    line: 90,
  },
  {
    kind: "a deletion with surviving context",
    patch: "@@ -40,2 +37,1 @@\r\n keep\r\n-remove\r\n",
    line: 37,
  },
  {
    kind: "a removal-only range followed by a new-side range",
    patch: "@@ -40 +37,0 @@\n-remove\n@@ -81 +78,2 @@\n keep\n+add\n",
    line: 78,
  },
  {
    kind: "a removal-only patch",
    patch: "@@ -40 +37,0 @@\n-remove\n",
    line: 40,
  },
  { kind: "a new file", patch: "@@ -0,0 +1,1 @@\n+new\n", line: 1 },
  { kind: "unavailable coordinates", patch: "+legacy summary\n", line: 1 },
])("locates $kind", ({ patch, line }) => {
  expect(nativeDiffOpenLine(patch)).toBe(line);
});
