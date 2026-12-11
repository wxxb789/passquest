import path from "node:path";

import type { ProviderStub } from "../lib/desktop-page.ts";
import { stringField } from "../lib/json.ts";
import { resultText, tail } from "../lib/process.ts";
import type { RunResult } from "../lib/process.ts";

export const ARMS = ["adhoc", "self-signed", "project"] as const;
export type ArmId = (typeof ARMS)[number];
export const KEYCHAINS = ["experiment", "login"] as const;
type KeychainMode = (typeof KEYCHAINS)[number];
export const OUTPUT_TAIL_LINES = 60;

export interface Options {
  aRoot: string;
  bRoot: string;
  out: string;
  arms: ArmId[];
  keychain: KeychainMode | null;
  selfCheck: boolean;
  help: boolean;
  error: string | null;
}

export function parseArgs(argv: readonly string[]): Options {
  const options: Options = { aRoot: "", bRoot: "", out: "", arms: [], keychain: null, selfCheck: false, help: false, error: null };
  const arms: ArmId[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? "";
    if (arg === "--help" || arg === "-h") return { ...options, help: true };
    if (arg === "--self-check") {
      options.selfCheck = true;
      continue;
    }
    if (arg === "--a-root" || arg === "--b-root" || arg === "--out" || arg === "--arms" || arg === "--keychain") {
      const next = argv[++index];
      if (next === undefined || next === "") return { ...options, error: `${arg} needs a value` };
      if (arg === "--a-root") options.aRoot = next;
      else if (arg === "--b-root") options.bRoot = next;
      else if (arg === "--out") options.out = next;
      else if (arg === "--keychain") {
        if (!(KEYCHAINS as readonly string[]).includes(next)) return { ...options, error: `--keychain ${next} is not one of ${KEYCHAINS.join(", ")}` };
        options.keychain = next as KeychainMode;
      } else {
        for (const name of next.split(",")) {
          if (!(ARMS as readonly string[]).includes(name)) return { ...options, error: `--arms ${name} is not one of ${ARMS.join(", ")}` };
          arms.push(name as ArmId);
        }
        if (arms.length > 1) return { ...options, error: `--arms takes exactly one arm (${arms.join(", ")} given); this tool runs one arm per job, against one keychain` };
      }
      continue;
    }
    return { ...options, error: `unknown argument '${arg}'` };
  }
  options.arms = arms;
  if (!options.selfCheck && !options.help) {
    if (options.aRoot === "") return { ...options, error: "--a-root <dir> is required" };
    if (options.bRoot === "") return { ...options, error: "--b-root <dir> is required" };
    if (options.out === "") return { ...options, error: "--out <file> is required" };
    if (options.arms.length === 0) return { ...options, error: `--arms <one of ${ARMS.join(", ")}> is required` };
    if (options.keychain === null) return { ...options, error: `--keychain <${KEYCHAINS.join("|")}> is required` };
  }
  return options;
}

export const generatedKeys: string[] = [];
export const signingPassphrases: string[] = [];

export function redact(text: string): string {
  let out = text;
  for (const key of generatedKeys) out = out.split(key).join("<key-bytes-redacted>");
  for (const phrase of signingPassphrases) {
    if (phrase !== "") out = out.split(phrase).join("<passphrase-redacted>");
  }
  return out;
}

export class Checker {
  private readonly failures: string[] = [];
  private passed = 0;

  check(key: string, ok: boolean, observed: string, failure = ""): boolean {
    if (ok) {
      this.passed += 1;
      console.log(`[assert] ${key}: pass — ${redact(observed)}`);
      return true;
    }
    const reason = failure === "" ? observed : failure;
    this.failures.push(`${key}: ${reason}`);
    console.log(`[assert] ${key}: FAIL — ${redact(reason)}`);
    return false;
  }

  fail(message: string): void {
    this.failures.push(message);
    console.log(`[assert] FAIL — ${redact(message)}`);
  }

  get ok(): boolean {
    return this.failures.length === 0;
  }

  get list(): string[] {
    return [...this.failures];
  }

  summary(label: string): void {
    console.log(`[summary] ${label}: ${this.passed} assertion(s) passed, ${this.failures.length} failed`);
    for (const failure of this.failures) console.log(`[summary]   FAIL ${redact(failure)}`);
  }
}

