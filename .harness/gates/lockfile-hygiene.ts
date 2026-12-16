import { existsSync } from "node:fs";

import { readText, resolve } from "../lib/repo.ts";
import { fail, pass } from "../lib/types.ts";
import type { Gate } from "../lib/types.ts";

const LOCKFILES = ["bun.lock", "pnpm-lock.yaml", "package-lock.json", "yarn.lock"] as const;

const FORBIDDEN_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "corporate mirror URL (visualstudio.com)", pattern: /visualstudio\.com/i },
  { label: "corporate mirror URL (pkgs.dev.azure.com)", pattern: /pkgs\.dev\.azure\.com/i },
  { label: "corporate mirror URL (dev.azure.com)", pattern: /dev\.azure\.com/i },
  { label: "corporate mirror URL (packagefeedproxy)", pattern: /packagefeedproxy/i },
  { label: "corporate mirror URL (microsoft.io)", pattern: /microsoft\.io/i },
  { label: "corporate mirror URL (ms-feed)", pattern: /ms-feed/i },
  { label: "deprecated SHA-1 integrity hash", pattern: /\bsha1-[A-Za-z0-9+/=]{20,}/ },
];

export function scanLockfileText(file: string, text: string): string[] {
  const problems: string[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    for (const { label, pattern } of FORBIDDEN_PATTERNS) {
      if (pattern.test(line)) {
        problems.push(`${file}:${index + 1}: ${label}`);
      }
    }
    // Non-npmjs tarball URLs in pnpm-lock.yaml / lockfiles
    if (/\btarball:\s*https?:\/\//i.test(line) && !/registry\.npmjs\.org/i.test(line)) {
      problems.push(`${file}:${index + 1}: non-npmjs tarball URL`);
    }
  }
  return problems;
}

export const lockfileHygiene: Gate = {
  id: "lockfile-hygiene",
  title: "lockfile hygiene",
  async run(ctx) {
    const present = LOCKFILES.filter((file) => existsSync(resolve(ctx.root, file)));
    if (present.length === 0) {
      return fail([`no committed JS/TS lockfile found (expected one of: ${LOCKFILES.join(", ")})`]);
    }
    const problems: string[] = [];
    for (const file of present) {
      const text = readText(ctx.root, file);
      problems.push(...scanLockfileText(file, text));
    }
    if (problems.length > 0) return fail(problems);
    return pass(`${present.join(", ")}, 0 mirror URLs or sha1 entries`);
  },
};
