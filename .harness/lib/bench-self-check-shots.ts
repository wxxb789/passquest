import {
  compareShots,
  CONTENT_HEIGHT,
  CONTENT_SIZE,
  CONTENT_WIDTH,
  launchPlan,
  loafTotals,
  pngSize,
  PREPARE_GUARDS_WHY,
  prepareScript,
  readShotLaunch,
  readVisualAllowlist,
  recordShapeProblems,
  seedProblems,
  SHOT_STATES,
  shotScript,
  shotStateOf,
  smokeLaunchPlan,
  templatePlan,
  timingScript,
  viewportProblems,
  visualFindings,
} from "./bench.ts";
import type { ShotRecord, VisualAllowEntry } from "./bench.ts";
import type { SelfCheckCase } from "./bench-self-check.ts";

const expect = (ok: boolean, message: string): string | null => (ok ? null : message);

export function shotSelfCheckCases(): SelfCheckCase[] {
  const auditedViewport = { width: CONTENT_WIDTH, height: CONTENT_HEIGHT, dpr: 1 };
  const shotRecord = (file: string, bytes: number, sha256: string, dpr = 1.25): ShotRecord => ({
    file,
    bytes,
    sha256,
    geometry: { cssWidth: CONTENT_WIDTH, cssHeight: CONTENT_HEIGHT, dpr, pxWidth: CONTENT_WIDTH * dpr, pxHeight: CONTENT_HEIGHT * dpr },
  });
  return [
    {
      name: "shot launch: a capture parses",
      check: () => {
        const { reading, problems } = readShotLaunch({
          engine: { userAgent: "ua" },
          readyAt: 2,
          viewport: auditedViewport,
          guards: { visibility: "visible", ticks: 31, elapsedMs: 480 },
          shots: "captured",
          file: "today.png",
          titlebar: { room: { height: 40, left: 0, right: 138, bottom: 40 }, marker: true },
          loaf: { supported: true, entries: 2, totalMs: 40, maxMs: 25 },
        });
        return expect(
          problems.length === 0 &&
            reading?.shots === "captured" &&
            reading.file === "today.png" &&
            reading.viewport?.width === CONTENT_WIDTH &&
            reading.loaf?.entries === 2 &&
            !reading.guardsFailed &&
            reading.titlebar?.room.right === 138 &&
            reading.titlebar.marker === true,
          `reading ${JSON.stringify(reading)}, problems ${JSON.stringify(problems)}`,
        );
      },
    },
    {
      name: "shot launch must fail: a capture without a titlebar reading",
      check: () => {
        const { reading, problems } = readShotLaunch({
          engine: { userAgent: "ua" },
          readyAt: 2,
          viewport: auditedViewport,
          guards: { visibility: "visible", ticks: 31, elapsedMs: 480 },
          shots: "captured",
          file: "today.png",
        });
        return expect(reading === null && problems.some((problem) => problem.includes("titlebar")), `reading ${JSON.stringify(reading)}, problems ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "shot launch must fail: a titlebar reading with a missing room value",
      check: () => {
        const { reading, problems } = readShotLaunch({
          engine: { userAgent: "ua" },
          readyAt: 2,
          viewport: auditedViewport,
          guards: { visibility: "visible", ticks: 31, elapsedMs: 480 },
          shots: "captured",
          file: "today.png",
          titlebar: { room: { height: 40, left: 0, bottom: 40 }, marker: true },
        });
        return expect(
          reading === null && problems.some((problem) => problem.includes("right")),
          `reading ${JSON.stringify(reading)}, problems ${JSON.stringify(problems)}`,
        );
      },
    },
    {
      name: "shot launch must fail: a capture with no result field",
      check: () => {
        const { reading, problems } = readShotLaunch({
          engine: { userAgent: "ua" },
          readyAt: 2,
          viewport: auditedViewport,
          guards: { visibility: "visible", ticks: 31, elapsedMs: 480 },
        });
        return expect(reading === null && problems.some((problem) => problem.includes("shots")), `reading ${JSON.stringify(reading)}, problems ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "shot launch: a guard-failed shot parses without a result field",
      check: () => {
        const { reading, problems } = readShotLaunch({
          engine: { userAgent: "ua" },
          readyAt: 2,
          viewport: auditedViewport,
          guards: { visibility: "hidden", ticks: 1, elapsedMs: 750 },
        });
        return expect(problems.length === 0 && reading?.guardsFailed === true, `reading ${JSON.stringify(reading)}, problems ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "shots must fail: differing bytes",
      check: () => {
        const a = { today: shotRecord("today.png", 10, "aa") };
        const b = { today: shotRecord("today.png", 10, "bb") };
        const { rows } = compareShots(a, b);
        return expect(rows.length === SHOT_STATES.length && rows[0]?.state === "today" && rows[0]?.identical === false, `rows = ${JSON.stringify(rows)}`);
      },
    },
    {
      name: "shots must fail: a state only one side captured",
      check: () => {
        const a = { today: shotRecord("today.png", 10, "aa") };
        const { problems } = compareShots(a, {});
        return expect(problems.some((problem) => problem.includes("from A only")), `problems = ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "shots: equal bytes of both sides are identical",
      check: () => {
        const shots = { today: shotRecord("today.png", 10, "aa"), "sheet-open": shotRecord("sheet-open.png", 11, "ab") };
        const { rows, problems } = compareShots(shots, shots);
        return expect(problems.length === 0 && rows.filter((row) => row.identical).length === 2, `rows = ${JSON.stringify(rows)}, problems ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "shots must fail: a geometry difference between A and B",
      check: () => {
        const a = { today: shotRecord("today.png", 10, "aa") };
        const b = { today: shotRecord("today.png", 10, "bb", 1) };
        const { problems } = compareShots(a, b);
        return expect(problems.some((problem) => problem.includes("geometry") && problem.includes("dpr 1.25")), `problems = ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "viewport: the audited page area passes",
      check: () => expect(viewportProblems("shot-a-today", { width: CONTENT_WIDTH, height: CONTENT_HEIGHT, dpr: 1.25 }).length === 0, `problems = ${JSON.stringify(viewportProblems("shot-a-today", { width: CONTENT_WIDTH, height: CONTENT_HEIGHT, dpr: 1.25 }))}`),
    },
    {
      name: "viewport must fail: a page area that is not the audited size",
      check: () => {
        const problems = viewportProblems("shot-a-today", { width: 1024, height: 768, dpr: 1 });
        return expect(problems.length === 1 && (problems[0] ?? "").includes("1024x768") && (problems[0] ?? "").includes(CONTENT_SIZE), `problems = ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "viewport must fail: the width right and the height short",
      check: () => {
        // 1280x780: the clamp a 1280x800 display produces (20 CSS px to the title bar); only the height half of the check rejects it.
        const problems = viewportProblems("shot-a-today", { width: CONTENT_WIDTH, height: 780, dpr: 1.5 });
        return expect(problems.length === 1 && (problems[0] ?? "").includes("1280x780") && (problems[0] ?? "").includes(CONTENT_SIZE), `problems = ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "image: the PNG header carries the pixel size",
      check: () => {
        const bytes = new Uint8Array(24);
        bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        bytes.set([...new TextEncoder().encode("IHDR")], 12);
        const header = new DataView(bytes.buffer);
        header.setUint32(16, 1600);
        header.setUint32(20, 1000);
        const size = pngSize(bytes);
        return expect(size?.width === 1600 && size.height === 1000, `pngSize = ${JSON.stringify(size)}`);
      },
    },
    {
      name: "image must fail: a truncated PNG header",
      check: () => expect(pngSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47])) === null, `pngSize = ${JSON.stringify(pngSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47])))}`),
    },
    {
      name: "loaf: WebView2 totals are carried, an engine without the entry type records null",
      check: () => {
        const supported = loafTotals({ supported: true, entries: 3, totalMs: 120, maxMs: 60 });
        const absent = loafTotals({ supported: false, entries: 0, totalMs: 0, maxMs: 0 });
        return expect(
          supported?.entries === 3 && supported.totalMs === 120 && supported.maxMs === 60 && absent === null,
          `supported ${JSON.stringify(supported)}, absent ${JSON.stringify(absent)}`,
        );
      },
    },
    {
      name: "template: one seed, from the base tree when the two differ",
      check: () => {
        const separate = templatePlan(false);
        const together = templatePlan(true);
        return expect(
          separate.seedKey === "a" && separate.reason.includes("base") && together.seedKey === "b" && together.reason.includes("same commit"),
          `separate ${JSON.stringify(separate)}, together ${JSON.stringify(together)}`,
        );
      },
    },
    {
      name: "seeds: one seeding is a run, two are a finding",
      check: () => {
        const one = seedProblems(["a"]);
        const two = seedProblems(["a", "b"]);
        return expect(one.length === 0 && two.length === 1 && two[0]?.includes("2 tree(s) seeded"), `one ${JSON.stringify(one)}, two ${JSON.stringify(two)}`);
      },
    },
    {
      name: "record shape must fail: a measured launch that requested the hidden window",
      check: () => {
        const plan = { prepare: 1, warmup: 0, measured: 1, control: 0, shots: 0, controlShots: 0, total: 2 };
        const prepareRow = { label: "prepare-a", kind: "prepare", hidden: true, guards: null, guardsWhy: PREPARE_GUARDS_WHY };
        const sampleRow = { label: "sample-b-0", kind: "sample", hidden: false, guards: { visibility: "visible", ticks: 30, elapsedMs: 500 }, guardsWhy: "" };
        const prepareHidden = recordShapeProblems({ seeds: ["a"], rows: [prepareRow], launches: 1, plan: { ...plan, measured: 0, total: 1 } });
        const sampleShown = recordShapeProblems({ seeds: ["a"], rows: [sampleRow], launches: 1, plan: { ...plan, prepare: 0, total: 1 } });
        const sampleHidden = recordShapeProblems({
          seeds: ["a"],
          rows: [prepareRow, { ...sampleRow, hidden: true }],
          launches: 2,
          plan,
        });
        return expect(
          prepareHidden.length === 0 && sampleShown.length === 0 && sampleHidden.length === 1 && (sampleHidden[0] ?? "").includes("sample-b-0"),
          `prepareHidden ${JSON.stringify(prepareHidden)}, sampleShown ${JSON.stringify(sampleShown)}, sampleHidden ${JSON.stringify(sampleHidden)}`,
        );
      },
    },
    {
      name: "record shape must fail: the prepare launch carries a guard reading, or none without a reason",
      check: () => {
        const plan = { prepare: 1, warmup: 0, measured: 1, control: 0, shots: 0, controlShots: 0, total: 2 };
        const silent = recordShapeProblems({ seeds: ["a"], rows: [{ label: "prepare-a", kind: "prepare", hidden: true, guards: null, guardsWhy: "" }], launches: 1, plan: { ...plan, measured: 0, total: 1 } });
        const fake = recordShapeProblems({
          seeds: ["a"],
          rows: [{ label: "prepare-a", kind: "prepare", hidden: true, guards: { visibility: "visible", ticks: 30, elapsedMs: 500 }, guardsWhy: "" }],
          launches: 1,
          plan: { ...plan, measured: 0, total: 1 },
        });
        return expect(
          silent.length === 1 && (silent[0] ?? "").includes("guardsWhy") && fake.length === 1 && (fake[0] ?? "").includes("carries a guard reading"),
          `silent ${JSON.stringify(silent)}, fake ${JSON.stringify(fake)}`,
        );
      },
    },
    {
      name: "prepare: the script must not wait for animation frames",
      check: () => {
        const script = prepareScript();
        const offenders = ["requestAnimationFrame", "benchRafGuard"].filter((token) => script.includes(token));
        return expect(offenders.length === 0, `prepareScript carries ${offenders.join(" and ")}: its window is hidden, a hidden page draws no frames on macOS and Linux, and a wait there never finishes`);
      },
    },
    {
      name: "shot: the feedback-coach script settles the pointer, the readouts and the send's re-read",
      check: () => {
        const script = shotScript("feedback-coach");
        const missing = ["benchInertPointer()", "benchPinMeasurements()", '[data-testid="elapsed"] .num', '[data-testid="coach-reply"] .rmeta .num', '[data-testid="update-row"] .model .num', "the spent budget slot"].filter((token) => !script.includes(token));
        const inertAt = script.indexOf("benchInertPointer();");
        const driverAt = script.indexOf('await startFromSheet("start-skill"');
        return expect(
          missing.length === 0 && inertAt !== -1 && driverAt !== -1 && inertAt < driverAt,
          `the script is missing ${JSON.stringify(missing)} (inert hit-testing at ${inertAt}, the driver at ${driverAt}): a capture that does not settle these shows the runner's cursor, this launch's own measurements and a budget slot the send had not spent yet`,
        );
      },
    },
    {
      name: "shot: the today-dark driver blurs the theme toggle and lets the theme settle before the capture",
      check: () => {
        const script = shotScript("today-dark");
        const clickedAt = script.indexOf(`q('[data-act="theme"]').click();`);
        const captureAt = script.indexOf(`await benchCapture("today-dark")`);
        const driver = clickedAt === -1 || captureAt === -1 ? "" : script.slice(clickedAt, captureAt);
        const missing = ["blur()", "await sleep("].filter((token) => !driver.includes(token));
        return expect(
          clickedAt !== -1 && captureAt !== -1 && missing.length === 0,
          `the theme click at ${clickedAt}, the capture at ${captureAt}, missing ${JSON.stringify(missing)}: the theme action focuses the toggle and WebKit's :focus-visible ring after the driver's synthetic click is per-launch luck, so a capture that does not blur it and settle differs from the base by itself`,
        );
      },
    },
    {
      name: "timing: a measured interaction ends on the mutation that made it true, never on the 50 ms until poll",
      check: () => {
        const script = timingScript();
        const blocks = [...script.matchAll(/const at = benchNow\(\);[\s\S]*?metrics(?:\.\w+|\[[^\]]+\]) = [^;]+;/g)].map((match) => match[0]);
        const offenders = blocks.filter((block) => !block.includes("await benchWaitAt(") || block.includes("until("));
        return expect(
          blocks.length === 4 && offenders.length === 0 && script.includes("new MutationObserver"),
          `4 measured blocks (the three single metrics and the room loop) want the mutation-driven waiter; ${blocks.length} block(s), offenders ${JSON.stringify(offenders)}: a metric taken through the shared 50 ms until poll lands on that poll's grid, so a same-build pair reads a bucket flip as a regression`,
        );
      },
    },
    {
      name: "launches: the plan's total is the sum of its parts",
      check: () => {
        const separate = launchPlan({ samples: 3, warmup: 1, sameBuild: false });
        const together = launchPlan({ samples: 3, warmup: 1, sameBuild: true });
        const smoke = smokeLaunchPlan();
        const sums = [separate, together, smoke].map((plan) => plan.prepare + plan.warmup + plan.measured + plan.control + plan.shots + plan.controlShots);
        return expect(
          separate.total === 43 && together.total === 23 && smoke.total === 8 && sums.every((sum, index) => sum === [separate, together, smoke][index]?.total),
          `separate ${JSON.stringify(separate)}, together ${JSON.stringify(together)}, smoke ${JSON.stringify(smoke)}`,
        );
      },
    },
    {
      name: "launches: attempts multiply the measurement phases and never the shots",
      check: () => {
        const plan = launchPlan({ samples: 3, warmup: 1, sameBuild: false, attempts: 3 });
        const together = launchPlan({ samples: 3, warmup: 1, sameBuild: true, attempts: 3 });
        const one = launchPlan({ samples: 3, warmup: 1, sameBuild: false });
        return expect(
          plan.prepare === 1 &&
            plan.warmup === 6 &&
            plan.measured === 18 &&
            plan.control === 18 &&
            plan.shots === 14 &&
            plan.controlShots === 14 &&
            plan.total === 71 &&
            together.total === 39 &&
            one.total === 43,
          `plan ${JSON.stringify(plan)}, together ${JSON.stringify(together)}, one ${JSON.stringify(one)}`,
        );
      },
    },
    {
      name: "shot tally: every state captured, or the hook absent, or a failure",
      check: () => {
        const captured = shotStateOf({ captured: 7, unbound: 0, failed: 0 }, 7);
        const unbound = shotStateOf({ captured: 0, unbound: 7, failed: 0 }, 7);
        const failed = shotStateOf({ captured: 6, unbound: 0, failed: 1 }, 7);
        return expect(captured === "captured" && unbound === "unbound" && failed === "failed", `captured ${captured}, unbound ${unbound}, failed ${failed}`);
      },
    },
    {
      name: "shot tally must fail: one unbound launch beside six captures is a failure",
      check: () => expect(shotStateOf({ captured: 6, unbound: 1, failed: 0 }, 7) === "failed", `state = ${shotStateOf({ captured: 6, unbound: 1, failed: 0 }, 7)}`),
    },
    {
      name: "allowlist: a differing state is allowed, an identical one is stale",
      check: () => {
        const rows = [
          { state: "today", a: null, b: null, identical: false },
          { state: "report", a: null, b: null, identical: true },
        ];
        const { findings, allowed, stale } = visualFindings(
          rows,
          [
            { state: "today", reason: "the step changes it", os: "any", branch: "" },
            { state: "report", reason: "stale", os: "any", branch: "" },
          ],
          "windows",
          "",
        );
        return expect(findings.length === 0 && allowed.length === 1 && stale.length === 1, `findings ${JSON.stringify(findings)}, allowed ${JSON.stringify(allowed)}, stale ${JSON.stringify(stale)}`);
      },
    },
    {
      name: "allowlist must fail: a differing state nobody names",
      check: () => {
        const rows = [{ state: "today", a: null, b: null, identical: false }];
        const { findings } = visualFindings(rows, [], "macos", "");
        return expect(findings.length === 1 && (findings[0] ?? "").includes("today"), `findings = ${JSON.stringify(findings)}`);
      },
    },
    {
      name: "allowlist: another OS's entry neither allows a difference here nor reads as stale",
      check: () => {
        const differing = [{ state: "today", a: null, b: null, identical: false }];
        const identical = [{ state: "today", a: null, b: null, identical: true }];
        const entry: VisualAllowEntry = { state: "today", reason: "the Windows title area", os: "windows", branch: "" };
        const here = visualFindings(differing, [entry], "macos", "");
        const there = visualFindings(identical, [entry], "macos", "");
        const own = visualFindings(identical, [entry], "windows", "");
        return expect(
          here.findings.length === 1 && here.stale.length === 0 && there.stale.length === 0 && own.stale.length === 1,
          `here ${JSON.stringify(here)}, there ${JSON.stringify(there)}, own ${JSON.stringify(own)}: an entry for this OS that matches nothing is stale, one for another OS is neither a finding nor stale`,
        );
      },
    },
    {
      name: "allowlist: another branch's entry neither allows a difference here nor reads as stale",
      check: () => {
        const differing = [{ state: "today", a: null, b: null, identical: false }];
        const identical = [{ state: "today", a: null, b: null, identical: true }];
        const entry: VisualAllowEntry = { state: "today", reason: "the macOS title area (0022 P3)", os: "macos", branch: "goal/0022-p3" };
        const here = visualFindings(differing, [entry], "macos", "goal/0022-p4");
        const there = visualFindings(identical, [entry], "macos", "goal/0022-p4");
        const unknownDiffers = visualFindings(differing, [entry], "macos", "");
        const unknownSame = visualFindings(identical, [entry], "macos", "");
        return expect(
          here.findings.length === 1 &&
            here.stale.length === 0 &&
            there.stale.length === 0 &&
            unknownDiffers.findings.length === 1 &&
            unknownSame.stale.length === 0,
          `here ${JSON.stringify(here)}, there ${JSON.stringify(there)}, unknownDiffers ${JSON.stringify(unknownDiffers)}, unknownSame ${JSON.stringify(unknownSame)}: an entry scoped to another branch is neither a finding nor stale, and a run without a branch reads it the same way`,
        );
      },
    },
    {
      name: "allowlist: the same branch's entry allows a difference and goes stale as before",
      check: () => {
        const differing = [{ state: "today", a: null, b: null, identical: false }];
        const identical = [{ state: "today", a: null, b: null, identical: true }];
        const entry: VisualAllowEntry = { state: "today", reason: "the step changes it", os: "any", branch: "goal/0022-p3" };
        const allowed = visualFindings(differing, [entry], "macos", "goal/0022-p3");
        const stale = visualFindings(identical, [entry], "macos", "goal/0022-p3");
        return expect(
          allowed.allowed.length === 1 && allowed.findings.length === 0 && allowed.stale.length === 0 && stale.stale.length === 1 && stale.findings.length === 0,
          `allowed ${JSON.stringify(allowed)}, stale ${JSON.stringify(stale)}`,
        );
      },
    },
    {
      name: "allowlist: an entry without a branch keeps today's meaning",
      check: () => {
        const differing = [{ state: "today", a: null, b: null, identical: false }];
        const identical = [{ state: "today", a: null, b: null, identical: true }];
        const entry: VisualAllowEntry = { state: "today", reason: "everywhere", os: "any", branch: "" };
        const named = visualFindings(differing, [entry], "windows", "goal/0022-p3");
        const stale = visualFindings(identical, [entry], "windows", "goal/0022-p3");
        const dispatch = visualFindings(identical, [entry], "windows", "");
        return expect(
          named.allowed.length === 1 && stale.stale.length === 1 && dispatch.stale.length === 1,
          `named ${JSON.stringify(named)}, stale ${JSON.stringify(stale)}, dispatch ${JSON.stringify(dispatch)}`,
        );
      },
    },
    {
      name: "allowlist: the os and branch scopes parse and an unknown os or empty branch is refused",
      check: () => {
        const scoped = readVisualAllowlist(JSON.stringify({ version: 1, entries: [{ state: "today", reason: "a Windows-only difference", os: "windows" }] }));
        const defaulted = readVisualAllowlist(JSON.stringify({ version: 1, entries: [{ state: "today", reason: "everywhere" }] }));
        const byBranch = readVisualAllowlist(JSON.stringify({ version: 1, entries: [{ state: "today", reason: "this branch", os: "macos", branch: "goal/0022-p3" }] }));
        const bad = readVisualAllowlist(JSON.stringify({ version: 1, entries: [{ state: "today", reason: "x", os: "linux" }] }));
        const emptyBranch = readVisualAllowlist(JSON.stringify({ version: 1, entries: [{ state: "today", reason: "x", branch: "" }] }));
        return expect(
          "entries" in scoped &&
            scoped.entries[0]?.os === "windows" &&
            scoped.entries[0]?.branch === "" &&
            "entries" in defaulted &&
            defaulted.entries[0]?.os === "any" &&
            defaulted.entries[0]?.branch === "" &&
            "entries" in byBranch &&
            byBranch.entries[0]?.os === "macos" &&
            byBranch.entries[0]?.branch === "goal/0022-p3" &&
            "error" in bad &&
            bad.error.includes("linux") &&
            "error" in emptyBranch &&
            emptyBranch.error.includes("non-empty head branch"),
          `scoped ${JSON.stringify(scoped)}, defaulted ${JSON.stringify(defaulted)}, byBranch ${JSON.stringify(byBranch)}, bad ${JSON.stringify(bad)}, emptyBranch ${JSON.stringify(emptyBranch)}`,
        );
      },
    },
    {
      name: "allowlist must fail: a malformed document",
      check: () => {
        const read = readVisualAllowlist(JSON.stringify({ version: 1, entries: [{ state: "nope", reason: "x" }] }));
        return expect("error" in read && read.error.includes("nope"), `read = ${JSON.stringify(read)}`);
      },
    },
  ];
}