export function observedHead(result: RunResult, limit = 4): string {
  const text = resultText(result).trim();
  if (text === "") return "(no output)";
  return redact(text.split("\n").slice(0, limit).join(" | "));
}

export function observedTail(result: RunResult, limit = 60): string {
  const text = resultText(result).trim();
  if (text === "") return "(no output)";
  const lines = text.split("\n");
  const omitted = lines.length - limit;
  const shown = lines.slice(Math.max(0, omitted)).join(" | ");
  return redact(omitted > 0 ? `(${omitted} earlier line(s) omitted) ${shown}` : shown);
}

export function quotedPaths(text: string): string[] {
  return [...text.matchAll(/"([^"\n]+)"/g)].map((match) => match[1]!);
}

export interface AclEntry {
  authorizations: string[];
  description: string;
  /** The dump prints "any application" as `applications: <null>` (keychain_utilities.c). */
  applications: number | "any";
  requirements: string[];
}

export interface DumpItem {
  found: boolean;
  block: string;
  entries: AclEntry[];
  partitions: string[];
  partitionEntry: boolean;
  anyApplication: boolean;
  requirements: { entry: number; requirement: string }[];
}

function attributeOf(block: string, tag: string): string | null {
  const match = new RegExp(`^[ \\t]*"${tag}"<blob>="(.*)"[ \\t]*$`, "m").exec(block);
  return match === null ? null : match[1]!;
}

export function parseDumpItem(text: string, service: string, account: string): DumpItem {
  const empty: DumpItem = { found: false, block: "", entries: [], partitions: [], partitionEntry: false, anyApplication: false, requirements: [] };
  for (const block of text.split(/^(?=keychain: )/m)) {
    if (attributeOf(block, "svce") !== service) continue;
    if (attributeOf(block, "acct") !== account) continue;
    const entries: AclEntry[] = [];
    let current: AclEntry | null = null;
    let inAccess = false;
    for (const line of block.split("\n")) {
      if (/^access: [0-9]+ entries$/.test(line)) {
        inAccess = true;
        continue;
      }
      if (!inAccess) continue;
      if (/^    entry [0-9]+:$/.test(line)) {
        current = { authorizations: [], description: "", applications: 0, requirements: [] };
        entries.push(current);
        continue;
      }
      if (current === null) continue;
      const authorizations = /^        authorizations \(([0-9]+)\):(.*)$/.exec(line);
      if (authorizations !== null) {
        current.authorizations = authorizations[2]!.trim().split(/\s+/).filter((tag) => tag !== "");
        continue;
      }
      const description = /^        description: (.*)$/.exec(line);
      if (description !== null) {
        current.description = description[1]!;
        continue;
      }
      const applications = /^        applications \(([0-9]+)\):$/.exec(line);
      if (applications !== null) {
        current.applications = Number.parseInt(applications[1]!, 10);
        continue;
      }
      if (line === "        applications: <null>") {
        current.applications = "any";
        continue;
      }
      const requirement = /^                requirement: (.*)$/.exec(line);
      if (requirement !== null) current.requirements.push(requirement[1]!);
    }
    const partitions: string[] = [];
    const requirements: { entry: number; requirement: string }[] = [];
    let partitionEntry = false;
    let anyApplication = false;
    entries.forEach((entry, index) => {
      if (entry.authorizations.includes("partition_id")) {
        partitionEntry = true;
        if (entry.description !== "<NULL>" && entry.description !== "" && !entry.description.startsWith("invalid partition ID:")) {
          for (const value of entry.description.split(",")) {
            const trimmed = value.trim();
            if (trimmed !== "") partitions.push(trimmed);
          }
        }
      } else if (entry.authorizations.includes("decrypt") && entry.applications === "any") {
        anyApplication = true;
      }
      for (const reqText of entry.requirements) {
        if (reqText !== "none") requirements.push({ entry: index, requirement: reqText });
      }
    });
    return { found: true, block, entries, partitions, partitionEntry, anyApplication, requirements };
  }
  return empty;
}

export function buildGuardProblem(aCdhash: string, bCdhash: string): string | null {
  if (aCdhash === "" || bCdhash === "") return "a build carries no cdhash; codesign -dvvv printed none";
  if (aCdhash.toLowerCase() === bCdhash.toLowerCase()) {
    return `the two builds carry the same cdhash ${aCdhash}; every real upgrade has different ones, so the experiment would prove nothing (the documented fallback is a content divergence in B's scratch copy, never a silently accepted experiment)`;
  }
  return null;
}

