// security(1) takes keychain passwords on argv only, so both keychains this run creates take an empty password,
// and the one import that must carry a passphrase logs its argv with the passphrase replaced.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { removeTree } from "../lib/desktop.ts";
import { launchPage, pageScript, sleep, startProviderStub, writeStubRegistry, LAUNCH_TIMEOUT_MS, STUB_MODEL, STUB_PROVIDER } from "../lib/desktop-page.ts";
import type { Launched } from "../lib/desktop-page.ts";
import { sha256Hex } from "../lib/hash.ts";
import { field } from "../lib/json.ts";
import { mygoFileName, packageNaming } from "../lib/package-build.ts";
import { goTarget, hostTarget, targetDir } from "../lib/package.ts";
import { resultText, runMain, tail } from "../lib/process.ts";
import { resolve } from "../lib/repo.ts";
import {
  agentSummary,
  ArmFailure,
  ARMS,
  armServices,
  buildGuardProblem,
  Checker,
  classifyRead,
  classifyRefusal,
  decryptAclAdmits,
  generatedKeys,
  itemGuardProblem,
  keychainPaths,
  launchRecord,
  observedHead,
  observedTail,
  OUTPUT_TAIL_LINES,
  parseArgs,
  partitionGuardProblem,
  redact,
  signingPassphrases,
  StopRun,
} from "./keychain-experiment-logic.ts";
import type {
  AgentScan,
  ArmId,
  ArmRecord,
  Ctx,
  ExperimentRecord,
  LaunchOutcome,
  Options,
  ReadRecord,
  RootRecord,
  SignatureRecord,
} from "./keychain-experiment-logic.ts";
import {
  ACCOUNT,
  dumpItem,
  identityInput,
  importIdentity,
  installFromDmg,
  keychainSnapshot,
  loginLookup,
  readSignature,
  releaseExperimentKeychain,
  releaseSigningKeychain,
  settleSecurityAgent,
  SIGN_TIMEOUT_MS,
  signAttempt,
  signOrFail,
  sweepLoginKeychain,
  tool,
} from "./keychain-experiment-macos.ts";
import type { Identity } from "./keychain-experiment-macos.ts";
import { selfCheck } from "./keychain-experiment-self-check.ts";

/** The desktop smoke's own unreachable endpoint; port 1 is never listened on. */
const UNREACHABLE_ANKI = "http://127.0.0.1:1";
const AGENT_PROBE_MS = 1000;
/** 5 s inside the launch helper's hard timeout, so the helper's kill stays the backstop of a hung launch. */
const WATCHDOG_KILL_MS = LAUNCH_TIMEOUT_MS - 5000;

const USAGE = `Run the goal-0018 P1 Keychain experiment on this macOS machine.

  mise exec -- bun .harness/tools/keychain-experiment.ts --a-root <dir> --b-root <dir> --out <file> \\
      --arms <one of ${ARMS.join(", ")}> --keychain <experiment|login>

  --a-root <dir>  the older tree; its own harness must have run \`bun run package\`
  --b-root <dir>  the tree B (usually the pull request head); the same
  --out <file>    where the JSON record is written (always written, also on a failed run)
  --arms <arm>    the one arm to run: ${ARMS.join(", ")}
  --keychain <mode>
      experiment  this run creates the app's keychain under the temp tree, makes it the user default
                  and the sole search entry, and restores and deletes it in the finally
      login       the app's store is left alone: the item goes into the runner's default login
                  keychain, as a learner's would, and the finally deletes the synthetic item it left
                  there
  --self-check    run the parser, requirement, guard and classifier cases over fixtures (any OS)
  --help          this text

Identity material, base64 or path, never printed:
  PASSQUEST_KEYCHAIN_SELF_SIGNED_P12       path to the self-signed arm's p12
  PASSQUEST_KEYCHAIN_SELF_SIGNED_IDENTITY  its CN
  PASSQUEST_KEYCHAIN_SELF_SIGNED_PASSWORD  its passphrase; all three must be set for the arm to run
  PASSQUEST_MACOS_SIGNING_P12              the project arm's p12, base64 (Actions secret)
  PASSQUEST_MACOS_SIGNING_PASSWORD         its passphrase (Actions secret; read via -passin env:)
  PASSQUEST_MACOS_SIGNING_IDENTITY         its CN; derived from the imported certificate when unset
An arm whose material is absent is recorded as skipped by name: a fork pull request carries no
project secrets, so the project arm is the normal skip. Every other skip fails the run — the
self-signed arm's material always exists on the runner the workflow builds it for.

The signing identity never enters the keychain the app stores its credential in: this run creates a
temporary signing keychain with an empty password, imports the identity there, adds that keychain to
the user search list only around the codesign calls (removed again after each call, logged), signs
with the identity's SHA-1, and deletes the keychain, identity and key with it in the finally.
--keychain chooses the app's store alone. The login keychain's password is not available to a
login-mode run, so the one partition-list write such a run still has to make (the simulated allow's
security set-generic-password-partition-list) carries an empty password and its exit is recorded as
that skip's reason.

Exit codes: 0 every arm and guard passed (the project arm's secret-driven skip is not a failure), 1
a guard or an arm failed, an arm selected for this run did not reach its read step, or a read came
back \`failed\` (the record names it and the failure lines are printed; a SecurityAgent a read left
behind is recorded and killed, never a failure — one arm runs per job), 2 usage or the wrong
platform. This tool never runs on Windows or Linux.`;

