import { existsSync } from "node:fs";
import path from "node:path";

import type { Root, RootContent } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { readEach, resolve } from "./repo.ts";

type MarkdownTarget = { url: string; line: number };

const parser = unified().use(remarkParse);
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** Code spans and fenced/indented blocks carry no link children, so their text is never visited. */
function collect(node: RootContent, found: MarkdownTarget[]): void {
  if (node.type === "link" || node.type === "image" || node.type === "definition") {
    found.push({ url: node.url, line: node.position?.start.line ?? 1 });
  }
  if ("children" in node) {
    for (const child of node.children) collect(child, found);
  }
}

function decode(target: string): string {
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

/**
 * Checks relative markdown links and images against the filesystem. External
 * URLs and anchors are ignored; the count is the number of local targets.
 */
export async function checkMarkdownLinks(root: string, tracked: string[]): Promise<{ checked: number; broken: string[] }> {
  const markdown = tracked.filter((file) => file.endsWith(".md"));
  let checked = 0;
  const broken: string[] = [];
  const contents = await readEach(root, markdown);
  for (const [index, file] of markdown.entries()) {
    const bytes = contents[index];
    if (bytes === null) {
      // The list is a snapshot taken once per run: a file removed since then is not a failure.
      if (existsSync(resolve(root, file))) broken.push(`${file}: unreadable`);
      continue;
    }
    const text = bytes.toString("utf8");
    const directory = path.dirname(resolve(root, file));
    const tree: Root = parser.parse(text);
    const found: MarkdownTarget[] = [];
    for (const child of tree.children) collect(child, found);
    for (const { url, line } of found) {
      // Strip query and fragment before decoding, so an encoded `?` or `#` stays in the filename.
      const target = decode(url.split(/[?#]/, 1)[0]);
      // Any scheme or a protocol-relative `//host` URL is external; only relative paths reach the filesystem.
      if (!target || target.startsWith("//") || SCHEME.test(target)) continue;
      checked++;
      const absolute = target.startsWith("/")
        ? path.join(root, target.slice(1))
        : path.resolve(directory, target);
      if (!existsSync(absolute)) {
        broken.push(`${file}:${line}: broken link -> ${url}`);
      }
    }
  }
  return { checked, broken };
}
