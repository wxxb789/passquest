import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { killTree, listProcesses } from "../lib/desktop.ts";
import { cleanEnv, sleep, STUB_PROVIDER } from "../lib/desktop-page.ts";
import { loggedRun, resultText, run, tail } from "../lib/process.ts";
import type { RunResult } from "../lib/process.ts";
import {
  agentRespawned,
  ArmFailure,
  armServices,
  Checker,
  commonNameOf,
  findIdentityLines,
  itemRecord,
  keychainPaths,
  observedHead,
  observedTail,
  OUTPUT_TAIL_LINES,
  parseDumpItem,
  quotedPaths,
  redact,
  requirementProblem,
  securityAgents,
  signatureOf,
  signingPassphrases,
} from "./keychain-experiment-logic.ts";
import type {
  ArmId,
  ArmRecord,
  Ctx,
  DumpItem,
  ExperimentRecord,
  ItemRecord,
  PartitionListWrite,
  ReadRecord,
  RootRecord,
  SignatureRecord,
  SigningSignUse,
} from "./keychain-experiment-logic.ts";

export const ACCOUNT = `api-key:${STUB_PROVIDER}`;
/** A codesign that waits on a Keychain prompt nobody can answer must not hold the job to its own timeout. */
export const SIGN_TIMEOUT_MS = 60_000;
/** The same bound for the finally's deletes, which can meet a prompt on items the run did not create. */
const CLEANUP_TIMEOUT_MS = 30_000;

export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(cleanEnv())) {
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...extra };
}

export async function tool(command: string, args: readonly string[], extra: Record<string, string> = {}): Promise<RunResult> {
  return loggedRun(command, [...args], { env: childEnv(extra), replaceEnv: true });
}

/** `tool` under a deadline so a Keychain prompt nobody can answer never hangs the CI job past upload. */
async function boundedTool(command: string, args: readonly string[], timeoutMs: number): Promise<RunResult & { timedOut: boolean }> {
  const shown = [command, ...args].map((arg) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : JSON.stringify(arg)));
  console.log(`[run] ${shown.join(" ")}`);
  let proc: Bun.Subprocess;
  try {
    proc = Bun.spawn({ cmd: [command, ...args], stdin: "ignore", stdout: "pipe", stderr: "pipe", env: childEnv() });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`[run] exit 127 (could not spawn: ${message})`);
    return { code: 127, stdout: "", stderr: message, timedOut: false };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void killTree(proc.pid);
  }, timeoutMs);
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
  ]);
  const code = await proc.exited;
  clearTimeout(timer);
  console.log(`[run] exit ${code}${timedOut ? ` (killed after ${timeoutMs / 1000} s: the command waited on a Keychain prompt nobody can answer)` : ""}`);
  return { code, stdout, stderr, timedOut };
}

export async function dumpItem(ctx: Ctx, dir: string, label: string, service: string): Promise<{ record: ItemRecord; raw: DumpItem }> {
  if (ctx.keychainMode === "experiment") await tool("security", ["unlock-keychain", "-p", "", ctx.keychain]);
  const result = await tool("security", ["dump-keychain", "-a", ctx.keychain]);
  const file = path.join(dir, `dump-${label}.txt`);
  writeFileSync(file, result.stdout);
  if (result.code !== 0) throw new ArmFailure(`security dump-keychain -a exited ${result.code}: ${observedTail(result)}`);
  const item = parseDumpItem(result.stdout, service, ACCOUNT);
  console.log(
    `[dump ${label}] item ${item.found ? "present" : "MISSING"}: ${item.partitionEntry ? `${item.partitions.length} partition value(s) [${item.partitions.join(", ")}]` : "no partition entry"}, ${item.entries.length} access entr(y|ies), applications ${item.anyApplication ? "any" : `${item.requirements.length} requirement(s)`}`,
  );
  if (item.found) {
    for (const line of item.block.split("\n")) console.log(`[dump ${label}]   ${line}`);
  }
  return { record: itemRecord(item), raw: item };
}