async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function storeScript(key: string, label: string): string {
  return pageScript(`
const KEY = ${JSON.stringify(key)};
const row = '.rrow[data-provider="${STUB_PROVIDER}"]';
location.hash = "#/settings";
await until("the stub provider row", () => q(row + ' [data-credential="missing"]'));
await click('[data-act="cred"][data-v="${STUB_PROVIDER}"]');
const input = await until("the key field", () => q('#credform input[name="key"]'));
input.value = KEY;
await click('[data-act="credential-save"]');
await until("the stored key", () => q(row + ' [data-credential="present"]'), 20000);
return { stored: true, label: ${JSON.stringify(label)} };
`);
}

function readScript(label: string): string {
  return pageScript(`
const row = '.rrow[data-provider="${STUB_PROVIDER}"]';
location.hash = "#/settings";
// Waits return state instead of throwing (the tool classifies from it); 15/20/30 s stay
// inside the smoke hook's 40 s script bound.
const rowDeadline = Date.now() + 15000;
while (!q(row) && Date.now() < rowDeadline) await sleep(100);
if (!q(row)) {
  const bar = q("#errbar, .error-bar");
  return { state: "no-row", errorBar: bar ? bar.textContent : "", label: ${JSON.stringify(label)} };
}
const deadline = Date.now() + 20000;
let state = "no-credential";
for (;;) {
  const found = q(row + ' [data-credential]');
  if (found) {
    const value = String(found.dataset.credential ?? "");
    if (value === "present" || value === "missing") { state = value; break; }
  }
  if (Date.now() > deadline) break;
  await sleep(100);
}
if (state !== "present") {
  const bar = q("#errbar, .error-bar");
  return { state: state, errorBar: bar ? bar.textContent : "", label: ${JSON.stringify(label)} };
}
await click('[data-act="model-test"][data-v="${STUB_MODEL}"]');
await until("the verified model", () => q(row + ' [data-capability="verified"]'), 30000);
return { state: "present", verified: true, label: ${JSON.stringify(label)} };
`);
}

async function inspectRoot(root: string, label: string, checker: Checker): Promise<RootRecord> {
  const mygo = readFileSync(path.join(root, "mygo.json"), "utf8");
  const naming = packageNaming(mygo);
  const target = hostTarget();
  const goarch = goTarget(target).split("/")[1] ?? "";
  const name = mygoFileName(naming, "darwin", goarch);
  if (name === undefined) throw new StopRun(`mygo.json names no darwin package for ${goarch}`);
  const dir = resolve(root, targetDir(target));
  const file = path.join(dir, name);
  if (!existsSync(file)) {
    const listing = existsSync(dir) ? readdirSync(dir).join(", ") : "(no directory)";
    checker.fail(`${label}: ${file} does not exist; run \`bun run package\` in ${root} first (the directory holds ${listing})`);
    throw new StopRun(`${label} carries no ${name} under ${targetDir(target)}`);
  }
  const head = await tool("git", ["-C", root, "rev-parse", "HEAD"]);
  const status = await tool("git", ["-C", root, "status", "--porcelain"]);
  const record: RootRecord = {
    label,
    root,
    commit: head.code === 0 ? head.stdout.trim() : `(git failed: ${observedHead(head)})`,
    status: status.code === 0 && status.stdout.trim() === "" ? "clean" : `dirty/failed: ${status.stdout.trim() || observedHead(status)}`,
    goarch,
    dmg: { name, path: file, bytes: statSync(file).size, sha256: await sha256File(file) },
  };
  console.log(`[root ${label}] ${root} at ${record.commit} (${record.status}); ${name} ${record.dmg.bytes} bytes sha256 ${record.dmg.sha256}`);
  return record;
}

function startAgentSampler(): { scan: AgentScan; stop: () => Promise<void> } {
  const scan: AgentScan = { probes: 0, error: null, matches: [] };
  let running = true;
  const loop = (async () => {
    while (running) {
      const at = new Date().toISOString();
      const probe = await tool("pgrep", ["-lf", "SecurityAgent"]);
      scan.probes += 1;
      if (probe.code === 0) {
        const lines = resultText(probe)
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "");
        if (lines.length > 0) scan.matches.push({ at, lines });
      } else if (probe.code !== 1 && scan.error === null) {
        // pgrep(1) exits 1 when nothing matches; any other non-zero is the probe itself failing.
        scan.error = `pgrep exited ${probe.code}: ${observedTail(probe, 4)}`;
      }
      if (!running) break;
      await sleep(AGENT_PROBE_MS);
    }
  })();
  return {
    scan,
    stop: async () => {
      running = false;
      await loop;
    },
  };
}

