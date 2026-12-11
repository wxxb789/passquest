import path from "node:path";

import type { ProviderStub } from "../lib/desktop-page.ts";
import {
  agentRespawned,
  buildGuardProblem,
  classifyRead,
  classifyRefusal,
  decryptAclAdmits,
  findIdentityLines,
  itemGuardProblem,
  KEYCHAINS,
  keychainPaths,
  parseArgs,
  parseDesignatedRequirement,
  parseDumpItem,
  partitionGuardProblem,
  requirementProblem,
} from "./keychain-experiment-logic.ts";
import type { AgentScan, LaunchOutcome } from "./keychain-experiment-logic.ts";

// Fixtures mirror SecurityTool's own print format (Security-61901.120.67, keychain_utilities.c).
function fixtureDump(service: string, account: string, access: string): string {
  return [
    `keychain: "/Users/runner/work/_temp/passquest-keychain-experiment-self/experiment.keychain"`,
    `version: 512`,
    `class: "genp"`,
    `attributes:`,
    `    0x00000007 <blob>="${service}"`,
    `    0x00000008 <blob>=<NULL>`,
    `    "acct"<blob>="${account}"`,
    `    "cdat"<timedate>=0x32303236313132323031323334355A00  "20261122012345Z\\000"`,
    `    "labl"<blob>="${service}"`,
    `    "svce"<blob>="${service}"`,
    access,
  ].join("\n");
}

const FRESH_ITEM_ACCESS = [
  `access: 2 entries`,
  `    entry 0:`,
  `        authorizations (1): decrypt`,
  `        don't-require-password`,
  `        description: <NULL>`,
  `        applications: <null>`,
  `    entry 1:`,
  `        authorizations (1): partition_id`,
  `        don't-require-password`,
  `        description: cdhash:1111111111111111111111111111111111111111111111111111111111111111`,
  `        applications: <null>`,
].join("\n");

const ALLOWED_APP_ACCESS = [
  `access: 2 entries`,
  `    entry 0:`,
  `        authorizations (1): decrypt`,
  `        don't-require-password`,
  `        description: <NULL>`,
  `        applications (1):`,
  `            0: 0x00000000000000200C51A9F4  " \\000\\012\\000\\000"`,
  `                requirement: identifier "com.github.wxxb789.passquest" and cdhash H"2222222222222222222222222222222222222222"`,
  `    entry 1:`,
  `        authorizations (1): partition_id`,
  `        don't-require-password`,
  `        description: cdhash:1111111111111111111111111111111111111111111111111111111111111111`,
  `        applications: <null>`,
].join("\n");

const BROKEN_PARTITION_ACCESS = [
  `access: 2 entries`,
  `    entry 0:`,
  `        authorizations (1): decrypt`,
  `        don't-require-password`,
  `        description: <NULL>`,
  `        applications: <null>`,
  `    entry 1:`,
  `        authorizations (1): partition_id`,
  `        don't-require-password`,
  `        description: invalid partition ID: <NULL>`,
  `        applications: <null>`,
].join("\n");

// Run 44928776617's ad-hoc item, verbatim from the uploaded log's dump.
const OBSERVED_ACL_SERVICE = "passquest-keychain-experiment-4264-1795281297551-adhoc";
const OBSERVED_A_DR = `cdhash H"b9bcd4b4f4cab7f45281383a3b1b0ae7016da185"`;

const NO_PARTITION_ACCESS = [
  `access: 3 entries`,
  `    entry 0:`,
  `        authorizations (1): encrypt`,
  `        don't-require-password`,
  `        description: ${OBSERVED_ACL_SERVICE}`,
  `        applications: <null>`,
  `    entry 1:`,
  `        authorizations (6): decrypt derive export_clear export_wrapped mac sign`,
  `        don't-require-password`,
  `        description: ${OBSERVED_ACL_SERVICE}`,
  `        applications (1):`,
  `            0: /private/var/folders/q2/p1t6rgxj5fj32g1dc7dmd49r0000gn/T/passquest-keychain-experiment-IJLZJa/arm-adhoc/install/Pass Quest.app (OK)`,
  `                requirement: ${OBSERVED_A_DR}`,
  `    entry 2:`,
  `        authorizations (1): change_acl`,
  `        don't-require-password`,
  `        description: ${OBSERVED_ACL_SERVICE}`,
  `        applications (0):`,
].join("\n");

