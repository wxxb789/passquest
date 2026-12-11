import { CONTENT_HEIGHT, CONTENT_WIDTH, SHOT_STATES } from "./bench-scripts.ts";
import { field, numberField, stringField } from "./json.ts";

export const VISUAL_ALLOWLIST = ".harness/waivers/frontend-visual-allow.json";

export interface GuardReading {
  visibility: string;
  ticks: number;
  elapsedMs: number;
}

export interface ViewportReading {
  width: number;
  height: number;
  dpr: number;
}

export interface PixelSize {
  width: number;
  height: number;
}

export interface LoafReading {
  supported: boolean;
  entries: number;
  totalMs: number;
  maxMs: number;
}

export interface LoafTotals {
  entries: number;
  totalMs: number;
  maxMs: number;
}

export interface ShotGeometry {
  cssWidth: number;
  cssHeight: number;
  dpr: number;
  pxWidth: number;
  pxHeight: number;
}

/** MyGo's room in CSS pixels, and whether the page set its own :root[data-titlebar] marker. */
export interface TitlebarReading {
  room: { height: number; left: number; right: number; bottom: number };
  marker: boolean;
}

export interface BuiltFile {
  file: string;
  bytes: number;
  sha256: string;
}

export interface ShotRecord extends BuiltFile {
  geometry: ShotGeometry;
}

export interface ShotRow {
  state: string;
  a: ShotRecord | null;
  b: ShotRecord | null;
  identical: boolean;
}

export interface ShotLaunchReading {
  engine: string;
  readyAt: number;
  viewport: ViewportReading | null;
  guards: GuardReading | null;
  guardsFailed: boolean;
  shots: "captured" | "unbound" | "failed" | string;
  file: string | null;
  error: string | null;
  loaf: LoafReading | null;
  titlebar: TitlebarReading | null;
}

export interface ShotTally {
  captured: number;
  unbound: number;
  failed: number;
}

export type AllowOS = "windows" | "macos" | "any";
export type RunOS = "windows" | "macos" | "other";

export interface VisualAllowEntry {
  state: string;
  reason: string;
  os: AllowOS;
  branch: string;
}

export function readGuards(value: unknown): GuardReading | null {
  const guards = field(value, "guards");
  const visibility = stringField(guards, "visibility");
  const ticks = numberField(guards, "ticks");
  const elapsedMs = numberField(guards, "elapsedMs");
  if (visibility === undefined || ticks === undefined || elapsedMs === undefined) return null;
  if (!Number.isFinite(ticks) || !Number.isFinite(elapsedMs)) return null;
  return { visibility, ticks, elapsedMs };
}

export function readViewport(value: unknown): ViewportReading | null {
  const viewport = field(value, "viewport");
  const width = numberField(viewport, "width");
  const height = numberField(viewport, "height");
  const dpr = numberField(viewport, "dpr");
  if (width === undefined || height === undefined || dpr === undefined) return null;
  if (![width, height, dpr].every((entry) => Number.isFinite(entry) && entry > 0)) return null;
  return { width, height, dpr };
}

/** A page area that is not the audited one is another layout, so its sample and shot are worthless (Q-0012-05). */
export function viewportProblems(label: string, viewport: ViewportReading | null): string[] {
  if (!viewport) return [`${label}: the page returned no viewport reading (want {viewport:{width,height,dpr}})`];
  if (viewport.width !== CONTENT_WIDTH || viewport.height !== CONTENT_HEIGHT) {
    return [`${label}: the page area is ${viewport.width}x${viewport.height}, not the audited ${CONTENT_WIDTH}x${CONTENT_HEIGHT} (Q-0012-05)`];
  }
  return [];
}

/** The pixel size in a PNG's IHDR (PNG spec: 8-byte signature, 4-byte length, "IHDR", width, height). */
export function pngSize(bytes: Uint8Array): PixelSize | null {
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || !magic.every((byte, index) => bytes[index] === byte)) return null;
  if (String.fromCharCode(...bytes.slice(12, 16)) !== "IHDR") return null;
  const header = new DataView(bytes.buffer, bytes.byteOffset + 16, 8);
  return { width: header.getUint32(0), height: header.getUint32(4) };
}

export function readLoaf(value: unknown): LoafReading | null {
  if (value === undefined || value === null) return null;
  const supported = field(value, "supported") === true;
  const entries = numberField(value, "entries") ?? 0;
  const totalMs = numberField(value, "totalMs") ?? 0;
  const maxMs = numberField(value, "maxMs") ?? 0;
  if (![entries, totalMs, maxMs].every((entry) => Number.isFinite(entry))) return null;
  return { supported, entries, totalMs, maxMs };
}

/** Null where the engine has no long-animation-frame entry type; the record's metric notes carry the reason. */
export function loafTotals(loaf: LoafReading | null): LoafTotals | null {
  if (!loaf?.supported) return null;
  return { entries: loaf.entries, totalMs: loaf.totalMs, maxMs: loaf.maxMs };
}