async function launchWith(
  ctx: Ctx,
  spec: { binary: string; dir: string; label: string; where: string; script: string; service: string; dataDir: string },
): Promise<LaunchOutcome> {
  mkdirSync(spec.dataDir, { recursive: true });
  const messages: string[] = [];
  const sampler = startAgentSampler();
  const startedAt = Date.now();
  let launched: Launched | null = null;
  try {
    launched = await launchPage({
      binary: spec.binary,
      cwd: ctx.temp,
      dir: spec.dir,
      label: spec.label,
      header: `keychain-experiment: goal 0018 P1 (${spec.where})`,
      where: spec.where,
      script: spec.script,
      env: {
        PASSQUEST_DESKTOP_DATA: spec.dataDir,
        PASSQUEST_DESKTOP_SECRET_SERVICE: spec.service,
        PASSQUEST_PROVIDER_REGISTRY: ctx.registry,
        PASSQUEST_ANKI_ENDPOINT: UNREACHABLE_ANKI,
      },
      check: (condition, message) => {
        if (!condition) messages.push(message);
        return condition;
      },
      killWhen: async () => Date.now() - startedAt >= WATCHDOG_KILL_MS,
    });
  } finally {
    await sampler.stop();
  }
  const scriptFile = path.join(spec.dir, `${spec.label}.js`);
  if (existsSync(scriptFile)) {
    rmSync(scriptFile, { force: true });
    console.log(`[cleanup] removed the launch script ${scriptFile} (it carried the key for the window)`);
  }
  if (launched === null) {
    const outcome: LaunchOutcome = { kind: "failed", value: undefined, output: "", messages, agentScan: sampler.scan };
    console.log(`[launch ${spec.where}] did not complete — ${messages.map((message) => redact(message)).join("; ") || "no failure line"}; ${redact(agentSummary(sampler.scan))}`);
    return outcome;
  }
  const kind: LaunchOutcome["kind"] = launched.killed ? "killed" : "ok";
  const outcome: LaunchOutcome = { kind, value: launched.value, output: launched.output, messages, agentScan: sampler.scan };
  const line =
    kind === "killed"
      ? `killed by the tool's watchdog at ${Math.round((Date.now() - startedAt) / 1000)} s (the launch helper's ${LAUNCH_TIMEOUT_MS / 1000} s timeout was the backstop)`
      : `exited; value ${JSON.stringify(outcome.value)}`;
  console.log(`[launch ${spec.where}] ${line}; ${redact(agentSummary(sampler.scan))}`);
  return outcome;
}

function readLine(arm: ArmId, label: string, read: ReadRecord, expected: string): void {
  console.log(`[read ${arm}${label === "" ? "" : ` ${label}`}] outcome=${read.outcome} (expected ${expected}): ${read.detail}`);
}