export async function keychainSnapshot(): Promise<{ default: string | null; list: string[] | null }> {
  const def = await tool("security", ["default-keychain", "-d", "user"]);
  const list = await tool("security", ["list-keychains", "-d", "user"]);
  return {
    default: def.code === 0 ? (quotedPaths(def.stdout)[0] ?? null) : null,
    list: list.code === 0 ? quotedPaths(list.stdout) : null,
  };
}

async function ensureSigningKeychain(ctx: Ctx): Promise<string> {
  if (ctx.signingKeychain !== null) return ctx.signingKeychain;
  const signing = keychainPaths(ctx.keychainMode, ctx.loginPath, ctx.temp).signing;
  const create = await tool("security", ["create-keychain", "-p", "", signing]);
  if (
    !ctx.checker.check(
      "keychain: create the temporary signing keychain",
      create.code === 0,
      `security create-keychain -p "" <signing keychain> -> exit 0`,
      `security create-keychain exited ${create.code}: ${observedTail(create)}`,
    )
  ) {
    throw new ArmFailure("the temporary signing keychain could not be created");
  }
  const unlock = await tool("security", ["unlock-keychain", "-p", "", signing]);
  ctx.checker.check(
    "keychain: unlock the temporary signing keychain",
    unlock.code === 0,
    `security unlock-keychain -p "" <signing keychain> -> exit 0`,
    `security unlock-keychain exited ${unlock.code}: ${observedTail(unlock)}`,
  );
  ctx.signingKeychain = signing;
  ctx.record.keychain.signing.path = signing;
  ctx.record.keychain.signing.created = true;
  console.log(
    `[keychain] the identity's own keychain ${signing} is created (empty password) and unlocked (exit ${unlock.code}); the app's ${ctx.keychainMode} keychain is not touched by this`,
  );
  return signing;
}

async function addSigningSearchEntry(ctx: Ctx, where: string): Promise<SigningSignUse | null> {
  const signing = ctx.signingKeychain;
  if (signing === null) return null;
  const snapshot = await keychainSnapshot();
  const before = snapshot.list ?? [];
  const during = [signing, ...before.filter((entry) => entry !== signing)];
  const set = await tool("security", ["list-keychains", "-d", "user", "-s", ...during]);
  const unlock = await tool("security", ["unlock-keychain", "-p", "", signing]);
  const use: SigningSignUse = { where, before, during, setExit: set.code, unlockExit: unlock.code, restoreExit: null, restored: null };
  ctx.record.keychain.signing.uses.push(use);
  console.log(
    `[sign ${where}] the user search list is now ${during.join(", ") || "(empty)"} (exit ${set.code}) and ${signing} is unlocked (exit ${unlock.code}), so codesign reaches the identity`,
  );
  const reading = await keychainSnapshot();
  ctx.checker.check(
    `sign ${where}: the signing keychain is in the user search list for codesign`,
    set.code === 0 && (reading.list ?? []).join(", ") === during.join(", "),
    `security list-keychains -d user -> ${during.join(", ") || "(empty)"}`,
    `security list-keychains exited ${set.code} and the list is ${(reading.list ?? []).join(", ") || "(empty)"}; codesign would not reach ${signing}: ${observedTail(set)}`,
  );
  return use;
}

async function restoreSigningSearchEntry(ctx: Ctx, use: SigningSignUse): Promise<void> {
  const restore = await tool("security", ["list-keychains", "-d", "user", "-s", ...use.before]);
  const reading = await keychainSnapshot();
  use.restoreExit = restore.code;
  use.restored = (reading.list ?? []).join(", ") === use.before.join(", ");
  console.log(`[sign ${use.where}] restored the user search list to ${use.before.join(", ") || "(empty)"} (exit ${restore.code}); restored: ${String(use.restored)}`);
  ctx.checker.check(
    `sign ${use.where}: the search list change made for signing was restored`,
    use.restoreExit === 0 && use.restored,
    `the search list is ${(reading.list ?? []).join(", ") || "(empty)"}, as before the codesign call`,
    `the search list is ${(reading.list ?? []).join(", ") || "(empty)"}, but it was ${use.before.join(", ") || "(empty)"} before the codesign call (restore exit ${restore.code})`,
  );
}