export function itemGuardProblem(item: DumpItem): string | null {
  if (!item.found) return "the item is not in the dump";
  if (item.partitionEntry && item.partitions.length === 0) {
    return "the item carries a partition entry whose value cannot be read (an unparsable description counts as none), so the simulated allow would use a value nobody wants";
  }
  return null;
}

export function partitionGuardProblem(computed: string, stored: string | null): string | null {
  if (computed === "") return "the build carries no cdhash, so its cdhash: partition id cannot be computed";
  if (stored === null || stored === "") return "the dump shows no partition value for the build";
  if (computed.toLowerCase() !== stored.toLowerCase()) {
    return `codesign computes ${computed} for the build, but the keychain stored ${stored}; the simulated allow would use a value the running process does not have`;
  }
  return null;
}

function requirementMatches(designated: string, requirement: string): { matches: boolean; method: string } {
  const normal = (text: string): string => text.replace(/\s+/g, " ").trim();
  const dr = normal(designated);
  const req = normal(requirement);
  if (dr === req) return { matches: true, method: "exact" };
  const cdhashes = (text: string): string[] => [...text.matchAll(/cdhash H"([0-9a-fA-F]+)"/g)].map((match) => match[1]!.toLowerCase());
  const wanted = cdhashes(dr);
  const have = cdhashes(req);
  if (wanted.length > 0 && wanted.some((value) => have.includes(value))) return { matches: true, method: "cdhash" };
  return { matches: false, method: "none" };
}

interface Classification {
  partition: "admitted" | "absent" | "none" | "unknown";
  application: "admitted-any" | "admitted-requirement" | "refused" | "unknown";
  requirementMatch: string;
  refusesBy: "partition" | "application" | "both" | "neither" | "unknown";
  detail: string;
}

export function decryptAclAdmits(item: DumpItem, designatedRequirement: string): boolean {
  return item.entries
    .filter((entry) => entry.authorizations.includes("decrypt"))
    .some((entry) => entry.requirements.some((requirement) => requirement !== "none" && requirementMatches(designatedRequirement, requirement).matches));
}

export function classifyRefusal(item: DumpItem, partitionId: string | null, designatedRequirement: string | null): Classification {
  const partition =
    !item.partitionEntry
      ? "none"
      : partitionId === null || partitionId === ""
        ? "unknown"
        : item.partitions.some((value) => value.toLowerCase() === partitionId.toLowerCase())
          ? "admitted"
          : "absent";
  let application: Classification["application"];
  let requirementMatch = "none";
  const decryptRequirements = item.entries
    .filter((entry) => entry.authorizations.includes("decrypt"))
    .flatMap((entry) => entry.requirements.filter((requirement) => requirement !== "none"));
  if (item.anyApplication) {
    application = "admitted-any";
  } else if (decryptRequirements.length === 0 || designatedRequirement === null || designatedRequirement === "") {
    application = "unknown";
  } else {
    let admitted = false;
    for (const requirement of decryptRequirements) {
      const match = requirementMatches(designatedRequirement, requirement);
      if (match.matches) {
        admitted = true;
        requirementMatch = match.method;
        break;
      }
    }
    application = admitted ? "admitted-requirement" : "refused";
  }
  const partitionOk = partition === "admitted" || partition === "none";
  const applicationOk = application === "admitted-any" || application === "admitted-requirement";
  let refusesBy: Classification["refusesBy"];
  if (partitionOk && applicationOk) refusesBy = "neither";
  else if (partitionOk && application === "refused") refusesBy = "application";
  else if (applicationOk && partition === "absent") refusesBy = "partition";
  else if (partition === "absent" && application === "refused") refusesBy = "both";
  else refusesBy = "unknown";
  const partitionText =
    partition === "none"
      ? "the item carries no partition entry, so no partition list weighs on the read"
      : `the partition list ${partition === "admitted" ? "admits" : partition === "absent" ? "does not admit" : "is unknown for"} ${partitionId ?? "(no id)"}`;
  const applicationText =
    application === "admitted-any"
      ? "any application (the decrypt entry names no requirements)"
      : application === "admitted-requirement"
        ? `a requirement matching the designated requirement (${requirementMatch})`
        : application === "refused"
          ? "specific requirements that do not match the designated requirement"
          : "unknown";
  const detail = `${partitionText}; the decrypt entry's application list is ${applicationText}`;
  return { partition, application, requirementMatch, refusesBy, detail };
}

