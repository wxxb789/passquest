import { executable, outputLines, run } from "../lib/process.ts";
import { fail, pass } from "../lib/types.ts";
import type { Gate } from "../lib/types.ts";

/**
 * Parses `git ls-files --eol` output and verifies that tracked files exist
 * (fails closed on 0 tracked files per harness-standard §5/§10.7) and that no
 * tracked text file carries CRLF or mixed line endings in the index.
 */
export function eolProblems(stdout: string): { tracked: number; textFiles: number; problems: string[] } {
  const lines = stdout.replace(/\r\n/g, "\n").split("\n").filter((line) => line.length > 0);
  if (lines.length === 0) {
    return {
      tracked: 0,
      textFiles: 0,
      problems: ["git ls-files --eol returned 0 tracked files (refusing vacuous pass)"],
    };
  }
  const problems: string[] = [];
  let textFiles = 0;
  for (const line of lines) {
    const tab = line.indexOf("\t");
    if (tab < 0) {
      problems.push(`unparseable git ls-files --eol line: ${line}`);
      continue;
    }
    const meta = line.slice(0, tab);
    const file = line.slice(tab + 1);
    const indexMatch = /\bi\/(\S+)/.exec(meta);
    if (!indexMatch) {
      problems.push(`${file}: missing index EOL field in "${meta}"`);
      continue;
    }
    const indexEol = indexMatch[1]!;
    if (indexEol === "-text" || indexEol === "none") continue;
    textFiles++;
    if (indexEol !== "lf") {
      problems.push(`${file}: index EOL is i/${indexEol}, want i/lf`);
    }
  }
  return { tracked: lines.length, textFiles, problems };
}

export const eol: Gate = {
  id: "eol",
  title: "index EOL (LF)",
  async run(ctx) {
    const result = await run(executable("git"), ["ls-files", "--eol"], { cwd: ctx.root });
    if (result.code !== 0) {
      return fail(["git ls-files --eol failed:", ...outputLines(result)]);
    }
    const { tracked, textFiles, problems } = eolProblems(result.stdout);
    if (problems.length > 0) return fail(problems);
    return pass(`${tracked} tracked files (${textFiles} text, all i/lf)`);
  },
};