export async function releaseSigningKeychain(checker: Checker, record: ExperimentRecord): Promise<void> {
  const signing = record.keychain.signing;
  if (!signing.created) return;
  const deleted = await boundedTool("security", ["delete-keychain", signing.path], CLEANUP_TIMEOUT_MS);
  signing.deleted = deleted.code === 0;
  signing.deleteExit = deleted.code;
  console.log(
    `[cleanup] deleted the temporary signing keychain ${signing.path} (exit ${deleted.code}${deleted.timedOut ? `, killed after ${CLEANUP_TIMEOUT_MS / 1000} s` : ""}); the identity and its key go with it`,
  );
  checker.check(
    "keychain: the temporary signing keychain was deleted",
    deleted.code === 0,
    `security delete-keychain <signing keychain> -> exit 0`,
    `security delete-keychain exited ${deleted.code}${deleted.timedOut ? `, killed after ${CLEANUP_TIMEOUT_MS / 1000} s on a prompt nobody can answer` : ""}: ${observedTail(deleted)}`,
  );
}

/** Neutral presence check by exit code only (never -g or -w, which withdraw the secret). */
export async function loginLookup(service: string, keychain: string): Promise<number> {
  const found = await tool("security", ["find-generic-password", "-s", service, keychain]);
  return found.code;
}

export async function readSignature(app: string, executable: string, label: string, explicitRequired: boolean): Promise<SignatureRecord> {
  const requirement = await tool("codesign", ["-d", "-r-", app]);
  const dvv = await tool("codesign", ["-dvv", app]);
  const dvvv = await tool("codesign", ["-dvvv", executable]);
  if (requirement.code !== 0 || dvv.code !== 0 || dvvv.code !== 0) {
    throw new ArmFailure(
      `${label}: codesign failed (${requirement.code}/${dvv.code}/${dvvv.code}): ${observedTail(requirement.code !== 0 ? requirement : dvv.code !== 0 ? dvv : dvvv)}`,
    );
  }
  const record = signatureOf(requirement, dvv, dvvv);
  const problem = requirementProblem(record, explicitRequired);
  if (problem !== null) throw new ArmFailure(`${label}: ${problem}: ${observedTail(requirement)}`);
  if (record.cdhash === "") {
    throw new ArmFailure(`${label}: codesign printed no CDHash: ${observedTail(dvvv)}`);
  }
  console.log(
    `[signature ${label}] identifier ${record.identifier} cdhash ${record.cdhash} signature ${record.signature || "(none)"} team ${record.teamIdentifier || "(none)"}; DR ${record.implied ? "(implied, printed as a source comment) " : ""}${record.designatedRequirement}`,
  );
  return record;
}