export function readTitlebar(value: unknown): { reading: TitlebarReading | null; problems: string[] } {
  const entry = field(value, "titlebar");
  if (entry === undefined) {
    return { reading: null, problems: ["the page returned no titlebar reading (want {titlebar:{room:{height,left,right,bottom},marker}}): every shot launch's row carries the room a shown window reads"] };
  }
  const room = field(entry, "room");
  const height = numberField(room, "height");
  const left = numberField(room, "left");
  const right = numberField(room, "right");
  const bottom = numberField(room, "bottom");
  const marker = field(entry, "marker");
  const problems: string[] = [];
  const sizes = { height, left, right, bottom };
  for (const [name, size] of Object.entries(sizes)) {
    if (size === undefined || !Number.isFinite(size) || size < 0) problems.push(`the titlebar room's ${name} is ${JSON.stringify(size)}: want a number of CSS pixels, 0 when the platform reports none`);
  }
  if (typeof marker !== "boolean") problems.push(`the titlebar reading's marker is ${JSON.stringify(marker)}: want a boolean`);
  if (problems.length > 0) return { reading: null, problems };
  return { reading: { room: sizes as TitlebarReading["room"], marker: marker as boolean }, problems: [] };
}

export function sameGeometry(left: ShotRecord, right: ShotRecord): boolean {
  return (
    left.geometry.cssWidth === right.geometry.cssWidth &&
    left.geometry.cssHeight === right.geometry.cssHeight &&
    left.geometry.dpr === right.geometry.dpr &&
    left.geometry.pxWidth === right.geometry.pxWidth &&
    left.geometry.pxHeight === right.geometry.pxHeight
  );
}

const geometryText = (geometry: ShotGeometry): string => `${geometry.cssWidth}x${geometry.cssHeight} css at dpr ${geometry.dpr} (${geometry.pxWidth}x${geometry.pxHeight} px)`;

export function compareShots(a: Record<string, ShotRecord>, b: Record<string, ShotRecord>): { rows: ShotRow[]; problems: string[] } {
  const problems: string[] = [];
  for (const state of Object.keys(a)) if (!(SHOT_STATES as readonly string[]).includes(state)) problems.push(`state ${state} was captured but is not declared`);
  for (const state of Object.keys(b)) if (!(SHOT_STATES as readonly string[]).includes(state)) problems.push(`state ${state} was captured but is not declared`);
  const rows: ShotRow[] = SHOT_STATES.map((state) => {
    const left = a[state] ?? null;
    const right = b[state] ?? null;
    if (left && !right) problems.push(`state ${state} was captured from A only`);
    if (right && !left) problems.push(`state ${state} was captured from B only`);
    if (left && right && !sameGeometry(left, right)) {
      problems.push(`state ${state}: A and B were captured at different geometry (A ${geometryText(left.geometry)}, B ${geometryText(right.geometry)})`);
    }
    return { state, a: left, b: right, identical: !!left && !!right && left.sha256 === right.sha256 && left.bytes === right.bytes };
  });
  return { rows, problems };
}

export function shotStateOf(tally: ShotTally, states: number): "captured" | "unbound" | "failed" {
  if (tally.captured === states) return "captured";
  if (tally.captured === 0 && tally.unbound === states) return "unbound";
  return "failed";
}

export function allowScope(platform: string): RunOS {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  return "other";
}

export function readVisualAllowlist(text: string): { entries: VisualAllowEntry[] } | { error: string } {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    return { error: `${VISUAL_ALLOWLIST} is not JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (numberField(document, "version") !== 1) return { error: `${VISUAL_ALLOWLIST}: version must be 1` };
  const entries: VisualAllowEntry[] = [];
  const listed = field(document, "entries");
  if (!Array.isArray(listed)) return { error: `${VISUAL_ALLOWLIST}: entries must be a list` };
  for (const [index, entry] of listed.entries()) {
    const state = stringField(entry, "state")?.trim() ?? "";
    const reason = stringField(entry, "reason")?.trim() ?? "";
    if (!state || !reason) return { error: `${VISUAL_ALLOWLIST}: entry ${index} needs a state and a reason` };
    if (!(SHOT_STATES as readonly string[]).includes(state)) {
      return { error: `${VISUAL_ALLOWLIST}: entry ${index} names ${state}, which is not a captured state` };
    }
    const os = stringField(entry, "os") ?? "any";
    if (os !== "windows" && os !== "macos" && os !== "any") {
      return { error: `${VISUAL_ALLOWLIST}: entry ${index} names os ${JSON.stringify(os)}, want "windows", "macos" or "any"` };
    }
    const rawBranch = field(entry, "branch");
    const branch = stringField(entry, "branch")?.trim() ?? "";
    if (rawBranch !== undefined && branch === "") {
      return { error: `${VISUAL_ALLOWLIST}: entry ${index} names branch ${JSON.stringify(rawBranch)}, want a non-empty head branch or no branch field` };
    }
    entries.push({ state, reason, os, branch });
  }
  return { entries };
}

export function visualFindings(
  rows: readonly ShotRow[],
  entries: readonly VisualAllowEntry[],
  scope: RunOS,
  branch: string,
): { findings: string[]; allowed: string[]; stale: string[] } {
  // Entries scoped to another OS or branch neither allow differences nor read as stale here (Q-0022-06).
  const applies = (entry: VisualAllowEntry) => (entry.os === "any" || entry.os === scope) && (entry.branch === "" || entry.branch === branch);
  const listed = new Map(entries.filter(applies).map((entry) => [entry.state, entry.reason]));
  const findings: string[] = [];
  const allowed: string[] = [];
  const stale: string[] = [];
  for (const row of rows) {
    const reason = listed.get(row.state);
    if (row.identical && reason !== undefined) stale.push(`the allowlist entry for ${row.state} names no difference (${reason})`);
    else if (!row.identical && reason === undefined) findings.push(`state ${row.state} differs from the base and no allowlist entry names it`);
    else if (!row.identical) allowed.push(`state ${row.state} differs from the base and is allowed: ${reason}`);
  }
  return { findings, allowed, stale };
}
