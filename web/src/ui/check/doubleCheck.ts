// web/src/ui/check/doubleCheck.ts: "Double-check this exact copy" (SPEC SCR-12, D-189). The saved covered copy counts as
// "Risk reduced" only when the EXACT bytes the user saves were attacked twice, BOTH guesses land beyond 5 km of every
// pin in the vault, and NEITHER graded verdict links the copy to the vault (a HIGH match, pin match or echo line: the
// verdict the rest of the app would call RED). One attack is not enough: a copy the single attack called "not linked"
// can still be placed.
//   - doubleOffer: whether the section shows, and the reason instead of the button (cloud off, too few checks left).
//   - doubleState: two graded outcomes → near | linked | clear | partial (pure; bands from code, never the model).
//   - doubleLines: the copy for a state (band words to the user's own pin, the KIND of a linked vault item; never the
//     attacker's place, address, map or the vault string).
//   - runDoubleCheck: consent to the exact bytes, attack 1, grade on device, and only after a RESULT that is neither
//     near nor linked, attack 2 and grade. Never a second send after a refusal, a block or a failure (invariant 7).
//   - doubleReduce: the photo session's double-check record, held by Check (not the card): the result per export sha256
//     (shown again when the card remounts, never re-offered for the same bytes), every attack and referee call (the
//     receipt counts them), and whether this session may run another double-check at all.
// Every AI call goes through the EgressGate (the injected deps call runSend.runAttack / runReferee): no SDK here.
// LOCAL ONLY: vault labels and pin bands flow through here; nothing is logged, persisted or sent.
import type { AttackOutcome } from '../../ai/jobs/adversaryB';
import type { RefereeOutcome } from '../../ai/jobs/referee';
import type { DryRun } from '../../ai/preflight';
import { bandRank, bandWords } from '../../core/geo';
import { kindDisplay } from '../../core/kinds';
import { t, type StringId, type StringParams } from '../../core/strings';
import { PIN_KINDS, type Confidence, type DistanceBand, type Level, type VaultItem, type Verdict, type VerdictLine } from '../../core/types';
import { scrubNumbers } from '../../core/verdict';
import type { SystemStatus } from '../systemStatus';
import { sendBlockedCopy } from './sendFlow';

/** One attack on the copy and its on-device grade (`verdict` only for a result that was graded). */
export interface Graded { outcome: AttackOutcome; verdict: Verdict | null }

export type DoubleResult =
  | { state: 'clear'; guesses: readonly ({ level: Level; confidence: Confidence } | null)[] }
  | { state: 'near'; vaultId: string; band: DistanceBand; confidence: Confidence | null }
  /** No answer within 5 km, but a graded verdict ties the copy to a vault item (only its KIND is shown). Never "Risk reduced". */
  | { state: 'linked'; vaultId: string; confidence: Confidence | null }
  | { state: 'partial'; firstClear: boolean };

/** Within 5 km of a pin: the street, neighbourhood and district bands (same rule as ExportCard.nearAPin). */
const NEAR: ReadonlySet<DistanceBand> = new Set<DistanceBand>(['street', 'neighbourhood', 'district']);

const graded = (g: Graded | null): g is Graded & { verdict: Verdict } =>
  !!g && g.outcome.kind === 'result' && g.verdict !== null && g.verdict.noPins !== true;

/** Verdict line kinds that tie an answer to a vault item (buildVerdict): a referee match, a match with a pin band, an echo. */
const LINK_KINDS: ReadonlySet<VerdictLine['kind']> = new Set<VerdictLine['kind']>(['match', 'pin_match', 'echo']);

/** The first HIGH-severity line linking a verdict to a vault item, if any (verdict line order; same rule as iOS). */
export function linking(v: Verdict): VerdictLine | null {
  return v.lines.find((l) => l.severity === 'HIGH' && LINK_KINDS.has(l.kind) && l.vaultId !== undefined) ?? null;
}

/**
 * near: any result within 5 km (the closest band over both, and the pin it is closest to); near wins over linked.
 * linked: no result within 5 km, but a graded verdict has a HIGH match / pin_match / echo line (e.g. a name read from a
 * uniform, or a named school whose wide radius puts it in the city band). clear: both attacks returned a result, neither
 * landed within 5 km of any pin and neither links the copy to the vault. partial: attack 1 gave no result, or attack 2
 * gave none while attack 1 was clear. A result with no pins to measure against is not gradable (partial).
 */
