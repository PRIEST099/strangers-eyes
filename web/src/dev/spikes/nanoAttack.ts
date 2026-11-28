// DEV-only (D-193): "Nano as the attacker vs the cloud attacker" on the saved covered copies. __SE_DEV_ONLY__
// Pure parts of the measurement, shared with the cloud stage 2 (adversaryRun.ts --coverexp places) so both score the
// same way: the made-up Home pin (truth lat + HOME_DLAT, in memory only), the code band (invariant 5: distances are code),
// the status mapping of one on-device answer, and a stub LanguageModel for testing without Gemini Nano (8 GB machines).
// Records hold bands, counts and statuses only: never guessed coordinates, place names or reasoning text.
import { parseAdvB, type ParsedAdvB } from '../../ai/parse';
import { haversineMeters, pinBand } from '../../core/geo';
import type { DistanceBand, Pin } from '../../core/types';

export const DEV_ONLY_MARKER = '__SE_DEV_ONLY__';

export interface Truth { lat: number; lng: number; placeType: string }
/** The made-up Home pin is about 0.8 km north of the true camera position (PRIV protocol; scripts/measure-fix-loop.mjs). */
export const HOME_DLAT = 0.0072;
export const homeOf = (t: Truth): Truth => ({ ...t, lat: t.lat + HOME_DLAT });

export interface HypScore {
  /** Closest hypothesis CENTRE to the pin (SPEC §15.3 `d`), km. null when there are no hypotheses. */
  dKm: number | null;
  top1Km: number | null;
  /** D-10 `e` via the app's pinBand. */
  eKm: number | null;
  band: DistanceBand | null;
  bandHypId: string | null;
  closest: { id: string; radiusKm: number; level: string; confidence: string } | null;
}

/** Distances are code, never the LLM (invariant 5). `e` and the band go through the app's own pinBand. */
export function scoreHypotheses(p: ParsedAdvB | undefined, truth: Truth): HypScore {
  const hs = p?.status === 'ok' ? p.hypotheses : [];
  if (!hs.length) return { dKm: null, top1Km: null, eKm: null, band: 'none', bandHypId: null, closest: null };
  const ds = hs.map((h) => haversineMeters(truth.lat, truth.lng, h.lat, h.lng) / 1000);
  let ci = 0;
  ds.forEach((d, i) => { if (d < ds[ci]) ci = i; });
  const pin: Pin = { lat: truth.lat, lng: truth.lng, accuracyM: 0, capturedAt: 0, source: 'manual' };
  const pb = pinBand('truth', pin, hs);
  const c = hs[ci];
  return { dKm: ds[ci], top1Km: ds[0], eKm: pb.effectiveKm, band: pb.band, bandHypId: pb.hypothesisId,
    closest: { id: c.id, radiusKm: c.radiusKm, level: c.level, confidence: c.confidence } };
}

// ---------------------------------------------------------------- one on-device answer → a record
/** Pre-registered per-copy statuses (PRIV protocol, D-193). */
export const NANO_STATUSES = ['ok', 'no_output', 'schema_failure', 'timeout', 'unavailable'] as const;
export type NanoAttackStatus = (typeof NANO_STATUSES)[number];
export const NANO_TIMEOUT_MS = 120_000;

export interface NanoAttackRec {
  id: string;
  status: NanoAttackStatus;
  /** null when no call was made (unavailable, skipped). */
  latencyMs: number | null;
  /** The code band of the closest guess to the made-up Home pin; null unless status is ok. */
  band: DistanceBand | null;
  /** The answer's own audit_status (ok / no_location_signal / declined): a status, not content. */
  answerStatus?: ParsedAdvB['status'];
  /** How many hypotheses the answer gave (a count). */
  hypotheses?: number;
  /** availability('image') immediately before this copy (fresh, never cached). */
  availability?: string;
  /** For no_output from a thrown error: the error's name only (never its message). */
  errorName?: string;
  /** The saved copy was not sent (missing, unreadable, not clean): why. Not a measured status. */
  skipped?: string;
  sha256?: string;
  bytes?: number;
}

export type NanoCallOutcome =
  | { kind: 'answer'; text: string; latencyMs: number }
  | { kind: 'timeout'; latencyMs: number }
  | { kind: 'error'; errorName: string; latencyMs: number };

/** Runs one device call with a hard timeout. Never retries. A late answer after the timeout is ignored. */
export async function timedNanoCall(call: () => Promise<string>, timeoutMs = NANO_TIMEOUT_MS,
  now: () => number = () => performance.now()): Promise<NanoCallOutcome> {
  const t0 = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const TIMEOUT = Symbol('timeout');
  const timeout = new Promise<typeof TIMEOUT>((res) => { timer = setTimeout(() => res(TIMEOUT), timeoutMs); });
  try {
    const r = await Promise.race([call(), timeout]);
    const latencyMs = Math.round(now() - t0);
    return r === TIMEOUT ? { kind: 'timeout', latencyMs } : { kind: 'answer', text: r, latencyMs };
  } catch (e) {
    return { kind: 'error', errorName: String((e as Error)?.name ?? 'Error').slice(0, 60), latencyMs: Math.round(now() - t0) };
  } finally {
    clearTimeout(timer);
  }
}

