import { render, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { LiveMarkdownTail } from "./liveMarkdownTail";
import { StreamingCodexMarkdown } from "./StreamingCodexMarkdown";

const DIRECTIVE = ':codex-file-citation{path="/owner/source.ts"}';

it("renders a file citation nested inside **bold** as a pill inside the strong", async () => {
  const value = `**${DIRECTIVE}**`;
  const view = render(<LiveMarkdownTail value={value} threadId="thread" />);
  await waitFor(() =>
    expect(
      view.container.querySelector("strong .native-file-citation"),
    ).not.toBeNull(),
  );
  expect(view.container.querySelector(".native-file-citation")).not.toBeNull();
  expect(view.container.querySelector("strong")).not.toBeNull();
  expect(view.container.querySelector("strong")?.textContent).not.toContain(
    ":codex-file-citation{",
  );
  expect(view.container.textContent).not.toContain(":codex-file-citation{");
});

it("renders a citation inside bold with surrounding text (word boundary)", async () => {
  const value = `**see ${DIRECTIVE} here**`;
  const view = render(<LiveMarkdownTail value={value} threadId="thread" />);
  await waitFor(() =>
    expect(
      view.container.querySelector("strong .native-file-citation"),
    ).not.toBeNull(),
  );
  const strong = view.container.querySelector("strong");
  expect(strong).not.toBeNull();
  // Bold keeps its surrounding words while the directive becomes a pill.
  expect(strong?.textContent).toContain("see");
  expect(strong?.textContent).toContain("here");
  expect(strong?.textContent).not.toContain(":codex-file-citation{");
});

it("renders a complete live GFM table as a table", () => {
  const value = "| Result | Value |\n|---|---|\n| rows | two |";
  const view = render(<LiveMarkdownTail value={value} threadId="thread" />);

  expect(view.container.querySelector("table")).not.toBeNull();
  expect(view.container.querySelector("tbody")?.textContent).toContain("rows");
});

it.each([
  ['```ts title="example.ts"', "```", "ts"],
  ["~~~ c++ file=demo.cpp", "~~~~", "c++"],
])(
  "keeps prose outside an annotated live code fence (%s)",
  (open, close, language) => {
    const source = `${open}\nconst value = 1;`;
    const view = render(<LiveMarkdownTail value={source} />);
    const code = `[data-language="${language}"] code`;
    expect(view.container.querySelector(code)?.textContent).toBe(
      "const value = 1;",
    );

    view.rerender(
      <LiveMarkdownTail value={`${source}\n${close}\n\n**Back to prose**`} />,
    );
    expect(view.container.querySelector(code)?.textContent).toBe(
      "const value = 1;",
    );
    expect(view.container.querySelector("strong")?.textContent).toBe(
      "Back to prose",
    );
    expect(
      view.container.querySelectorAll(".codex-native-code-fence"),
    ).toHaveLength(1);
  },
);

it("keeps an indented fence marker inside the live code it belongs to", () => {
  const view = render(
    <LiveMarkdownTail
      value={"  ```txt\n    ```\n  still code\n  ```\n\n**Prose**"}
    />,
  );
  expect(view.container.querySelector("code")?.textContent).toBe(
    "  ```\nstill code",
  );
  expect(view.container.querySelector("strong")?.textContent).toBe("Prose");
});

it.each([
  DIRECTIVE,
  "【/owner/source.ts†L8】",
])(
  "renders a citation directive split across a streaming segment boundary inside bold",
  async (directive) => {
    const full = `**${directive}**`;
    const cut = directive.length - 4;
    const segments = [full.slice(0, cut)];
    const current = full.slice(cut);
    const view = render(
      <StreamingCodexMarkdown segments={segments} current={current} threadId="thread" />,
    );
    await waitFor(() =>
      expect(
        view.container.querySelector("strong .native-file-citation"),
      ).not.toBeNull(),
    );
    expect(view.container.textContent).not.toContain(":codex-file-citation{");
  },
);