export interface RootRecord {
  label: string;
  root: string;
  commit: string;
  status: string;
  goarch: string;
  dmg: { name: string; path: string; bytes: number; sha256: string };
}

export interface SignatureRecord {
  designatedRequirement: string;
  implied: boolean;
  requirementOutput: string;
  identifier: string;
  cdhash: string;
  teamIdentifier: string;
  authorities: string[];
  signature: string;
  dvvOutput: string;
  dvvvOutput: string;
  computedPartition: string;
}

interface AgentSample {
  at: string;
  lines: string[];
}

export interface AgentScan {
  probes: number;
  error: string | null;
  matches: AgentSample[];
}

interface LaunchRecord {
  where: string;
  kind: "ok" | "killed" | "failed";
  value: unknown;
  messages: string[];
  outputTail: string;
  agentScan: AgentScan;
}

export interface ItemRecord {
  found: boolean;
  block: string;
  partitions: string[];
  partitionEntry: boolean;
  anyApplication: boolean;
  requirements: { entry: number; requirement: string }[];
  entryCount: number;
}

interface SecurityAgentRecord {
  found: string[];
  killed: boolean;
  left: string[];
  respawned: boolean;
}

export interface ReadRecord {
  outcome: "read" | "refused" | "blocked" | "failed" | "not-run";
  detail: string;
  providerCarriedKey: boolean;
  bInDecryptAcl?: boolean;
  launch: LaunchRecord;
  classification?: Classification;
  securityAgent?: SecurityAgentRecord;
}

export interface PartitionListWrite {
  command: string;
  exit: number;
  outputTail: string;
}

interface SignRecord {
  where: string;
  signer: string;
  exit: number;
  output: string;
}

export interface SigningSignUse {
  where: string;
  before: string[];
  during: string[];
  setExit: number;
  unlockExit: number;
  restoreExit: number | null;
  restored: boolean | null;
}

interface SigningKeychainRecord {
  path: string;
  password: string;
  created: boolean;
  uses: SigningSignUse[];
  deleted: boolean | null;
  deleteExit: number | null;
}

export type ArmAllow =
  | { skipped: string }
  | {
      bService: string;
      bKeySha256: string;
      bItem: ItemRecord;
      bPartition: string;
      bPartitionComputed: string;
      list: string;
      command: string;
      exit: number;
      itemAfterAllow: ItemRecord;
      reread: ReadRecord;
      expected: string;
    };

export interface ArmRecord {
  id: ArmId;
  signingKeychain: "none" | "temporary";
  credentialKeychain: KeychainMode;
  signs: SignRecord[];
  identity: {
    kind: "none" | "self-signed" | "project";
    cn?: string;
    source?: string;
    sha1?: string;
    couldNotSign?: boolean;
    partitionList?: PartitionListWrite;
  };
  skipped?: string;
  service: string;
  account: string;
  keySha256: string;
  a: SignatureRecord;
  b: SignatureRecord;
  drSame: boolean;
  login?: { before: { service: string; exit: number }; after: { service: string; exit: number }[] };
  store: { stored: boolean; launch: LaunchRecord };
  itemAfterStore: ItemRecord;
  read: ReadRecord;
  itemAfterRead: ItemRecord;
  allow?: ArmAllow;
  third?: {
    versionBefore: string;
    versionAfter: string;
    signature: SignatureRecord;
    read: ReadRecord;
    expected: string;
    drEqualsB: boolean;
  };
  failures: string[];
}