interface SelfCase {
  name: string;
  run: () => string | null;
}

const A_PARTITION = "cdhash:1111111111111111111111111111111111111111111111111111111111111111";
const B_PARTITION = "cdhash:2222222222222222222222222222222222222222222222222222222222222222";
const B_DR_CDHASH = `designated => cdhash H"2222222222222222222222222222222222222222"`;
const B_DR = `cdhash H"2222222222222222222222222222222222222222"`;

const SELF_CASES: readonly SelfCase[] = [
  {
    name: "a fresh item's any-application owner and partition entry",
    run: () => {
      const item = parseDumpItem(fixtureDump("svc", "acct", FRESH_ITEM_ACCESS), "svc", "acct");
      if (!item.found) return "the item was not found";
      if (item.partitions.join(",") !== A_PARTITION) return `partitions = [${item.partitions.join(", ")}]`;
      if (!item.anyApplication) return "the owner entry was not read as any application";
      if (item.requirements.length !== 0) return `requirements = [${item.requirements.map((entry) => entry.requirement).join(", ")}]`;
      if (item.entries.length !== 2) return `entries = ${item.entries.length}`;
      return null;
    },
  },
  {
    name: "an item of another service is not the item",
    run: () => {
      const item = parseDumpItem(fixtureDump("other", "acct", FRESH_ITEM_ACCESS), "svc", "acct");
      return item.found ? "the other service's item was found" : null;
    },
  },
  {
    name: "an unparsable partition description yields no partition list and still fails the item guard",
    run: () => {
      const item = parseDumpItem(fixtureDump("svc", "acct", BROKEN_PARTITION_ACCESS), "svc", "acct");
      if (item.partitions.length !== 0) return `partitions = [${item.partitions.join(", ")}]`;
      const problem = itemGuardProblem(item);
      return problem === null ? "the item guard passed although the partition entry's value cannot be read" : null;
    },
  },
  {
    name: "two equal cdhashes fail the pair guard; two different ones pass",
    run: () => {
      if (buildGuardProblem("aa", "aa") === null) return "equal cdhashes passed the guard";
      if (buildGuardProblem("aa", "bb") !== null) return "different cdhashes failed the guard";
      if (buildGuardProblem("", "bb") === null) return "a missing cdhash passed the guard";
      return null;
    },
  },
  {
    name: "the computed partition must equal the stored one",
    run: () => {
      if (partitionGuardProblem(A_PARTITION, A_PARTITION) !== null) return "equal partition ids failed the guard";
      if (partitionGuardProblem(A_PARTITION, null) === null) return "a stored value of null passed the guard";
      if (partitionGuardProblem(A_PARTITION, B_PARTITION) === null) return "different partition ids passed the guard";
      return null;
    },
  },
  {
    name: "the partition list refuses a build whose cdhash is absent",
    run: () => {
      const item = parseDumpItem(fixtureDump("svc", "acct", FRESH_ITEM_ACCESS), "svc", "acct");
      const classification = classifyRefusal(item, B_PARTITION, B_DR_CDHASH);
      if (classification.refusesBy !== "partition") return `refusesBy = ${classification.refusesBy}`;
      if (classification.partition !== "absent") return `partition = ${classification.partition}`;
      if (classification.application !== "admitted-any") return `application = ${classification.application}`;
      return null;
    },
  },
  {
    name: "an application requirement matching the DR admits the build (partition admitted too)",
    run: () => {
      const item = parseDumpItem(fixtureDump("svc", "acct", ALLOWED_APP_ACCESS), "svc", "acct");
      const classification = classifyRefusal(item, A_PARTITION, B_DR_CDHASH);
      if (classification.refusesBy !== "neither") return `refusesBy = ${classification.refusesBy}`;
      if (classification.requirementMatch !== "cdhash") return `requirementMatch = ${classification.requirementMatch}`;
      return null;
    },
  },
  {
    name: "an application requirement it does not match refuses the build",
    run: () => {
      const item = parseDumpItem(fixtureDump("svc", "acct", ALLOWED_APP_ACCESS), "svc", "acct");
      const classification = classifyRefusal(item, A_PARTITION, `designated => cdhash H"3333333333333333333333333333333333333333"`);
      if (classification.refusesBy !== "application") return `refusesBy = ${classification.refusesBy}`;
      if (classification.application !== "refused") return `application = ${classification.application}`;
      return null;
    },
  },
  {
    name: "a DR with no cdhash against an app list of requirements is unknown, never a match",
    run: () => {
      const item = parseDumpItem(fixtureDump("svc", "acct", ALLOWED_APP_ACCESS), "svc", "acct");
      const classification = classifyRefusal(item, A_PARTITION, `designated => identifier "com.github.wxxb789.passquest" and certificate root = H"4444"`);
      return classification.requirementMatch === "none" ? null : "a requirement was matched although it should not be";
    },
  },
  {
    name: "codesign's implied requirement (a source comment) parses, and only an ad-hoc build may carry one",
    run: () => {
      const parsed = parseDesignatedRequirement(`Executable=/tmp/A.app/Contents/MacOS/passquest-desktop\n# designated => cdhash H"2222222222222222222222222222222222222222"\n`);
      if (!parsed.implied) return "the commented form was not read as the implied one";
      if (parsed.designatedRequirement !== `cdhash H"2222222222222222222222222222222222222222"`) return `designatedRequirement = ${JSON.stringify(parsed.designatedRequirement)}`;
      if (requirementProblem(parsed, false) !== null) return "an ad-hoc build's implied requirement failed the guard";
      if (requirementProblem(parsed, true) === null) return "a re-signed build's implied requirement passed, although the re-sign did not take";
      return null;
    },
  },
  {
    name: "a stored requirement (the plain form) parses and satisfies the re-sign rule",
    run: () => {
      const stored = `identifier "com.github.wxxb789.passquest" and certificate root = H"4444444444444444444444444444444444444444"`;
      const parsed = parseDesignatedRequirement(`Executable=/tmp/A.app/Contents/MacOS/passquest-desktop\ndesignated => ${stored}\n`);
      if (parsed.implied) return "the plain form was read as implied";
      if (parsed.designatedRequirement !== stored) return `designatedRequirement = ${JSON.stringify(parsed.designatedRequirement)}`;
      const problem = requirementProblem(parsed, true);
      return problem === null ? null : `a stored requirement failed the re-sign rule: ${problem}`;
    },
  },
  {
    name: "an output with no designated requirement at all is empty and fails the guard",
    run: () => {
      const parsed = parseDesignatedRequirement("Executable=/tmp/A.app/Contents/MacOS/passquest-desktop\nSignature=adhoc\n");
      if (parsed.designatedRequirement !== "" || parsed.implied) return `parsed = ${JSON.stringify(parsed)}`;
      return requirementProblem(parsed, false) === null ? "an empty requirement passed the guard" : null;
    },
  },
  {
    name: "an identity the system does not trust is listed only by find-identity without -v",
    run: () => {
      const cn = "Pass Quest Keychain Experiment";
      const sha1 = "0123456789abcdef0123456789abcdef01234567";
      const all = `\nPolicy: Code Signing\n  Matching identities\n  1) 0123456789ABCDEF0123456789ABCDEF01234567 "${cn}" (CSSMERR_TP_NOT_TRUSTED)\n     1 identities found\n\n  Valid identities only\n     0 valid identities found\n`;
      const validOnly = `     0 valid identities found\n`;
      const listed = findIdentityLines(all);
      if (listed.length !== 1) return `the full output gave ${listed.length} identity line(s)`;
      if (listed[0]!.sha1 !== sha1) return `the SHA-1 was read as ${listed[0]!.sha1}`;
      if (listed[0]!.label !== cn) return `the label was read as ${JSON.stringify(listed[0]!.label)}`;
      if (findIdentityLines(validOnly).length !== 0) return "the -v listing carries an identity line, although none of the run's identities is valid";
      return null;
    },
  },
  {
    name: "a read is classified from what happened, and only a SecurityAgent sample makes it blocked",
    run: () => {
      const provider: ProviderStub = { endpoint: "", responsesEndpoint: "", received: [], respond: () => new Response("{}"), stop: () => {} };
      const scan = (matches: number): AgentScan => ({
        probes: 3,
        error: null,
        matches: Array.from({ length: matches }, (_, index) => ({
          at: `2026-11-22T00:00:0${index}.000Z`,
          lines: [`${1000 + index} /System/Library/CoreServices/SecurityAgent.app/Contents/MacOS/SecurityAgent`],
        })),
      });
      const outcome = (kind: LaunchOutcome["kind"], value: unknown, matches: number): LaunchOutcome => ({
        kind,
        value,
        output: "…",
        messages: ["the launch did not complete"],
        agentScan: scan(matches),
      });
      const killedWithAgent = classifyRead(outcome("killed", undefined, 1), "k", provider, "fixture");
      if (killedWithAgent.outcome !== "blocked") return `a kill with a SecurityAgent sampled gave ${killedWithAgent.outcome}`;
      const killedWithout = classifyRead(outcome("killed", undefined, 0), "k", provider, "fixture");
      if (killedWithout.outcome !== "failed") return `a kill with no SecurityAgent sampled gave ${killedWithout.outcome}`;
      const stuckWithAgent = classifyRead(outcome("ok", { state: "no-row" }, 1), "k", provider, "fixture");
      if (stuckWithAgent.outcome !== "blocked") return `a window that never rendered the row, with an agent, gave ${stuckWithAgent.outcome}`;
      const stuckWithout = classifyRead(outcome("ok", { state: "no-credential" }, 0), "k", provider, "fixture");
      if (stuckWithout.outcome !== "failed") return `a window that never showed the credential state, without an agent, gave ${stuckWithout.outcome}`;
      const refused = classifyRead(outcome("ok", { state: "missing", errorBar: "the credential store could not be read" }, 0), "k", provider, "fixture");
      if (refused.outcome !== "refused") return `a missing row gave ${refused.outcome}`;
      const carried: ProviderStub = { ...provider, received: [{ authorization: "Bearer k", path: "/v1/chat/completions", raw: "{}", sha256: "0" }] };
      const read = classifyRead(outcome("ok", { state: "present" }, 0), "k", carried, "fixture");
      if (read.outcome !== "read" || !read.providerCarriedKey) return `a present row the stub saw the key for gave ${read.outcome} (carried=${String(read.providerCarriedKey)})`;
      const presentWithout = classifyRead(outcome("ok", { state: "present" }, 0), "k", provider, "fixture");
      if (presentWithout.outcome !== "failed") return `a present row the stub never saw the key for gave ${presentWithout.outcome}`;
      const empty = classifyRead(outcome("ok", {}, 0), "k", provider, "fixture");
      return empty.outcome === "failed" ? null : `an unreadable page state gave ${empty.outcome}`;
    },
  },
  {
    name: "the no-partition-entry item of run 44928776617 parses, passes the item guard, and refuses on the decrypt entry's application list",
    run: () => {
      const item = parseDumpItem(fixtureDump(OBSERVED_ACL_SERVICE, "acct", NO_PARTITION_ACCESS), OBSERVED_ACL_SERVICE, "acct");
      if (!item.found) return "the item was not found";
      if (item.partitionEntry) return "a partition entry was read although the dump carries none";
      if (item.partitions.length !== 0) return `partitions = [${item.partitions.join(", ")}]`;
      if (item.anyApplication) return "the encrypt entry's any-application list was read as the item's application verdict";
      if (item.entries.length !== 3) return `entries = ${item.entries.length}`;
      if (item.requirements.length !== 1 || item.requirements[0]!.requirement !== OBSERVED_A_DR) {
        return `requirements = ${JSON.stringify(item.requirements)}`;
      }
      const problem = itemGuardProblem(item);
      if (problem !== null) return `the item guard failed the observed ACL: ${problem}`;
      const classification = classifyRefusal(item, B_PARTITION, B_DR);
      if (classification.partition !== "none") return `partition = ${classification.partition}`;
      if (classification.application !== "refused") return `application = ${classification.application}`;
      if (classification.refusesBy !== "application") return `refusesBy = ${classification.refusesBy}`;
      return null;
    },
  },
  {
    name: "bInDecryptAcl: only the decrypt entry's application list can match the designated requirement",
    run: () => {
      const item = parseDumpItem(fixtureDump(OBSERVED_ACL_SERVICE, "acct", NO_PARTITION_ACCESS), OBSERVED_ACL_SERVICE, "acct");
      if (!decryptAclAdmits(item, OBSERVED_A_DR)) return "A's own requirement was not matched in the decrypt entry";
      if (decryptAclAdmits(item, B_DR)) return "another build's requirement matched the decrypt entry";
      const any = parseDumpItem(fixtureDump("svc", "acct", FRESH_ITEM_ACCESS), "svc", "acct");
      if (decryptAclAdmits(any, B_DR)) return "an any-application decrypt entry reported a requirement match";
      return null;
    },
  },
  {
    name: "one arm and one keychain per run",
    run: () => {
      const run = parseArgs(["--a-root", "a", "--b-root", "b", "--out", "o", "--arms", "adhoc", "--keychain", "login"]);
      if (run.error !== null) return `a valid one-arm login run was rejected: ${run.error}`;
      if (run.arms.join(",") !== "adhoc" || run.keychain !== "login") return `parsed arms=${run.arms.join(",")} keychain=${String(run.keychain)}`;
      if (parseArgs(["--a-root", "a", "--b-root", "b", "--out", "o", "--arms", "adhoc,self-signed", "--keychain", "login"]).error === null) return "two arms were accepted";
      if (parseArgs(["--a-root", "a", "--b-root", "b", "--out", "o", "--arms", "adhoc", "--keychain", "keychain"]).error === null) return "an unknown --keychain was accepted";
      if (parseArgs(["--a-root", "a", "--b-root", "b", "--out", "o", "--keychain", "login"]).error === null) return "a run without --arms was accepted";
      if (parseArgs(["--a-root", "a", "--b-root", "b", "--out", "o", "--arms", "adhoc"]).error === null) return "a run without --keychain was accepted";
      return null;
    },
  },
  {
    name: "a SecurityAgent record tells a launchd respawn from the same process",
    run: () => {
      const before = ["7557 /System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent"];
      const after = ["8112 /System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent"];
      if (!agentRespawned(before, after)) return "a new pid was not read as a respawn";
      if (agentRespawned(before, before)) return "the same pid was read as a respawn";
      if (agentRespawned(before, [])) return "an empty after-list was read as a respawn";
      return agentRespawned([], after) ? null : "the first SecurityAgent seen was not read as a respawn";
    },
  },
  {
    name: "the credential keychain and the signing keychain are two different keychains",
    run: () => {
      const login = "/Users/runner/Library/Keychains/login.keychain-db";
      const temp = path.join("/private/var/folders/q2/passquest-keychain-experiment-IJLZJa");
      const expectedCredential = { experiment: path.join(temp, "experiment.keychain"), login };
      for (const mode of KEYCHAINS) {
        const paths = keychainPaths(mode, login, temp);
        if (paths.credential !== expectedCredential[mode]) return `${mode}: the credential keychain is ${paths.credential}`;
        if (paths.credential === paths.signing) return `${mode}: the identity would land in the app's own keychain (${paths.credential})`;
        if (path.dirname(paths.signing) !== temp) return `${mode}: the signing keychain ${paths.signing} is not under the run's temp tree`;
      }
      return null;
    },
  },
];

export function selfCheck(): number {
  let failed = 0;
  for (const item of SELF_CASES) {
    const problem = item.run();
    if (problem === null) console.log(`[self-check] ${item.name}: pass`);
    else {
      failed += 1;
      console.log(`[self-check] ${item.name}: FAIL — ${problem}`);
    }
  }
  console.log(`[self-check] ${SELF_CASES.length - failed} of ${SELF_CASES.length} case(s) passed`);
  return failed === 0 ? 0 : 1;
}