async function runArm(ctx: Ctx, id: ArmId): Promise<void> {
  const service = `passquest-keychain-experiment-${process.pid}-${Date.now()}-${id}`;
  const arm: ArmRecord = {
    id,
    signingKeychain: "none",
    credentialKeychain: ctx.keychainMode,
    signs: [],
    identity: { kind: id === "adhoc" ? "none" : id },
    service,
    account: ACCOUNT,
    keySha256: "",
    a: {} as SignatureRecord,
    b: {} as SignatureRecord,
    drSame: false,
    store: { stored: false, launch: launchRecord(null, `${id} A store`) },
    itemAfterStore: { found: false, block: "", partitions: [], partitionEntry: false, anyApplication: false, requirements: [], entryCount: 0 },
    read: { outcome: "not-run", detail: "the arm stopped before its read step", providerCarriedKey: false, launch: launchRecord(null, `${id} B read`) },
    itemAfterRead: { found: false, block: "", partitions: [], partitionEntry: false, anyApplication: false, requirements: [], entryCount: 0 },
    failures: [],
  };
  ctx.record.arms.push(arm);
  const input = identityInput(id);
  if (input !== null && input.problem !== undefined) {
    arm.skipped = input.problem;
    console.log(`[arm ${id}] skipped — ${input.problem}`);
    return;
  }
  const dir = path.join(ctx.temp, `arm-${id}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  try {
    if (ctx.keychainMode === "experiment") {
      arm.login = { before: { service, exit: await loginLookup(service, ctx.loginPath) }, after: [] };
      console.log(`[login ${id}] before the arm: the login keychain lookup for ${service} exited ${arm.login.before.exit} (0 would mean the item is already there)`);
    }
    let identity: Identity | null = null;
    if (input !== null) {
      identity = await importIdentity(ctx, arm, id, input, dir);
      arm.identity = { kind: input.kind, cn: identity.cn, source: identity.source, sha1: identity.sha1, partitionList: identity.partitionList };
    }
    if (ctx.keychainMode === "experiment") await tool("security", ["unlock-keychain", "-p", "", ctx.keychain]);

    const prefix = path.join(dir, "install");
    const installedA = await installFromDmg(ctx, ctx.a.dmg, prefix, `${id}-a`);
    const aBuilt = await readSignature(installedA.app, installedA.executable, `${id}-a-built`, false);
    if (identity !== null) await signOrFail(ctx, arm, `${id}-a`, identity, installedA.app);
    arm.a = identity === null ? aBuilt : await readSignature(installedA.app, installedA.executable, `${id}-a`, true);

    const keyA = randomBytes(16).toString("hex");
    generatedKeys.push(keyA);
    arm.keySha256 = sha256Hex(keyA);
    const stored = await launchWith(ctx, {
      binary: installedA.executable,
      dir,
      label: `${id}-a-store`,
      where: `${id} A store`,
      script: storeScript(keyA, `${id}-a-store`),
      service,
      dataDir: path.join(dir, "data-a"),
    });
    arm.store.launch = launchRecord(stored, `${id} A store`);
    arm.store.stored = field(stored.value, "stored") === true;
    if (
      !ctx.checker.check(
        `arm ${id}: A stored the key through the window`,
        arm.store.stored,
        `the store script returned stored=${String(field(stored.value, "stored"))}`,
        `A could not store the key: kind ${stored.kind}; ${stored.messages.join("; ")}; the app's last output lines: ${arm.store.launch.outputTail}`,
      )
    ) {
      throw new ArmFailure("A never stored the key");
    }
    const afterStore = await dumpItem(ctx, dir, `${id}-after-store`, service);
    arm.itemAfterStore = afterStore.record;
    const itemProblem = itemGuardProblem(afterStore.raw);
    if (itemProblem !== null) {
      ctx.checker.fail(`arm ${id}: ${itemProblem}`);
      throw new ArmFailure(itemProblem);
    }
    if (afterStore.raw.partitionEntry) {
      const aPartition = afterStore.raw.partitions.length === 1 ? afterStore.raw.partitions[0]! : null;
      const partitionProblem = partitionGuardProblem(arm.a.computedPartition, aPartition);
      if (partitionProblem !== null) {
        ctx.checker.fail(`arm ${id}: ${partitionProblem}`);
        throw new ArmFailure(partitionProblem);
      }
      console.log(`[state ${id}] A's stored partition ${aPartition} equals the computed ${arm.a.computedPartition}`);
    } else {
      console.log(`[state ${id}] the item carries no partition entry (partitionEntry false); the read proceeds and a simulated allow would be skipped`);
    }

    const installedB = await installFromDmg(ctx, ctx.b.dmg, prefix, `${id}-b`);
    const bBuilt = await readSignature(installedB.app, installedB.executable, `${id}-b-built`, false);
    if (!ctx.guardsDone) {
      const problem = buildGuardProblem(aBuilt.cdhash, bBuilt.cdhash);
      ctx.record.guards.buildsDiffer = problem === null;
      ctx.record.guards.aCdhash = aBuilt.cdhash;
      ctx.record.guards.bCdhash = bBuilt.cdhash;
      if (!ctx.checker.check(`guard: the two builds carry different cdhashes`, problem === null, `${aBuilt.cdhash} != ${bBuilt.cdhash}`, problem ?? "")) {
        throw new StopRun(problem!);
      }
      ctx.guardsDone = true;
    }
    if (identity !== null) await signOrFail(ctx, arm, `${id}-b`, identity, installedB.app);
    arm.b = identity === null ? bBuilt : await readSignature(installedB.app, installedB.executable, `${id}-b`, true);
    arm.drSame = arm.a.designatedRequirement === arm.b.designatedRequirement;
    console.log(
      `[state ${id}] A and B carry the same designated requirement: ${arm.drSame} (A ${arm.a.implied ? "implied " : ""}${arm.a.designatedRequirement}; B ${arm.b.implied ? "implied " : ""}${arm.b.designatedRequirement})`,
    );

    if (ctx.keychainMode === "experiment") await tool("security", ["unlock-keychain", "-p", "", ctx.keychain]);
    ctx.provider.received.length = 0;
    const read = await launchWith(ctx, {
      binary: installedB.executable,
      dir,
      label: `${id}-b-read`,
      where: `${id} B read`,
      script: readScript(`${id}-b-read`),
      service,
      dataDir: path.join(dir, "data-b"),
    });
    arm.read = classifyRead(read, keyA, ctx.provider, `${id} B read`);
    readLine(id, "before the allow", arm.read, "read, refused or blocked (a failed read is red at the arm's end)");
    const afterRead = await dumpItem(ctx, dir, `${id}-after-read`, service);
    arm.itemAfterRead = afterRead.record;
    arm.read.classification = classifyRefusal(afterRead.raw, arm.b.computedPartition, arm.b.designatedRequirement);
    arm.read.bInDecryptAcl = decryptAclAdmits(afterRead.raw, arm.b.designatedRequirement);
    console.log(`[classify ${id}] bInDecryptAcl=${String(arm.read.bInDecryptAcl)} refusesBy=${arm.read.classification.refusesBy}: ${arm.read.classification.detail}`);
    if (arm.read.outcome !== "read") await settleSecurityAgent(ctx, arm, arm.read);
    if (arm.read.outcome !== "read") {
      if (afterRead.raw.partitionEntry) {
        await simulateAllow(ctx, arm, { dir, service, installed: installedB, keyA, identity });
      } else {
        arm.allow = { skipped: "no partition entry" };
        console.log(`[allow ${id}] skipped: no partition entry — the partition half of the learner's allow has nothing to add here, and the application-list half is not simulated by this tool`);
      }
    }
  } catch (error) {
    if (error instanceof StopRun) throw error;
    const message = error instanceof Error ? error.message : String(error);
    arm.failures.push(message);
    ctx.checker.fail(`arm ${id}: ${message}`);
  }
  await concludeArm(ctx, arm);
}

async function concludeArm(ctx: Ctx, arm: ArmRecord): Promise<void> {
  if (arm.skipped !== undefined) return;
  const login = arm.login;
  if (login !== undefined) {
    for (const service of armServices(arm)) {
      login.after.push({ service, exit: await loginLookup(service, ctx.loginPath) });
    }
    const hits = login.after.filter((entry) => entry.exit === 0);
    console.log(
      `[login ${arm.id}] after the arm: ${login.after.map((entry) => `${entry.service} -> exit ${entry.exit}`).join("; ")}${hits.length === 0 ? "" : " (a hit is deleted, and fails the run, in the finally)"}`,
    );
  }
  if (arm.read.outcome === "not-run") {
    ctx.checker.fail(`arm ${arm.id}: the arm did not reach its read step (${arm.failures.join("; ") || "no failure was recorded"}), so this run proves nothing about it`);
    return;
  }
  readFailure(ctx, `arm ${arm.id}`, arm.read);
  if (arm.allow !== undefined && !("skipped" in arm.allow)) readFailure(ctx, `arm ${arm.id} after the allow`, arm.allow.reread);
  if (arm.third !== undefined) readFailure(ctx, `arm ${arm.id} third build`, arm.third.read);
}