export interface ExperimentRecord {
  tool: string;
  goal: string;
  startedAt: string;
  endedAt: string | null;
  platform: { swVers: string; machine: string };
  runs: { a?: RootRecord; b?: RootRecord };
  keychain: {
    variant: KeychainMode;
    path: string;
    password: string;
    defaultBefore: string | null;
    searchListBefore: string[] | null;
    defaultDuring: string | null;
    searchListDuring: string[] | null;
    defaultAfter: string | null;
    searchListAfter: string[] | null;
    deleted: boolean;
    loginPath: string;
    loginResidue: { service: string; found: number; deleted: boolean }[];
    loginCleanup: { service: string; lookedUp: number; deleted: number | null }[];
    signing: SigningKeychainRecord;
  };
  guards: { buildsDiffer: boolean | null; aCdhash: string; bCdhash: string; log: { prints: number; keyBytes: number } };
  arms: ArmRecord[];
  failures: string[];
  notes: string[];
  status: string;
}

export interface LaunchOutcome {
  kind: "ok" | "killed" | "failed";
  value: unknown;
  output: string;
  messages: string[];
  agentScan: AgentScan;
}

export interface Ctx {
  keychainMode: KeychainMode;
  temp: string;
  keychain: string;
  provider: ProviderStub;
  registry: string;
  record: ExperimentRecord;
  checker: Checker;
  a: RootRecord;
  b: RootRecord;
  stopReason: string | null;
  guardsDone: boolean;
  loginPath: string;
  signingKeychain: string | null;
}

export class StopRun extends Error {}

export class ArmFailure extends Error {}

/**
 * codesign prints a stored requirement as `designated => …` and an implied one (ad-hoc code) as a
 * source comment, `# designated => cdhash H"…"` (CODESIGN(1), -r, --requirements).
 */
