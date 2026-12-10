import { docsLinks } from "../docs-links.ts";
import type { BrokenCase, PassCase } from "./fixture.ts";

function reported(failures: string[], expected: string[]): string | null {
  return failures.join("\n") === expected.join("\n") ? null : `docs-links: got ${JSON.stringify(failures)}, want ${JSON.stringify(expected)}`;
}

const CODE_BLOCK_README = [
  "# Doc",
  "",
  "```sh",
  "[inside fenced](./fenced.md)",
  "```",
  "",
  "    [inside indented](./indented.md)",
  "",
  "An `[inside inline](./inline.md)` span and [outside](./outside.md).",
  "",
].join("\n");

export function docsLinksCases(): BrokenCase[] {
  return [
    {
      gate: docsLinks,
      label: "broken relative link",
      files: { "README.md": "[missing](does-not-exist.md)\n" },
      tracked: ["README.md"],
      postFail: (failures) => reported(failures, ["README.md:1: broken link -> does-not-exist.md", "1 broken of 1 checked"]),
    },
    {
      gate: docsLinks,
      label: "broken reference-style definition",
      files: {
        "README.md": "# Doc\n\n[target][ref]\n\n[ref]: ./does-not-exist.md\n",
      },
      tracked: ["README.md"],
      postFail: (failures) => reported(failures, ["README.md:5: broken link -> ./does-not-exist.md", "1 broken of 1 checked"]),
    },
    {
      gate: docsLinks,
      label: "broken link with a parenthesised title",
      files: { "README.md": "[missing](does-not-exist.md (see (1)))\n" },
      tracked: ["README.md"],
      postFail: (failures) => reported(failures, ["README.md:1: broken link -> does-not-exist.md", "1 broken of 1 checked"]),
    },
    {
      gate: docsLinks,
      label: "links in fenced, indented and inline code are not targets",
      files: { "README.md": CODE_BLOCK_README },
      tracked: ["README.md"],
      postFail: (failures) => reported(failures, ["README.md:9: broken link -> ./outside.md", "1 broken of 1 checked"]),
    },
  ];
}

export function docsLinksPassCases(): PassCase[] {
  return [
    {
      gate: docsLinks,
      label: "docs links: broken-looking links inside code blocks are ignored",
      files: { "README.md": CODE_BLOCK_README.replace(" and [outside](./outside.md)", "") },
      tracked: ["README.md"],
      postPass: (detail) => (detail === "0 checked, 0 broken" ? null : `docs-links: code-only page reported "${detail}"`),
    },
    {
      gate: docsLinks,
      label: "docs links: parenthesised titles, parenthesised URLs, images and reference definitions resolve",
      files: {
        "README.md": [
          '[a](present.md "see (1)")',
          "[b](present(1).md)",
          "![shot](present(1).md)",
          "[c][ref]",
          "",
          "[ref]: present-two.md",
          "",
        ].join("\n"),
        "present.md": "",
        "present(1).md": "",
        "present-two.md": "",
      },
      tracked: ["README.md"],
      postPass: (detail) => (detail === "4 checked, 0 broken" ? null : `docs-links: valid page reported "${detail}"`),
    },
  ];
}