function readFailure(ctx: Ctx, where: string, read: ReadRecord): void {
  if (read.outcome !== "failed") return;
  console.log(`[tail ${where}] the last ${OUTPUT_TAIL_LINES} lines of the launch's output:\n${read.launch.outputTail}`);
  ctx.checker.fail(`${where}: the read failed (${read.detail}), so this run proves nothing and must not be green`);
}

async function simulateAllow(
  ctx: Ctx,
  arm: ArmRecord,
  spec: { dir: string; service: string; installed: { app: string; executable: string; bundle: string }; keyA: string; identity: Identity | null },
): Promise<void> {
  const { dir, service, installed } = spec;
  const bService = `${service}-b`;
  const keyB = randomBytes(16).toString("hex");
  generatedKeys.push(keyB);
  const stored = await launchWith(ctx, {
    binary: installed.executable,
    dir,
    label: `${arm.id}-b-store`,
    where: `${arm.id} B store`,
    script: storeScript(keyB, `${arm.id}-b-store`),
    service: bService,
    dataDir: path.join(dir, "data-b-store"),
  });
  if (
    !ctx.checker.check(
      `allow ${arm.id}: B stored its own item`,
      field(stored.value, "stored") === true,
      `the store script returned stored=${String(field(stored.value, "stored"))}`,
      `B could not store its own item: kind ${stored.kind}; ${stored.messages.join("; ")}; the app's last output lines: ${tail(redact(stored.output), OUTPUT_TAIL_LINES)}`,
    )
  ) {
    throw new ArmFailure("B never stored its own item, so its runtime partition id is unknown");
  }
  const bDump = await dumpItem(ctx, dir, `${arm.id}-b-item`, bService);
  if (bDump.raw.partitions.length !== 1) {
    throw new ArmFailure(`B's own item carries ${bDump.raw.partitions.length} partition values (${bDump.raw.partitions.join(", ")}); expected exactly one to learn B's runtime partition id`);
  }
  const bPartition = bDump.raw.partitions[0]!;
  const bComputed = arm.b.computedPartition;
  if (
    !ctx.checker.check(
      `allow ${arm.id}: B's runtime partition equals its computed one`,
      bPartition.toLowerCase() === bComputed.toLowerCase(),
      `${bPartition} == ${bComputed}`,
      `the keychain stored ${bPartition} for B but codesign computes ${bComputed}`,
    )
  ) {
    throw new ArmFailure("B's runtime partition id is not the computed one; the simulated allow would use a value nobody wants");
  }
  const existing = arm.itemAfterStore.partitions;
  const list = [...existing, bPartition].join(",");
  const set = await tool("security", ["set-generic-password-partition-list", "-S", list, "-k", "", "-s", service, "-a", ACCOUNT, ctx.keychain]);
  const command = `security set-generic-password-partition-list -S "${list}" -k "" -s ${service} -a ${ACCOUNT} <keychain>`;
  if (set.code !== 0 && ctx.keychainMode === "login") {
    const skip = `${command} exited ${set.code} (${observedHead(set, 2)}): the login keychain's password is not available to this run, so the partition half of a learner's allow cannot be written here, and the third build measures nothing about an unrecorded allow`;
    arm.allow = { skipped: skip };
    console.log(`[allow ${arm.id}] skipped: ${skip}`);
    return;
  }
  if (!ctx.checker.check(`allow ${arm.id}: add B's partition to the item`, set.code === 0, `${command} -> exit 0`, `${command} exited ${set.code}: ${observedTail(set)}`)) {
    throw new ArmFailure("the simulated allow could not add B's partition id");
  }
  console.log(`[allow ${arm.id}] ${command} (the learner's Always Allow records the requester's requirement and partition; a runner can click nothing, so this simulates the partition half)`);
  if (ctx.keychainMode === "experiment") await tool("security", ["unlock-keychain", "-p", "", ctx.keychain]);
  const afterAllow = await dumpItem(ctx, dir, `${arm.id}-after-allow`, service);
  const applied = [...arm.itemAfterStore.partitions, bPartition].every((value) =>
    afterAllow.raw.partitions.some((stored) => stored.toLowerCase() === value.toLowerCase()),
  );
  if (!ctx.checker.check(`allow ${arm.id}: the dump shows the new partition list`, applied, `the item now carries [${afterAllow.raw.partitions.join(", ")}]`, `the item still carries [${afterAllow.raw.partitions.join(", ")}]; the allow did not change the stored ACL`)) {
    throw new ArmFailure("the simulated allow did not change the stored partition list");
  }
  ctx.provider.received.length = 0;
  const reread = await launchWith(ctx, {
    binary: installed.executable,
    dir,
    label: `${arm.id}-b-read-again`,
    where: `${arm.id} B read after the allow`,
    script: readScript(`${arm.id}-b-read-again`),
    service,
    dataDir: path.join(dir, "data-b-again"),
  });
  const rereadRecord = classifyRead(reread, spec.keyA, ctx.provider, `${arm.id} B read after the allow`);
  readLine(arm.id, "after the allow", rereadRecord, "read");
  arm.allow = {
    bService,
    bKeySha256: sha256Hex(keyB),
    bItem: bDump.record,
    bPartition,
    bPartitionComputed: bComputed,
    list,
    command,
    exit: set.code,
    itemAfterAllow: afterAllow.record,
    reread: rereadRecord,
    expected: "read",
  };
  await thirdBuild(ctx, arm, { dir, service, installed, keyA: spec.keyA, identity: spec.identity });
}