export function parseDesignatedRequirement(text: string): { designatedRequirement: string; implied: boolean } {
  const match = /^\s*(#)?\s*designated => (.*)$/m.exec(text);
  if (match === null) return { designatedRequirement: "", implied: false };
  return { designatedRequirement: match[2]!.trim(), implied: match[1] !== undefined };
}

export function requirementProblem(fields: { designatedRequirement: string; implied: boolean }, explicitRequired: boolean): string | null {
  if (fields.designatedRequirement === "") return "codesign -d -r- printed no designated requirement";
  if (explicitRequired && fields.implied) {
    return "codesign prints the designated requirement as a source comment, the implied one, so the signature carries none: the re-sign did not take";
  }
  return null;
}

export function signatureOf(requirement: RunResult, dvv: RunResult, dvvv: RunResult): SignatureRecord {
  const requirementText = resultText(requirement);
  const fieldText = `${resultText(dvv)}\n${resultText(dvvv)}`;
  const fields = (name: string): string => new RegExp(`^${name}=(.*)$`, "m").exec(fieldText)?.[1]?.trim() ?? "";
  const cdhash = fields("CDHash");
  const parsed = parseDesignatedRequirement(requirementText);
  return {
    designatedRequirement: parsed.designatedRequirement,
    implied: parsed.implied,
    requirementOutput: requirementText.trim(),
    identifier: fields("Identifier"),
    cdhash,
    teamIdentifier: fields("TeamIdentifier"),
    authorities: [...fieldText.matchAll(/^Authority=(.*)$/gm)].map((match) => match[1]!.trim()),
    signature: fields("Signature"),
    dvvOutput: resultText(dvv).trim(),
    dvvvOutput: resultText(dvvv).trim(),
    computedPartition: cdhash === "" ? "" : `cdhash:${cdhash.toLowerCase()}`,
  };
}

export function launchRecord(outcome: LaunchOutcome | null, where: string): LaunchRecord {
  const empty: AgentScan = { probes: 0, error: null, matches: [] };
  if (outcome === null) {
    return { where, kind: "failed", value: null, messages: ["the launch produced no outcome"], outputTail: "", agentScan: empty };
  }
  return {
    where,
    kind: outcome.kind,
    value: outcome.value,
    messages: outcome.messages.map((message) => redact(message)),
    outputTail: tail(redact(outcome.output), OUTPUT_TAIL_LINES),
    agentScan: {
      probes: outcome.agentScan.probes,
      error: outcome.agentScan.error === null ? null : redact(outcome.agentScan.error),
      matches: outcome.agentScan.matches.map((sample) => ({ at: sample.at, lines: sample.lines.map((line) => redact(line)) })),
    },
  };
}

export function itemRecord(item: DumpItem): ItemRecord {
  return {
    found: item.found,
    block: item.block,
    partitions: item.partitions,
    partitionEntry: item.partitionEntry,
    anyApplication: item.anyApplication,
    requirements: item.requirements,
    entryCount: item.entries.length,
  };
}

export function agentSummary(scan: AgentScan): string {
  if (scan.matches.length === 0) {
    return `the SecurityAgent sampler saw none in ${scan.probes} probe(s)${scan.error === null ? "" : ` (${scan.error})`}`;
  }
  const last = scan.matches[scan.matches.length - 1]!;
  return `the SecurityAgent sampler saw a SecurityAgent in ${scan.matches.length} of ${scan.probes} probe(s), last at ${last.at}: ${last.lines.join(" | ")}`;
}

export function classifyRead(outcome: LaunchOutcome, key: string, provider: ProviderStub, where: string): ReadRecord {
  const record = launchRecord(outcome, where);
  const seen = outcome.agentScan.matches.length > 0;
  if (outcome.kind !== "ok") {
    const observed = `the launch ended ${outcome.kind} (${outcome.messages.join("; ") || "no failure line"}) and ${agentSummary(outcome.agentScan)}`;
    return {
      outcome: seen ? "blocked" : "failed",
      detail: seen ? `${observed}; a read that did not complete while a SecurityAgent was up is the prompt path` : observed,
      providerCarriedKey: false,
      launch: record,
    };
  }
  const state = stringField(outcome.value, "state") ?? "";
  const carried = provider.received.some((request) => request.authorization === `Bearer ${key}`);
  if (state === "present") {
    return carried
      ? { outcome: "read", detail: "the row showed present and the loopback stub received the key bytes", providerCarriedKey: true, launch: record }
      : { outcome: "failed", detail: "the row showed present but the loopback stub never received the key bytes", providerCarriedKey: false, launch: record };
  }
  const bar = stringField(outcome.value, "errorBar") ?? "";
  const barText = bar === "" ? "" : ` (the window's error bar reads ${JSON.stringify(bar)})`;
  if (state === "missing") {
    return {
      outcome: "refused",
      detail: `the row stayed missing${barText}; the dump decides which check refused`,
      providerCarriedKey: false,
      launch: record,
    };
  }
  if (state === "no-row" || state === "no-credential") {
    const stuck =
      state === "no-row"
        ? "the window never rendered the provider row inside its own 15 s bound"
        : "the window never showed the credential state inside its own 20 s bound";
    const detail = `${stuck}${barText}; ${agentSummary(outcome.agentScan)}`;
    return {
      outcome: seen ? "blocked" : "failed",
      detail: seen ? `${detail}; a read that did not complete while a SecurityAgent was up is the prompt path` : detail,
      providerCarriedKey: false,
      launch: record,
    };
  }
  return { outcome: "failed", detail: `the window reported state ${JSON.stringify(state)}${barText}`, providerCarriedKey: false, launch: record };
}

export function keychainPaths(mode: KeychainMode, loginPath: string, temp: string): { credential: string; signing: string } {
  return {
    credential: mode === "login" ? loginPath : path.join(temp, "experiment.keychain"),
    signing: path.join(temp, "signing.keychain"),
  };
}

export function commonNameOf(subjectOutput: string): string | null {
  const match = /CN\s*=\s*([^,\n/]+)/.exec(subjectOutput);
  return match === null ? null : match[1]!.trim();
}

export function findIdentityLines(output: string): { sha1: string; label: string }[] {
  return [...output.matchAll(/^[ \t]*[0-9]+\)[ \t]+([0-9A-Fa-f]{40})[ \t]+"([^"]*)"/gm)].map((match) => ({
    sha1: match[1]!.toLowerCase(),
    label: match[2]!,
  }));
}

export function securityAgents<T extends { command: string }>(items: readonly T[]): T[] {
  return items.filter((entry) => (entry.command.split(" ")[0] ?? "").endsWith("/SecurityAgent") || entry.command === "SecurityAgent");
}

/** launchd holds SecurityAgent as an on-demand service: a pid after the kill that was not there before is a respawn. */
export function agentRespawned(found: readonly string[], left: readonly string[]): boolean {
  const pids = new Set(found.map((line) => line.split(" ")[0]!));
  return left.some((line) => !pids.has(line.split(" ")[0]!));
}

export function armServices(arm: ArmRecord): string[] {
  const allow = arm.allow;
  return [arm.service, ...(allow === undefined || "skipped" in allow ? [] : [allow.bService])];
}