export function doubleState(a: Graded | null, b: Graded | null): DoubleResult {
  let best: Verdict['pinBands'][number] | null = null;
  for (const g of [a, b]) {
    if (!graded(g)) continue;
    for (const p of g.verdict.pinBands) if (NEAR.has(p.band) && (!best || bandRank(p.band) < bandRank(best.band))) best = p;
  }
  if (best) return { state: 'near', vaultId: best.vaultId, band: best.band, confidence: best.confidence };
  for (const g of [a, b]) {
    if (!graded(g)) continue;
    const l = linking(g.verdict);
    if (l?.vaultId !== undefined) return { state: 'linked', vaultId: l.vaultId, confidence: l.confidence ?? l.bandConfidence ?? null };
  }
  if (graded(a) && graded(b)) {
    const guess = (v: Verdict) => (v.bestGuess ? { level: v.bestGuess.level, confidence: v.bestGuess.confidence } : null);
    return { state: 'clear', guesses: [guess(a.verdict), guess(b.verdict)] };
  }
  return { state: 'partial', firstClear: graded(a) };
}

export interface CopyLine { id: StringId; params?: StringParams }

/** The lines for a finished double-check. Band words to the user's own pin and the attacker's confidence only. */
export function doubleLines(r: DoubleResult, vault: readonly VaultItem[]): CopyLine[] {
  if (r.state === 'near') {
    const item = vault.find((v) => v.id === r.vaultId);
    const pin = item ? scrubNumbers(kindDisplay(item.kind, item.label)) : kindDisplay('place_pin');
    return [
      { id: 'ui.export.double.near', params: { band: bandWords(r.band), pin } },
      ...(r.confidence ? [{ id: 'ui.export.double.nearConf' as const, params: { confidence: r.confidence } }] : []),
    ];
  }
  if (r.state === 'linked') {
    // The vault item's KIND (or the user's own label for a place pin), never the matched string or the attacker's text.
    const item = vault.find((v) => v.id === r.vaultId);
    const kind = item ? scrubNumbers(kindDisplay(item.kind, item.label)) : kindDisplay('other_text');
    return [
      { id: 'ui.export.double.linked', params: { kind } },
      ...(r.confidence ? [{ id: 'ui.export.double.nearConf' as const, params: { confidence: r.confidence } }] : []),
    ];
  }
  if (r.state === 'clear') {
    // SR-07: an attacker guess always shows its confidence (the compare view's words; never its place).
    const g = (x: DoubleResult & { state: 'clear' }, i: number): string => {
      const v = x.guesses[i];
      return v ? t('ui.compare.guessLevelConf', { level: v.level, confidence: v.confidence }) : t('ui.compare.noGuess');
    };
    return [
      { id: 'ui.export.double.clear' },
      { id: 'ui.export.double.conf', params: { a: g(r, 0), b: g(r, 1) } },
    ];
  }
  return [{ id: r.firstClear ? 'ui.export.double.partialOne' : 'ui.export.double.partial' }];
}

export type DoubleOffer =
  | { kind: 'hidden' }
  | { kind: 'blocked'; copy: StringId; params?: StringParams }
  | { kind: 'offer' };

/** At least one pin item with a pin: something to measure 5 km from. */
export const vaultHasPins = (vault: readonly VaultItem[]): boolean => vault.some((v) => PIN_KINDS.includes(v.kind) && v.pin !== undefined);

/** Two attacks per double-check. */
export const DOUBLE_ATTACKS = 2;

/**
 * Hidden for the pre-screen's no-cloud card and after the attacker declined or was blocked in this session (invariant 7).
 * Otherwise the button, or the reason instead of it: no pins to measure from, the cloud is off (sendBlockedCopy), or
 * the daily cap lacks room for both attacks.
 */
export function doubleOffer(o: { noCloud: boolean; declined: boolean; hasPins: boolean; online: boolean; status: SystemStatus; capUsed: number }): DoubleOffer {
  if (o.noCloud || o.declined) return { kind: 'hidden' };
  if (!o.hasPins) return { kind: 'blocked', copy: 'ui.export.double.noPins' };
  const off = sendBlockedCopy({ online: o.online, status: o.status, capUsed: o.capUsed });
  if (off) return { kind: 'blocked', copy: off, ...(off === 'copy.err.dailyCap' ? { params: { cap: o.status.dailyCap } } : {}) };
  const left = Math.max(0, o.status.dailyCap - o.capUsed);
  if (left < DOUBLE_ATTACKS) return { kind: 'blocked', copy: 'ui.export.double.capLow', params: { left } };
  return { kind: 'offer' };
}

// ---------- the photo session's record (held by Check) ----------
/** What the card shows for one export's bytes. */
export type DoubleView = { kind: 'idle' } | { kind: 'running'; step: 1 | 2 } | { kind: 'done'; result: DoubleResult };
export const DOUBLE_IDLE: DoubleView = Object.freeze({ kind: 'idle' }) as DoubleView;

export interface DoubleSession {
  sessionId: string;
  /** Per export frame sha256: running or the finished result. A result for other bytes is never shown for these. */
  views: Readonly<Record<string, DoubleView>>;
  /** Every double-check attack outcome that came back (the receipt counts the IN_CLOUD ones). */
  attacks: readonly AttackOutcome[];
  /** Every on-device grade of a double-check answer (the receipt counts ON_DEVICE and real rules fallbacks). */
  referees: readonly Pick<RefereeOutcome, 'route' | 'fallback'>[];
  /** The attacker refused (declined or safety-blocked) during a double-check: no more S3 in this session (invariant 7). */
  refused: boolean;
  /** A double-check answer was cut off or unreadable: never another double-check in this session (D-129: not resent). */
  noMore: boolean;
}