async function thirdBuild(
  ctx: Ctx,
  arm: ArmRecord,
  spec: { dir: string; service: string; installed: { app: string; executable: string; bundle: string }; keyA: string; identity: Identity | null },
): Promise<void> {
  const { dir, service, installed } = spec;
  const cDir = path.join(dir, "third");
  mkdirSync(cDir, { recursive: true });
  const cApp = path.join(cDir, installed.bundle);
  rmSync(cApp, { recursive: true, force: true });
  const copy = await tool("ditto", [installed.app, cApp]);
  if (!ctx.checker.check(`third ${arm.id}: ditto B's bundle`, copy.code === 0, `ditto -> exit 0`, `ditto exited ${copy.code}: ${observedTail(copy)}`)) {
    throw new ArmFailure("the third build's copy failed");
  }
  const plist = path.join(cApp, "Contents", "Info.plist");
  const before = await tool("plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist]);
  const versionBefore = before.code === 0 ? before.stdout.trim() : "";
  if (versionBefore === "") throw new ArmFailure(`the third build's Info.plist carries no CFBundleShortVersionString: ${observedTail(before)}`);
  const versionAfter = `${versionBefore}.1`;
  const setVersion = await tool("plutil", ["-replace", "CFBundleShortVersionString", "-string", versionAfter, plist]);
  if (!ctx.checker.check(`third ${arm.id}: bump CFBundleShortVersionString`, setVersion.code === 0, `plutil -replace CFBundleShortVersionString -string ${versionAfter} -> exit 0`, `plutil exited ${setVersion.code}: ${observedTail(setVersion)}`)) {
    throw new ArmFailure("the third build's version could not be bumped");
  }
  const signer = spec.identity === null ? "-" : spec.identity.sha1;
  const signed = await signAttempt(ctx, arm, `${arm.id}-c`, cApp, signer, spec.identity === null ? null : ctx.signingKeychain);
  if (
    !ctx.checker.check(
      `third ${arm.id}: sign the bumped bundle`,
      signed.code === 0,
      `codesign --force --deep --sign ${JSON.stringify(signer)} -> exit 0`,
      `codesign exited ${signed.code}${signed.timedOut ? ` (killed after ${SIGN_TIMEOUT_MS / 1000} s on a Keychain prompt nobody can answer)` : ""}: ${observedTail(signed)}`,
    )
  ) {
    throw new ArmFailure("the third build could not be signed");
  }
  rmSync(installed.app, { recursive: true, force: true });
  const install = await tool("ditto", [cApp, installed.app]);
  if (!ctx.checker.check(`third ${arm.id}: install over B`, install.code === 0, `ditto -> exit 0`, `ditto exited ${install.code}: ${observedTail(install)}`)) {
    throw new ArmFailure("the third build could not be installed over B");
  }
  const signature = await readSignature(installed.app, installed.executable, `${arm.id}-c`, arm.identity.kind !== "none");
  console.log(`[state ${arm.id}] the third build carries version ${versionAfter} (was ${versionBefore}), cdhash ${signature.cdhash}; its DR equals B's: ${signature.designatedRequirement === arm.b.designatedRequirement}`);
  ctx.provider.received.length = 0;
  const read = await launchWith(ctx, {
    binary: installed.executable,
    dir,
    label: `${arm.id}-c-read`,
    where: `${arm.id} C read`,
    script: readScript(`${arm.id}-c-read`),
    service,
    dataDir: path.join(dir, "data-c"),
  });
  const record = classifyRead(read, spec.keyA, ctx.provider, `${arm.id} C read`);
  readLine(arm.id, "the third build", record, "refused");
  arm.third = {
    versionBefore,
    versionAfter,
    signature,
    read: record,
    expected: "refused",
    drEqualsB: signature.designatedRequirement === arm.b.designatedRequirement,
  };
  if (record.outcome !== "read") await settleSecurityAgent(ctx, arm, record);
}

function keyOccurrences(file: string, keys: readonly string[]): number {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch {
    return 0;
  }
  let count = 0;
  for (const key of keys) {
    const needle = Buffer.from(key, "utf8");
    let from = 0;
    for (;;) {
      const at = bytes.indexOf(needle, from);
      if (at === -1) break;
      count += 1;
      from = at + 1;
    }
  }
  return count;
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) walk(child);
      else files.push(child);
    }
  };
  walk(dir);
  return files;
}

function writeRecord(record: ExperimentRecord, checker: Checker, stopReason: string | null, out: string): void {
  record.failures = stopReason === null ? checker.list : [...checker.list, `stopped: ${stopReason}`];
  record.status = checker.ok ? (stopReason === null ? "ok" : "stopped") : "failed";
  record.endedAt = new Date().toISOString();
  let text = `${JSON.stringify(record, null, 2)}\n`;
  const carriers = generatedKeys.filter((key) => text.includes(key));
  if (carriers.length > 0) {
    for (const key of carriers) text = text.split(key).join("<key-bytes-redacted>");
    checker.fail(`the record would have carried ${carriers.length} key byte sequence(s); they were redacted (this still fails the run)`);
    record.failures = checker.list;
    record.status = "failed";
    text = `${JSON.stringify(record, null, 2)}\n`;
  }
  const phraseCarriers = signingPassphrases.filter((phrase) => phrase !== "" && text.includes(phrase));
  if (phraseCarriers.length > 0) {
    for (const phrase of phraseCarriers) text = text.split(phrase).join("<passphrase-redacted>");
    checker.fail(`the record would have carried the signing passphrase; it was redacted (this still fails the run)`);
    record.failures = checker.list;
    record.status = "failed";
    text = `${JSON.stringify(record, null, 2)}\n`;
  }
  for (const key of generatedKeys) {
    if (text.includes(key)) throw new Error("the record still carries key bytes after redaction; refusing to write it");
  }
  for (const phrase of signingPassphrases) {
    if (phrase !== "" && text.includes(phrase)) throw new Error("the record still carries the signing passphrase after redaction; refusing to write it");
  }
  writeFileSync(out, text);
  console.log(`[record] wrote ${out} (${Buffer.byteLength(text, "utf8")} bytes, status ${record.status})`);
}