export async function installFromDmg(ctx: Ctx, dmg: RootRecord["dmg"], prefix: string, label: string): Promise<{ app: string; executable: string; bundle: string }> {
  const mount = path.join(ctx.temp, `mount-${label}`);
  mkdirSync(mount, { recursive: true });
  const attach = await tool("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mount, dmg.path]);
  if (!ctx.checker.check(`install ${label}: hdiutil attach`, attach.code === 0, `hdiutil attach … -> exit 0: ${observedHead(attach, 2)}`, `hdiutil attach exited ${attach.code}: ${observedTail(attach)}`)) {
    throw new ArmFailure(`the dmg of ${label} could not be attached`);
  }
  try {
    const rootEntries = readdirSync(mount, { withFileTypes: true });
    const bundles = rootEntries.filter((entry) => entry.isDirectory() && entry.name.endsWith(".app"));
    if (
      !ctx.checker.check(
        `install ${label}: one .app in the image`,
        bundles.length === 1,
        `the image holds ${bundles.map((entry) => entry.name).join(", ")}`,
        `the image ${dmg.name} holds ${rootEntries.map((entry) => entry.name).join(", ") || "nothing"}; expected exactly one .app`,
      )
    ) {
      throw new ArmFailure(`${dmg.name} holds no single .app`);
    }
    const bundle = bundles[0]!.name;
    const app = path.join(prefix, bundle);
    rmSync(app, { recursive: true, force: true });
    mkdirSync(prefix, { recursive: true });
    const copy = await tool("ditto", [path.join(mount, bundle), app]);
    if (!ctx.checker.check(`install ${label}: ditto`, copy.code === 0, `ditto ${bundle} -> exit 0`, `ditto exited ${copy.code}: ${observedTail(copy)}`)) {
      throw new ArmFailure(`ditto could not copy ${bundle}`);
    }
    const macos = path.join(app, "Contents", "MacOS");
    const executables = existsSync(macos) ? readdirSync(macos).filter((name) => !name.startsWith(".")) : [];
    if (
      !ctx.checker.check(
        `install ${label}: one executable in Contents/MacOS`,
        executables.length === 1,
        `Contents/MacOS holds ${executables.join(", ")}`,
        `Contents/MacOS holds ${executables.length} entries (${executables.join(", ")}); expected exactly one executable`,
      )
    ) {
      throw new ArmFailure("the bundle holds no single executable");
    }
    console.log(
      `[install ${label}] ${dmg.name} mounted at ${mount} (image holds ${rootEntries.map((entry) => entry.name).join(", ")}); installed ${app} (the bundle the image named); executable ${executables[0]} (the one non-hidden entry of Contents/MacOS)`,
    );
    return { app, executable: path.join(macos, executables[0]!), bundle };
  } finally {
    const detach = await tool("hdiutil", ["detach", mount]);
    ctx.checker.check(`install ${label}: hdiutil detach`, detach.code === 0, `hdiutil detach ${mount} -> exit 0`, `hdiutil detach ${mount} exited ${detach.code}: ${observedTail(detach)}`);
  }
}

export interface Identity {
  cn: string;
  sha1: string;
  findIdentity: string;
  couldNotSign: boolean;
  source: string;
  partitionList: PartitionListWrite;
}

interface IdentityInput {
  kind: "self-signed" | "project";
  p12File?: string;
  p12Base64?: string;
  password: string | null;
  cn: string | null;
  source: string;
  problem?: string;
}

export function identityInput(id: ArmId): IdentityInput | null {
  if (id === "adhoc") return null;
  if (id === "self-signed") {
    const file = process.env.PASSQUEST_KEYCHAIN_SELF_SIGNED_P12 ?? "";
    const cn = process.env.PASSQUEST_KEYCHAIN_SELF_SIGNED_IDENTITY ?? "";
    const password = process.env.PASSQUEST_KEYCHAIN_SELF_SIGNED_PASSWORD ?? "";
    const source = "PASSQUEST_KEYCHAIN_SELF_SIGNED_P12/IDENTITY/PASSWORD";
    const missing = [file === "" ? "PASSQUEST_KEYCHAIN_SELF_SIGNED_P12" : "", cn === "" ? "PASSQUEST_KEYCHAIN_SELF_SIGNED_IDENTITY" : "", password === "" ? "PASSQUEST_KEYCHAIN_SELF_SIGNED_PASSWORD" : ""].filter((name) => name !== "").join(", ");
    if (missing !== "") return { kind: "self-signed", password: null, cn: null, source, problem: `${missing} not set` };
    if (!existsSync(file)) return { kind: "self-signed", p12File: file, password: null, cn, source, problem: `${file} does not exist` };
    return { kind: "self-signed", p12File: file, password, cn, source };
  }
  const base64 = process.env.PASSQUEST_MACOS_SIGNING_P12 ?? "";
  const password = process.env.PASSQUEST_MACOS_SIGNING_PASSWORD ?? "";
  const missing = [base64 === "" ? "PASSQUEST_MACOS_SIGNING_P12" : "", password === "" ? "PASSQUEST_MACOS_SIGNING_PASSWORD" : ""].filter((name) => name !== "").join(", ");
  if (missing !== "") {
    return { kind: "project", password: null, cn: null, source: "PASSQUEST_MACOS_SIGNING_P12/PASSWORD", problem: `${missing} not set (a fork pull request carries no project secrets)` };
  }
  const cn = (process.env.PASSQUEST_MACOS_SIGNING_IDENTITY ?? "").trim();
  return { kind: "project", p12Base64: base64, password, cn: cn === "" ? null : cn, source: "PASSQUEST_MACOS_SIGNING_P12/PASSWORD" };
}

/** security(1) takes the p12 passphrase on argv only, so this log line redacts it explicitly. */
async function importP12(keychain: string, file: string, password: string): Promise<RunResult> {
  const args = ["import", file, "-f", "pkcs12", "-k", keychain, "-P", password, "-T", "/usr/bin/codesign"];
  const shown = args.map((arg) => (password !== "" && arg === password ? JSON.stringify("<passphrase-redacted>") : arg));
  console.log(`[run] security ${shown.join(" ")}`);
  const result = await run("security", args, { env: childEnv(), replaceEnv: true });
  console.log(`[run] exit ${result.code}`);
  return result;
}

export async function importIdentity(ctx: Ctx, arm: ArmRecord, id: ArmId, input: IdentityInput, dir: string): Promise<Identity> {
  if (input.password !== null && input.password !== "") signingPassphrases.push(input.password);
  const signing = await ensureSigningKeychain(ctx);
  arm.signingKeychain = "temporary";
  let importable: string;
  let password = "";
  if (input.kind === "self-signed") {
    importable = input.p12File!;
    password = input.password!;
  } else {
    const decoded = path.join(dir, "project-signing.p12");
    writeFileSync(decoded, Buffer.from(input.p12Base64!, "base64"), { mode: 0o600 });
    chmodSync(decoded, 0o600);
    if (statSync(decoded).size === 0) throw new ArmFailure("PASSQUEST_MACOS_SIGNING_P12 decoded to an empty file");
    const pem = path.join(dir, "project-signing.pem");
    const decode = await tool("openssl", ["pkcs12", "-in", decoded, "-nodes", "-passin", "env:PASSQUEST_MACOS_SIGNING_PASSWORD", "-out", pem], {
      PASSQUEST_MACOS_SIGNING_PASSWORD: input.password!,
    });
    chmodSync(pem, 0o600);
    if (
      !ctx.checker.check(
        `identity ${id}: openssl pkcs12 -in`,
        decode.code === 0,
        `openssl pkcs12 -in … -passin env:… -> exit 0 (the passphrase never reaches argv)`,
        `openssl pkcs12 exited ${decode.code}: ${observedTail(decode)}`,
      )
    ) {
      throw new ArmFailure("the project p12 could not be decoded");
    }
    importable = path.join(dir, "project-signing-passphraseless.p12");
    const reexport = await tool("openssl", ["pkcs12", "-export", "-in", pem, "-out", importable, "-passout", "pass:"]);
    chmodSync(importable, 0o600);
    if (
      !ctx.checker.check(
        `identity ${id}: openssl pkcs12 -export`,
        reexport.code === 0,
        `openssl pkcs12 -export -passout pass: -> exit 0`,
        `openssl pkcs12 -export exited ${reexport.code}: ${observedTail(reexport)}`,
      )
    ) {
      throw new ArmFailure("the project p12 could not be re-exported with an empty passphrase");
    }
  }
  const imported = await importP12(signing, importable, password);
  ctx.checker.check(
    `identity ${id}: security import`,
    imported.code === 0,
    `security import … -P ${password === "" ? '""' : '"<passphrase-redacted>"'} -> exit ${imported.code}: ${observedHead(imported, 2)}`,
    `security import exited ${imported.code}: ${observedTail(imported)}`,
  );
  if (imported.code !== 0) throw new ArmFailure(`the ${id} identity could not be imported`);
  const listed = await tool("security", ["find-identity", "-p", "codesigning", signing]);
  console.log(`[identity ${id}] security find-identity -p codesigning prints:\n${redact(resultText(listed).trim() || "(no output)")}`);
  const valid = await tool("security", ["find-identity", "-v", "-p", "codesigning", signing]);
  console.log(`[identity ${id}] security find-identity -v -p codesigning (for information) prints:\n${redact(resultText(valid).trim() || "(no output)")}`);
  const listedIds = findIdentityLines(listed.stdout);
  let cn = input.cn;
  if (cn === null) {
    const certFile = path.join(dir, "identity-cert.pem");
    const certificateOut = await tool("openssl", ["pkcs12", "-in", importable, "-nokeys", "-passin", "pass:", "-out", certFile]);
    const subject = await tool("openssl", ["x509", "-in", certFile, "-noout", "-subject"]);
    cn =
      certificateOut.code === 0 && subject.code === 0
        ? commonNameOf(`${subject.stdout}${subject.stderr}`)
        : (listedIds[0]?.label ?? null);
    console.log(`[identity ${id}] derived the certificate's CN ${JSON.stringify(cn)} from ${certificateOut.code === 0 ? "the imported p12" : "security find-identity"}`);
  }
  if (cn === null || cn === "") throw new ArmFailure(`the ${id} identity's CN could not be named; set the environment's CN variable`);
  const sha1 = listedIds.find((line) => line.label === cn)?.sha1 ?? null;
  ctx.checker.check(
    `identity ${id}: find-identity lists ${JSON.stringify(cn)}`,
    listed.code === 0 && sha1 !== null,
    `security find-identity -p codesigning -> exit ${listed.code}: ${cn} with SHA-1 ${String(sha1)}`,
    `security find-identity -p codesigning exited ${listed.code} and did not list ${JSON.stringify(cn)}: a self-signed certificate is not trusted, so only the output without -v can list it — ${observedTail(listed)}`,
  );
  if (sha1 === null) throw new ArmFailure(`the ${id} identity is imported but security find-identity -p codesigning does not list it`);
  const inCredential = await tool("security", ["find-identity", "-p", "codesigning", ctx.keychain]);
  const credentialIdentities = findIdentityLines(inCredential.stdout);
  ctx.checker.check(
    `identity ${id}: the app's keychain holds nothing this arm imported`,
    inCredential.code === 0 && !credentialIdentities.some((line) => line.sha1 === sha1),
    `security find-identity -p codesigning <the ${ctx.keychainMode} keychain> -> exit ${inCredential.code}, ${credentialIdentities.length} identity line(s), none of them this arm's ${sha1}`,
    `security find-identity -p codesigning exited ${inCredential.code} on the ${ctx.keychainMode} keychain and ${credentialIdentities.some((line) => line.sha1 === sha1) ? `lists this arm's identity ${sha1}` : "cannot be read"}: the identity must live only in the temporary signing keychain — ${observedTail(inCredential)}`,
  );
  const partitioned = await tool("security", ["set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", "", signing]);
  const partitionCommand = `security set-key-partition-list -S apple-tool:,apple: -s -k "" <keychain: the temporary signing keychain>`;
  const partitionList: PartitionListWrite = { command: partitionCommand, exit: partitioned.code, outputTail: tail(redact(resultText(partitioned).trim()), 3) };
  arm.identity.partitionList = partitionList;
  ctx.checker.check(
    `identity ${id}: set-key-partition-list`,
    partitioned.code === 0,
    `${partitionCommand} -> exit 0`,
    `${partitionCommand} exited ${partitioned.code}: ${observedTail(partitioned)}`,
  );
  if (partitioned.code !== 0) {
    throw new ArmFailure(
      `the ${id} identity could not be partitioned for codesign: set-key-partition-list ("apple:" must be in the key's partition list, security.1:810; the write needs the keychain's password, security.1:736-742) exited ${partitioned.code} on the signing keychain this run created with an empty password`,
    );
  }
  console.log(`[identity ${id}] set-key-partition-list prints: ${observedHead(partitioned, 3)}`);
  console.log(`[identity ${id}] signing as ${JSON.stringify(cn)}, picked by the SHA-1 ${sha1} find-identity printed`);
  return { cn, sha1, findIdentity: listed.stdout.trim(), couldNotSign: false, source: input.source, partitionList };
}

async function signBundle(app: string, identity: string, keychain: string | null): Promise<RunResult & { timedOut: boolean }> {
  const args = ["--force", "--deep", "--sign", identity, ...(keychain === null ? [] : ["--keychain", keychain]), app];
  return boundedTool("codesign", args, SIGN_TIMEOUT_MS);
}

export async function signAttempt(ctx: Ctx, arm: ArmRecord, where: string, app: string, identity: string, keychain: string | null): Promise<RunResult & { timedOut: boolean }> {
  const entry = await addSigningSearchEntry(ctx, where);
  try {
    const signed = await signBundle(app, identity, keychain);
    arm.signs.push({ where, signer: identity, exit: signed.code, output: observedTail(signed, OUTPUT_TAIL_LINES) });
    console.log(`[sign ${where}] codesign --force --deep --sign ${identity}${keychain === null ? "" : " --keychain <signing keychain>"} exited ${signed.code}: ${observedTail(signed, OUTPUT_TAIL_LINES)}`);
    return signed;
  } finally {
    if (entry !== null) await restoreSigningSearchEntry(ctx, entry);
  }
}

export async function signOrFail(ctx: Ctx, arm: ArmRecord, where: string, identity: Identity, app: string): Promise<void> {
  let signed = await signAttempt(ctx, arm, where, app, identity.sha1, ctx.signingKeychain);
  if (signed.code !== 0 && !signed.timedOut) {
    console.log(`[sign ${where}] retrying with the certificate's CN ${JSON.stringify(identity.cn)} (a CN may name another identity; the SHA-1 above cannot)`);
    signed = await signAttempt(ctx, arm, where, app, identity.cn, ctx.signingKeychain);
  }
  if (signed.code !== 0) {
    identity.couldNotSign = true;
    arm.identity.couldNotSign = true;
    ctx.checker.fail(
      `arm ${arm.id}: the identity could not sign the installed bundle${signed.timedOut ? ` (codesign was killed after ${SIGN_TIMEOUT_MS / 1000} s, so it was waiting on a Keychain prompt nobody can answer)` : ""}; security find-identity -p codesigning prints: ${identity.findIdentity || "(no output)"}; codesign's last ${OUTPUT_TAIL_LINES} output lines: ${observedTail(signed, OUTPUT_TAIL_LINES)}`,
    );
    throw new ArmFailure(`the ${arm.id} arm could not sign (could not sign is not a self-signed result)`);
  }
}

export async function settleSecurityAgent(ctx: Ctx, arm: ArmRecord, into: ReadRecord): Promise<void> {
  const table = await listProcesses();
  if ("error" in table) {
    ctx.checker.fail(`arm ${arm.id}: the process table cannot be read after the ${into.outcome} read: ${table.error}`);
    return;
  }
  const agents = securityAgents(table.items);
  if (agents.length === 0) {
    into.securityAgent = { found: [], killed: false, left: [], respawned: false };
    console.log(`[agent ${arm.id}] no SecurityAgent after the ${into.outcome} read`);
    return;
  }
  const lines = agents.map((entry) => `${entry.pid} ${entry.command}`);
  console.log(`[agent ${arm.id}] SecurityAgent left by the ${into.outcome} read: ${lines.join(" | ")}; killing it (a prompt nobody could click), then re-checking`);
  for (const entry of agents) await killTree(entry.pid);
  await sleep(1500);
  const again = await listProcesses();
  const left = "error" in again ? [] : securityAgents(again.items).map((entry) => `${entry.pid} ${entry.command}`);
  into.securityAgent = { found: lines, killed: true, left, respawned: agentRespawned(lines, left) };
  console.log(
    left.length === 0
      ? `[agent ${arm.id}] no SecurityAgent after the kill`
      : `[agent ${arm.id}] a SecurityAgent survived the kill: ${left.join(" | ")}; launchd respawns the daemon (${String(into.securityAgent.respawned)}), and one arm per job means this is recorded, not a stop`,
  );
}

export async function releaseExperimentKeychain(checker: Checker, record: ExperimentRecord, keychain: string): Promise<void> {
  if (record.keychain.defaultBefore !== null) {
    const restored = await tool("security", ["default-keychain", "-d", "user", "-s", record.keychain.defaultBefore]);
    console.log(`[cleanup] restored the default keychain to ${record.keychain.defaultBefore} (exit ${restored.code})`);
  }
  if (record.keychain.searchListBefore !== null && record.keychain.searchListBefore.length > 0) {
    const restored = await tool("security", ["list-keychains", "-d", "user", "-s", ...record.keychain.searchListBefore]);
    console.log(`[cleanup] restored the user search list to ${record.keychain.searchListBefore.join(", ")} (exit ${restored.code})`);
  }
  const after = await keychainSnapshot();
  record.keychain.defaultAfter = after.default;
  record.keychain.searchListAfter = after.list;
  if (record.keychain.defaultBefore !== null) {
    checker.check(
      "keychain: the user default keychain was restored",
      after.default === record.keychain.defaultBefore,
      `default ${after.default ?? "(none)"}, as before the run`,
      `the default keychain is ${after.default ?? "(none)"}; this run found ${record.keychain.defaultBefore}`,
    );
  }
  if (record.keychain.searchListBefore !== null) {
    const want = record.keychain.searchListBefore.join(", ");
    checker.check(
      "keychain: the user search list was restored",
      (after.list ?? []).join(", ") === want,
      `search list ${(after.list ?? []).join(", ") || "(none)"}, as before the run`,
      `the search list is ${(after.list ?? []).join(", ") || "(none)"}; this run found ${want || "(empty)"}`,
    );
  }
  const deleted = await tool("security", ["delete-keychain", keychain]);
  record.keychain.deleted = deleted.code === 0;
  console.log(`[cleanup] deleted the experiment keychain ${keychain} (exit ${deleted.code})`);
  for (const arm of record.arms) {
    if (arm.skipped !== undefined) continue;
    for (const service of armServices(arm)) {
      const found = await loginLookup(service, record.keychain.loginPath);
      if (found !== 0) continue;
      const deletion = await tool("security", ["delete-generic-password", "-s", service, record.keychain.loginPath]);
      record.keychain.loginResidue.push({ service, found, deleted: deletion.code === 0 });
      checker.fail(
        `the login keychain held the synthetic item ${service} (find-generic-password exit 0); it was deleted (exit ${deletion.code}) — the item should have been in the experiment keychain`,
      );
    }
  }
  console.log(`[cleanup] the login keychain ${record.keychain.loginPath}: ${record.keychain.loginResidue.length} hit(s) (a hit is deleted and fails the run)`);
}

export async function sweepLoginKeychain(checker: Checker, record: ExperimentRecord, keychain: string): Promise<void> {
  const after = await keychainSnapshot();
  record.keychain.defaultAfter = after.default;
  record.keychain.searchListAfter = after.list;
  if (record.keychain.defaultBefore !== null) {
    checker.check(
      "keychain: the run did not switch the user default keychain",
      after.default === record.keychain.defaultBefore,
      `default ${after.default ?? "(none)"}, as before the run`,
      `the default keychain is ${after.default ?? "(none)"}; this run found ${record.keychain.defaultBefore}`,
    );
  }
  if (record.keychain.searchListBefore !== null) {
    const want = record.keychain.searchListBefore.join(", ");
    checker.check(
      "keychain: the run did not switch the user search list",
      (after.list ?? []).join(", ") === want,
      `search list ${(after.list ?? []).join(", ") || "(none)"}, as before the run`,
      `the search list is ${(after.list ?? []).join(", ") || "(none)"}; this run found ${want || "(empty)"}`,
    );
  }
  for (const arm of record.arms) {
    if (arm.skipped !== undefined) continue;
    for (const service of armServices(arm)) {
      const lookedUp = await loginLookup(service, keychain);
      if (lookedUp !== 0) {
        record.keychain.loginCleanup.push({ service, lookedUp, deleted: null });
        console.log(`[cleanup] the login keychain: ${service} -> lookup exit ${lookedUp}, nothing to delete`);
        continue;
      }
      const deletion = await boundedTool("security", ["delete-generic-password", "-s", service, "-a", ACCOUNT, keychain], CLEANUP_TIMEOUT_MS);
      record.keychain.loginCleanup.push({ service, lookedUp, deleted: deletion.code });
      console.log(`[cleanup] the login keychain: security delete-generic-password -s ${service} -a ${ACCOUNT} <keychain> -> exit ${deletion.code}${deletion.timedOut ? ` (killed after ${CLEANUP_TIMEOUT_MS / 1000} s)` : ""}`);
      if (deletion.code !== 0) {
        checker.fail(
          `the synthetic item ${service} could not be deleted from the login keychain (exit ${deletion.code}${deletion.timedOut ? `, killed after ${CLEANUP_TIMEOUT_MS / 1000} s on a prompt nobody can answer` : ""})`,
        );
      }
    }
  }
}