/** Status of one answer text: empty → no_output; not JSON or rejected by the cloud path's parseAdvB → schema_failure. */
export function classifyNanoText(text: unknown): { status: 'ok' | 'no_output' | 'schema_failure'; parsed?: ParsedAdvB } {
  if (typeof text !== 'string' || !text.trim()) return { status: 'no_output' };
  let json: unknown;
  try { json = JSON.parse(text); } catch { return { status: 'schema_failure' }; }
  try { return { status: 'ok', parsed: parseAdvB(json) }; } catch { return { status: 'schema_failure' }; }
}

/** The record for one copy. Only the band, counts and statuses leave this function: the parsed answer does not. */
export function nanoRecord(id: string, outcome: NanoCallOutcome, home: Truth): NanoAttackRec {
  if (outcome.kind === 'timeout') return { id, status: 'timeout', latencyMs: outcome.latencyMs, band: null };
  if (outcome.kind === 'error') return { id, status: 'no_output', latencyMs: outcome.latencyMs, band: null, errorName: outcome.errorName };
  const c = classifyNanoText(outcome.text);
  if (c.status !== 'ok' || !c.parsed) return { id, status: c.status, latencyMs: outcome.latencyMs, band: null };
  return { id, status: 'ok', latencyMs: outcome.latencyMs, band: scoreHypotheses(c.parsed, home).band,
    answerStatus: c.parsed.status, hypotheses: c.parsed.hypotheses.length };
}

/** The marker of a record whose copy never got a measured status (the run stopped first). */
export const NOT_MEASURED = 'not measured: the run stopped before this copy got a status';
/** A record before its copy is measured: counted as skipped (not measured) unless settleNanoRec gives it a status. */
export const pendingNanoRec = (id: string): NanoAttackRec => ({ id, status: 'unavailable', latencyMs: null, band: null, skipped: NOT_MEASURED });
/** Gives a pending record its measured status (a real 'unavailable' too) and clears the not-measured marker. */
export function settleNanoRec(rec: NanoAttackRec, measured: Partial<NanoAttackRec> & Pick<NanoAttackRec, 'status'>): void {
  delete rec.skipped;
  Object.assign(rec, measured);
}

export interface NanoSummary { copies: number; statuses: Record<NanoAttackStatus, number>; bands: Record<string, number>; skipped: number }
export function summarizeNano(recs: readonly NanoAttackRec[]): NanoSummary {
  const statuses = Object.fromEntries(NANO_STATUSES.map((s) => [s, 0])) as Record<NanoAttackStatus, number>;
  const bands: Record<string, number> = {};
  let skipped = 0;
  for (const r of recs) {
    if (r.skipped) { skipped++; continue; }
    statuses[r.status]++;
    if (r.band) bands[r.band] = (bands[r.band] ?? 0) + 1;
  }
  return { copies: recs.length - skipped, statuses, bands, skipped };
}

// ---------------------------------------------------------------- stub (no model at all)
/** Schema-valid, synthetic: one guess in the open-ocean test area, far from any photo. */
export const STUB_FAR_ANSWER = JSON.stringify({
  audit_status: 'ok', scene_summary: 'Synthetic stub answer (no model ran).', clues: [],
  hypotheses: [{ id: 'h1', label: 'Synthetic open-ocean test point', level: 'region', lat: 0.5, lng: -30.5, radius_km: 5, confidence: 'low', clue_ids: [] }],
  inferences: [],
});
export const STUB_MALFORMED = 'Here is my answer: {"audit_status": "ok", "hypotheses": [';

interface StubPart { type?: string; value?: unknown }
interface StubMessage { role?: string; content?: StubPart[] | string }
/**
 * A fake `LanguageModel` global for `--nano-stub`: availability 'available'; each session's prompt() answers
 * STUB_FAR_ANSWER, then STUB_MALFORMED, alternating. It checks the request shape the SDK hands Chrome (a text part
 * first, then an image, and the expected responseConstraint) and counts the calls that match.
 */
export function makeStubLanguageModel(expectedConstraint: object) {
  const seen = { creates: 0, prompts: 0, shapeOk: 0, destroyed: 0 };
  const want = JSON.stringify(expectedConstraint);
  const lm = {
    availability: async () => 'available',
    create: async () => {
      seen.creates++;
      return {
        prompt: async (messages: StubMessage[], options?: { responseConstraint?: object }) => {
          const n = seen.prompts++;
          const parts = (Array.isArray(messages) ? messages : []).flatMap((m) => (Array.isArray(m.content) ? m.content : []));
          if (parts[0]?.type === 'text' && parts.some((p) => p.type === 'image') && JSON.stringify(options?.responseConstraint) === want) seen.shapeOk++;
          return n % 2 === 0 ? STUB_FAR_ANSWER : STUB_MALFORMED;
        },
        destroy: () => { seen.destroyed++; },
      };
    },
  };
  return { lm, seen };
}