async function runExperiment(options: Options): Promise<number> {
  const keychainMode = options.keychain;
  if (keychainMode === null) throw new Error("--keychain is required; parseArgs rejects a run without it");
  const checker = new Checker();
  const printed: string[] = [];
  for (const level of ["log", "error"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      printed.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
      original(...args);
    };
  }
  const loginPath = path.join(homedir(), "Library", "Keychains", "login.keychain-db");
  const record: ExperimentRecord = {
    tool: ".harness/tools/keychain-experiment.ts",
    goal: "0018",
    startedAt: new Date().toISOString(),
    endedAt: null,
    platform: { swVers: "", machine: "" },
    runs: {},
    keychain: {
      variant: keychainMode,
      path: "",
      password: keychainMode === "experiment" ? "empty (see the tool header)" : "not known to this run (the login keychain)",
      defaultBefore: null,
      searchListBefore: null,
      defaultDuring: null,
      searchListDuring: null,
      defaultAfter: null,
      searchListAfter: null,
      deleted: false,
      loginPath,
      loginResidue: [],
      loginCleanup: [],
      signing: { path: "", password: "empty (see the tool header)", created: false, uses: [], deleted: null, deleteExit: null },
    },
    guards: { buildsDiffer: null, aCdhash: "", bCdhash: "", log: { prints: 0, keyBytes: 0 } },
    arms: [],
    failures: [],
    notes: [
      "The key is recorded only as its SHA-256; the launch scripts that carried it for the window are removed after each launch, and the cleanup deletes the experiment keychain (experiment variant) or every synthetic item the arm left in the login keychain (login variant).",
      "The signing identity never enters the app's keychain: it is imported into a temporary signing keychain this run creates (`keychain.signing`), which is added to the user search list for the codesign calls alone (each addition and its restoration are in `keychain.signing.uses` and in the log) and deleted in the finally, taking the identity and its key with it.",
      "A read is classified from what happened, never from a message: `read`, `refused`, `blocked` (the read did not complete and the one-probe-a-second SecurityAgent sampler saw a SecurityAgent while the launch ran) or `failed`; a `failed` read fails the run, so a green run is one where the experiment actually happened.",
      "Experiment variant: the login keychain is left as found — each arm's service is looked up there before and after the arm (the lookup's exit code only, never -g, which would withdraw the secret), and the finally deletes any hit and fails the run. Login variant: the item lives there by design, and the finally deletes it and records the exit.",
      "The simulated allow adds a partition id only: when an item carries no partition entry (partitions empty, partitionEntry false) the allow is recorded as skipped, the application-list half of a learner's Always Allow is then not simulated, and in the login variant a keychain password that cannot be presented is recorded as the attempt's exit in the skip reason.",
    ],
    status: "running",
  };
  // macOS resolves /var to /private/var in security's output, so the tool carries one resolved form from here on.
  const temp = realpathSync(mkdtempSync(path.join(tmpdir(), "passquest-keychain-experiment-")));
  const keychain = keychainPaths(keychainMode, loginPath, temp).credential;
  const registry = path.join(temp, "registry.json");
  const provider = startProviderStub();
  writeStubRegistry(registry, provider.endpoint);
  const swVers = await tool("sw_vers", ["-productVersion"]);
  const machine = await tool("uname", ["-m"]);
  record.platform.swVers = swVers.stdout.trim();
  record.platform.machine = machine.stdout.trim();
  record.keychain.path = keychain;
  console.log(`[host] macOS ${record.platform.swVers} on ${record.platform.machine}`);

  let stopReason: string | null = null;
  try {
    if (keychainMode === "login") {
      const before = await keychainSnapshot();
      record.keychain.defaultBefore = before.default;
      record.keychain.searchListBefore = before.list;
      console.log(`[keychain] login variant: the user default is ${before.default ?? "(none)"}; the search list is ${(before.list ?? []).join(", ") || "(none)"}`);
      checker.check(
        "credential keychain: the login variant stores into the runner's login keychain",
        before.default === keychain,
        `security default-keychain -d user -> ${before.default ?? "(none)"}, the login keychain the app stores its credential in`,
        `the runner's default keychain is ${before.default ?? "(none)"}, not ${keychain}; the app would store where this run does not measure`,
      );
    }
    const a = await inspectRoot(path.resolve(options.aRoot), "a", checker);
    const b = await inspectRoot(path.resolve(options.bRoot), "b", checker);
    record.runs = { a, b };
    if (a.commit !== "(git failed)" && a.commit === b.commit) {
      checker.fail(`A and B are the same commit ${a.commit}; an upgrade needs two`);
    }

    if (keychainMode === "experiment") {
      const create = await tool("security", ["create-keychain", "-p", "", keychain]);
      if (!checker.check("keychain: security create-keychain", create.code === 0, `security create-keychain -p "" ${keychain} -> exit 0`, `security create-keychain exited ${create.code}: ${observedTail(create)}`)) {
        throw new StopRun("the experiment keychain could not be created");
      }
      const before = await keychainSnapshot();
      record.keychain.defaultBefore = before.default;
      record.keychain.searchListBefore = before.list;
      console.log(`[keychain] before: default ${before.default ?? "(none)"}; search list ${(before.list ?? []).join(", ") || "(none)"}`);
      const setDefault = await tool("security", ["default-keychain", "-d", "user", "-s", keychain]);
      const setList = await tool("security", ["list-keychains", "-d", "user", "-s", keychain]);
      checker.check(
        "keychain: made the experiment keychain the user default and sole search entry",
        setDefault.code === 0 && setList.code === 0,
        `security default-keychain -s -> ${setDefault.code}; security list-keychains -s -> ${setList.code}`,
        `security default-keychain exited ${setDefault.code}, security list-keychains exited ${setList.code}: ${observedTail(setDefault.code === 0 ? setList : setDefault)}`,
      );
      const during = await keychainSnapshot();
      record.keychain.defaultDuring = during.default;
      record.keychain.searchListDuring = during.list;
      checker.check(
        "keychain: the experiment keychain is the user default and the sole search entry",
        during.default === keychain && (during.list ?? []).length === 1 && during.list?.[0] === keychain,
        `default ${during.default ?? "(none)"}; search list ${(during.list ?? []).join(", ") || "(none)"}`,
        `the app can still reach another store: default ${during.default ?? "(none)"}, search list ${(during.list ?? []).join(", ") || "(none)"}; the item would land somewhere this run does not measure`,
      );
    }

    const ctx: Ctx = { keychainMode, temp, keychain, provider, registry, record, checker, a, b, stopReason: null, guardsDone: false, loginPath, signingKeychain: null };
    const id = options.arms[0]!;
    console.log(`\n[arm ${id}] starting`);
    try {
      await runArm(ctx, id);
    } catch (error) {
      if (error instanceof StopRun) ctx.stopReason = error.message;
      else throw error;
    }
    if (record.guards.buildsDiffer === null) {
      checker.fail("guard: the two builds' cdhashes were never compared (the arm did not reach the pair guard), so the run's premise is unproven");
    }
    for (const arm of record.arms) {
      if (arm.skipped === undefined || arm.id === "project") continue;
      checker.fail(`arm ${arm.id}: skipped (${arm.skipped}); only the project arm's secret-driven skip is expected, so this run proves nothing about the ${arm.id} arm`);
    }
    stopReason = ctx.stopReason;
  } catch (error) {
    if (error instanceof StopRun) stopReason = error.message;
    else throw error;
  } finally {
    provider.stop();
    await releaseSigningKeychain(checker, record);
    if (keychainMode === "experiment") {
      await releaseExperimentKeychain(checker, record, keychain);
    } else {
      await sweepLoginKeychain(checker, record, keychain);
    }
    const leaks = filesUnder(temp)
      .filter((file) => path.resolve(file) !== path.resolve(keychain))
      .map((file) => ({ file, count: keyOccurrences(file, generatedKeys) }))
      .filter((entry) => entry.count > 0);
    if (leaks.length > 0) {
      checker.fail(`the key bytes reached the filesystem: ${leaks.map((entry) => `${entry.file} (${entry.count})`).join(", ")}`);
    } else {
      console.log(`[guard] no key bytes under ${temp} outside the keychain that holds them`);
    }
    const logHits = generatedKeys.filter((key) => printed.join("\n").includes(key));
    record.guards.log = { prints: printed.length, keyBytes: logHits.length };
    if (logHits.length > 0) {
      checker.fail(
        `the key bytes reached this run's log: ${logHits.length} of ${generatedKeys.length} generated key(s) appear in the ${printed.length} line(s) this tool printed, and the log is uploaded next to the record`,
      );
    } else {
      console.log(`[guard] no key bytes in the ${printed.length} line(s) this tool printed`);
    }
    const phraseHits = signingPassphrases.filter((phrase) => phrase !== "" && printed.join("\n").includes(phrase));
    if (phraseHits.length > 0) {
      checker.fail(
        `the signing passphrase reached this run's log: ${phraseHits.length} value(s) appear in the ${printed.length} line(s) this tool printed, and the log is uploaded next to the record`,
      );
    } else if (signingPassphrases.length > 0) {
      console.log(`[guard] no signing passphrase in the ${printed.length} line(s) this tool printed`);
    }
    if (stopReason !== null) console.log(`[stop] ${stopReason}`);
    // Written after the temp tree is removed: a throw here must not leave the decoded signing material behind.
    if (!(await removeTree(temp))) console.log(`[cleanup] could not remove ${temp}`);
    else console.log(`[cleanup] removed ${temp} and every dump or decoded signing material in it`);
    writeRecord(record, checker, stopReason, path.resolve(options.out));
  }
  checker.summary("keychain experiment");
  return checker.ok ? 0 : 1;
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (options.error !== null) {
    process.stderr.write(`keychain-experiment: ${options.error}\n\n${USAGE}\n`);
    return 2;
  }
  if (options.selfCheck) return selfCheck();
  if (process.platform !== "darwin") {
    process.stderr.write(`keychain-experiment: this tool asserts a Keychain experiment, which is macOS-only (process.platform = ${process.platform}); the macOS job runs it\n`);
    return 2;
  }
  return runExperiment(options);
}

await runMain("keychain-experiment", main);