export const emptyDouble = (sessionId: string): DoubleSession => ({ sessionId, views: {}, attacks: [], referees: [], refused: false, noMore: false });

export type DoubleEvent =
  | { type: 'view'; sha256: string; view: DoubleView }
  | { type: 'attack'; outcome: AttackOutcome }
  | { type: 'referee'; ref: Pick<RefereeOutcome, 'route' | 'fallback'> };

/** A cut-off or unreadable answer: never resent, so no double-check after one (D-129). */
export const unreadable = (o: AttackOutcome): boolean => o.kind === 'failed' && (o.state === 'truncated' || o.state === 'unreadable');

/** Pure: the session record after one event (a fresh record when the event is for another session). */
export function doubleReduce(cur: DoubleSession, sessionId: string, e: DoubleEvent): DoubleSession {
  const s = cur.sessionId === sessionId ? cur : emptyDouble(sessionId);
  if (e.type === 'view') return { ...s, views: { ...s.views, [e.sha256]: e.view } };
  if (e.type === 'referee') return { ...s, referees: [...s.referees, e.ref] };
  const o = e.outcome;
  return { ...s, attacks: [...s.attacks, o], refused: s.refused || o.kind === 'refused', noMore: s.noMore || unreadable(o) };
}

export interface DoubleDeps<S> {
  /** Mints the consent token for these exact bytes (runSend.consentTo). */
  consent(dry: DryRun): Promise<S>;
  /** One attack through the gate with a FRESH cache (identical bytes would otherwise answer from the first). */
  attack(sent: S, runId: 'c1' | 'c2'): Promise<AttackOutcome>;
  /** On-device grade (runReferee, then verdictOf with bands/theta); null when not a result. Should not reject. */
  grade(o: AttackOutcome): Promise<Verdict | null>;
  /** False once the card unmounted or the copy changed: nothing more is sent or shown. */
  alive(): boolean;
  onStep?(n: 1 | 2): void;
  /** Every attack outcome that came back, as soon as it does (even if no longer alive: it was sent; the receipt counts it). */
  onAttack?(o: AttackOutcome): void;
}

/** Returns null when dropped (not alive). Never rejects. */
export async function runDoubleCheck<S>(dry: DryRun, d: DoubleDeps<S>): Promise<DoubleResult | null> {
  const one = async (sent: S, runId: 'c1' | 'c2'): Promise<Graded | null> => {
    let o: AttackOutcome;
    try { o = await d.attack(sent, runId); } catch { return d.alive() ? { outcome: { kind: 'failed', state: 'error', code: 'INTERNAL', copyId: 'copy.err.cloudFailed', retry: false, call: { route: 'BLOCKED', source: null, latencyMs: 0, ledgerId: null, model: '' } }, verdict: null } : null; }
    d.onAttack?.(o);
    if (!d.alive()) return null;
    let v: Verdict | null = null;
    if (o.kind === 'result') { try { v = await d.grade(o); } catch { v = null; } }
    return d.alive() ? { outcome: o, verdict: v } : null;
  };
  let sent: S;
  try { sent = await d.consent(dry); } catch { return d.alive() ? { state: 'partial', firstClear: false } : null; }
  if (!d.alive()) return null;
  d.onStep?.(1);
  const g1 = await one(sent, 'c1');
  if (!g1) return null;
  const s1 = doubleState(g1, null);
  // No second send after a refusal, a block, a failure or an ungradable answer; a first answer within 5 km, or one that
  // links the copy to the vault, decides it (a second send would only add exposure).
  if (g1.outcome.kind !== 'result' || g1.verdict === null || s1.state === 'near' || s1.state === 'linked') return s1;
  d.onStep?.(2);
  const g2 = await one(sent, 'c2');
  if (!g2) return null;
  return doubleState(g1, g2);
}

/**
 * The receipt's inputs with the session's double-checks added (D-143 counts pass-B sends; D-189's double-check attacks are
 * pass-B sends of the covered copy, and their grades are on-device calls or rules fallbacks like any referee run).
 */
export function withDoubleChecks(outcomes: readonly AttackOutcome[], onDevice: number, rulesFallbacks: number, s: DoubleSession): { outcomes: AttackOutcome[]; onDevice: number; rulesFallbacks: number } {
  return {
    outcomes: [...outcomes, ...s.attacks],
    onDevice: onDevice + s.referees.filter((r) => r.route === 'ON_DEVICE').length,
    rulesFallbacks: rulesFallbacks + s.referees.filter((r) => r.route === 'RULES_ONLY' && r.fallback !== 'skipped').length,
  };
}
