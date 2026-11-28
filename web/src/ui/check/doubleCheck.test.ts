// D-189 (SPEC SCR-12): "Double-check this exact copy": the state rule, the copy, when it is offered, and the run order
// (never a second send after a refusal, a block or a failure; nothing shown after the card is gone).
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AttackOutcome } from '../../ai/jobs/adversaryB';
import type { DryRun } from '../../ai/preflight';
import { STRINGS, t } from '../../core/strings';
import type { DistanceBand, VaultItem, Verdict, VerdictLine } from '../../core/types';
import { receiptParams } from './fixFlow';
import { INITIAL_STATUS } from '../systemStatus';
import { DoubleCheckPanel } from './ExportCard';
import {
  DOUBLE_ATTACKS, doubleLines, doubleOffer, doubleReduce, doubleState, emptyDouble, linking, runDoubleCheck, unreadable, vaultHasPins,
  withDoubleChecks, type DoubleDeps, type DoubleResult, type Graded,
} from './doubleCheck';

const S = STRINGS as Record<string, string>;
const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
const call = { route: 'IN_CLOUD' as const, source: 'in_cloud' as const, latencyMs: 900, ledgerId: 'l', model: 'm' };
const result = (): AttackOutcome => ({ kind: 'result', result: {} as Extract<AttackOutcome, { kind: 'result' }>['result'], call });
const refused: AttackOutcome = { kind: 'refused', why: 'declined', call };
const blocked: AttackOutcome = { kind: 'refused', why: 'blocked', call };
const failed: AttackOutcome = { kind: 'failed', state: 'error', code: 'CLOUD_SERVER', copyId: 'copy.err.cloudFailed', retry: true, call };
const notSent: AttackOutcome = { kind: 'notSent', reason: 'OFFLINE', copyId: 'copy.cap.offline', retry: true, call: { ...call, route: 'BLOCKED' } };
const verdict = (bands: Record<string, DistanceBand>, guess: Verdict['bestGuess'] = { level: 'city', label: 'NEVER SHOWN', confidence: 'medium' }): Verdict => ({
  phase: 'initial', level: 'LOW', lines: [], notLinkedVaultIds: [], bestGuess: guess, matches: [], noVault: false, noPins: false,
  pinBands: Object.entries(bands).map(([vaultId, band]) => ({ vaultId, band, hypothesisId: band === 'none' ? null : 'h1', confidence: band === 'none' ? null : 'high', effectiveKm: null })),
});
const line = (kind: VerdictLine['kind'], severity: VerdictLine['severity'], vaultId?: string, confidence?: VerdictLine['confidence']): VerdictLine => ({
  id: `${kind}-${vaultId ?? 'x'}`, kind, severity, copyId: 'copy.verdict.likely', params: { KIND: 'NEVER SHOWN TEXT' }, clueIds: [], route: 'RULES_ONLY',
  ...(vaultId ? { vaultId } : {}), ...(confidence ? { confidence } : {}),
});
const withLines = (v: Verdict, lines: VerdictLine[]): Verdict => ({ ...v, level: 'RED', lines });
const g = (o: AttackOutcome, v: Verdict | null = null): Graded => ({ outcome: o, verdict: o.kind === 'result' ? v : null });
const far = () => g(result(), verdict({ home: 'city', work: 'country' }));
const VAULT: VaultItem[] = [
  { id: 'home', kind: 'home_pin', label: 'Home', aliases: [], pin: { lat: 1, lng: 2, radiusM: 100 }, createdAt: 0 } as unknown as VaultItem,
  { id: 'work', kind: 'work_pin', label: 'Work', aliases: [], pin: { lat: 1, lng: 2, radiusM: 100 }, createdAt: 0 } as unknown as VaultItem,
  { id: 'kid', kind: 'child_name', label: 'Zed Q', aliases: [], createdAt: 0 } as unknown as VaultItem,
];
const dry = { image: { sha256: 'ab' } } as unknown as DryRun;

describe('doubleState (D-189)', () => {
  it('clear only when both are results and neither is within 5 km of any pin', () => {
    expect(doubleState(far(), far())).toEqual({ state: 'clear', guesses: [{ level: 'city', confidence: 'medium' }, { level: 'city', confidence: 'medium' }] });
    expect(doubleState(far(), g(result(), verdict({ home: 'none' }, null)))).toMatchObject({ state: 'clear', guesses: [{ level: 'city' }, null] });
  });
  it('near when any result lands street/neighbourhood/district, naming the closest band and its pin', () => {
    expect(doubleState(g(result(), verdict({ home: 'district', work: 'city' })), far())).toEqual({ state: 'near', vaultId: 'home', band: 'district', confidence: 'high' });
    expect(doubleState(far(), g(result(), verdict({ home: 'district', work: 'street' })))).toMatchObject({ state: 'near', vaultId: 'work', band: 'street' });
    expect(doubleState(g(result(), verdict({ home: 'neighbourhood' })), g(result(), verdict({ work: 'district' })))).toMatchObject({ vaultId: 'home', band: 'neighbourhood' });
    expect(doubleState(g(result(), verdict({ home: 'district' })), null)).toMatchObject({ state: 'near' });
    expect(doubleState(g(result(), verdict({ home: 'district' })), g(refused))).toMatchObject({ state: 'near' });
    expect(doubleState(g(result(), verdict({ home: 'city' })), null).state).not.toBe('near'); // city = beyond 5 km
  });
  it('linked (never clear) when a graded verdict has a HIGH match / pin_match / echo line and no answer is within 5 km', () => {
    for (const kind of ['match', 'pin_match', 'echo'] as const) {
      const linked = g(result(), withLines(verdict({ home: 'city' }), [line(kind, 'HIGH', 'kid', 'medium')]));
      expect(doubleState(far(), linked)).toEqual({ state: 'linked', vaultId: 'kid', confidence: 'medium' });
      expect(doubleState(linked, far())).toMatchObject({ state: 'linked' });
      expect(doubleState(linked, null)).toMatchObject({ state: 'linked' }); // decides it after attack 1
    }
    // a named school with a wide radius: pin_match in the city band is still linked
    const school = { ...line('pin_match', 'HIGH', 'work'), band: 'city' as const, bandConfidence: 'low' as const };
    expect(doubleState(g(result(), withLines(verdict({ work: 'city' }), [school])), far())).toEqual({ state: 'linked', vaultId: 'work', confidence: 'low' });
  });
  it('near wins over linked; MEDIUM/INFO lines and lines with no vault item do not link', () => {
    const linkedNear = g(result(), withLines(verdict({ home: 'district' }), [line('match', 'HIGH', 'kid')]));
    expect(doubleState(linkedNear, far())).toMatchObject({ state: 'near', vaultId: 'home' });
    expect(doubleState(g(result(), withLines(verdict({ home: 'city' }), [line('match', 'HIGH', 'kid')])), g(result(), verdict({ work: 'street' })))).toMatchObject({ state: 'near', vaultId: 'work' });
    const soft = withLines(verdict({ home: 'city' }), [line('match', 'MEDIUM', 'kid'), line('pin', 'HIGH', 'home'), line('echo', 'HIGH'), line('caught', 'CAUGHT', 'kid')]);
    expect(linking(soft)).toBeNull();
    expect(doubleState(g(result(), soft), far())).toMatchObject({ state: 'clear' });
  });
  it('partial when attack 1 has no result, or attack 2 has none after a clear attack 1', () => {
    for (const o of [refused, blocked, failed, notSent]) expect(doubleState(g(o), null)).toEqual({ state: 'partial', firstClear: false });
    expect(doubleState(far(), null)).toEqual({ state: 'partial', firstClear: true });
    for (const o of [refused, blocked, failed, notSent]) expect(doubleState(far(), g(o))).toEqual({ state: 'partial', firstClear: true });
    expect(doubleState(g(result(), null), g(result(), null))).toMatchObject({ state: 'partial' }); // ungraded results
    expect(doubleState(g(result(), { ...verdict({}), noPins: true }), far())).toMatchObject({ state: 'partial', firstClear: false });
  });
});

describe('doubleLines', () => {
  it('near: band words to the user\'s own pin and the attacker\'s confidence; never the attacker\'s place', () => {
    const lines = doubleLines({ state: 'near', vaultId: 'home', band: 'neighbourhood', confidence: 'high' }, VAULT);
    const text = lines.map((l) => t(l.id, l.params)).join(' ');
    expect(text).toContain(S['ui.band.neighbourhood']);
    expect(text).toContain('HOME');
    expect(text).toContain('high');
    expect(text).toMatch(/^Still placeable/);
  });
  it('linked: the vault item\'s KIND (or the user\'s own pin label), never the matched string or "Risk reduced"', () => {
    const kid = doubleLines({ state: 'linked', vaultId: 'kid', confidence: 'high' }, VAULT).map((l) => t(l.id, l.params)).join(' ');
    expect(kid).toMatch(/^Still linked/);
    expect(kid).not.toContain('Zed');
    expect(kid).not.toContain('NEVER SHOWN');
    expect(kid).not.toContain('Risk reduced');
    expect(kid).toContain('high');
    const home = doubleLines({ state: 'linked', vaultId: 'home', confidence: null }, VAULT);
    expect(home).toHaveLength(1);
    expect(t(home[0]!.id, home[0]!.params)).toContain('HOME');
    expect(t(doubleLines({ state: 'linked', vaultId: 'gone', confidence: null }, VAULT)[0]!.id, { kind: 'x' })).toMatch(/^Still linked/);
  });
  it('clear: "Risk reduced, not gone" with both guesses\' confidence, and no place label', () => {
    const r = doubleState(far(), far());
    const text = doubleLines(r, VAULT).map((l) => t(l.id, l.params)).join(' ');
    expect(text).toContain('Risk reduced, not gone');
    expect(text).toContain('attacker confidence medium');
    expect(text).not.toContain('NEVER SHOWN');
    expect(text).not.toMatch(/\bsafe\b/i);
  });
  it('partial: on-device findings only (one string when attack 1 was clear, another when nothing came back)', () => {
    expect(doubleLines({ state: 'partial', firstClear: false }, VAULT).map((l) => l.id)).toEqual(['ui.export.double.partial']);
    expect(doubleLines({ state: 'partial', firstClear: true }, VAULT).map((l) => l.id)).toEqual(['ui.export.double.partialOne']);
    for (const k of Object.keys(S).filter((k) => k.startsWith('ui.export.double.'))) expect(S[k]).not.toMatch(/\bsafe\b/i);
  });
});

describe('doubleOffer', () => {
  const base = { noCloud: false, declined: false, hasPins: true, online: true, status: INITIAL_STATUS, capUsed: 0 };
  it('hidden for the no-cloud card and after a decline (invariant 7)', () => {
    expect(doubleOffer({ ...base, noCloud: true })).toEqual({ kind: 'hidden' });
    expect(doubleOffer({ ...base, declined: true })).toEqual({ kind: 'hidden' });
  });
  it('the reason instead of the button: no pins, offline, kill switch, cap reached, too few checks left', () => {
    expect(doubleOffer({ ...base, hasPins: false })).toMatchObject({ kind: 'blocked', copy: 'ui.export.double.noPins' });
    expect(doubleOffer({ ...base, online: false })).toMatchObject({ kind: 'blocked', copy: 'copy.cap.offline' });
    expect(doubleOffer({ ...base, status: { ...INITIAL_STATUS, killSwitch: true } })).toMatchObject({ kind: 'blocked', copy: 'copy.err.killSwitch' });
    const cap = INITIAL_STATUS.dailyCap;
    expect(doubleOffer({ ...base, capUsed: cap })).toEqual({ kind: 'blocked', copy: 'copy.err.dailyCap', params: { cap } });
    expect(doubleOffer({ ...base, capUsed: cap - 1 })).toEqual({ kind: 'blocked', copy: 'ui.export.double.capLow', params: { left: 1 } });
    expect(doubleOffer({ ...base, capUsed: cap - DOUBLE_ATTACKS })).toEqual({ kind: 'offer' });
  });
  it('vaultHasPins needs a pin item that has a pin', () => {
    expect(vaultHasPins(VAULT)).toBe(true);
    expect(vaultHasPins([{ id: 'c', kind: 'child_name', label: 'L', aliases: [], createdAt: 0 } as unknown as VaultItem])).toBe(false);
    expect(vaultHasPins([])).toBe(false);
  });
});

describe('runDoubleCheck', () => {
  const deps = (outs: AttackOutcome[], verdicts: (Verdict | null)[], alive: () => boolean = () => true) => {
    const attack = vi.fn(async (_s: string, _r: 'c1' | 'c2') => outs.shift() ?? failed);
    const grade = vi.fn(async (o: AttackOutcome) => (o.kind === 'result' ? verdicts.shift() ?? null : null));
    const consent = vi.fn(async () => 'token');
    const onAttack = vi.fn();
    const steps: number[] = [];
    const d: DoubleDeps<string> = { consent, attack, grade, alive, onAttack, onStep: (n) => steps.push(n) };
    return { d, attack, grade, consent, onAttack, steps };
  };
  it('consents once to the exact dry run, then two attacks (c1, c2) on the same consent, each graded', async () => {
    const x = deps([result(), result()], [verdict({ home: 'city' }), verdict({ home: 'country' })]);
    expect(await runDoubleCheck(dry, x.d)).toMatchObject({ state: 'clear' });
    expect(x.consent).toHaveBeenCalledTimes(1);
    expect(x.consent).toHaveBeenCalledWith(dry);
    expect(x.attack.mock.calls).toEqual([['token', 'c1'], ['token', 'c2']]);
    expect(x.grade).toHaveBeenCalledTimes(2);
    expect(x.steps).toEqual([1, 2]);
  });
  it('never a second attack after a refusal, a block, a failure or a gate refusal before sending', async () => {
    for (const o of [refused, blocked, failed, notSent]) {
      const x = deps([o, result()], []);
      expect(await runDoubleCheck(dry, x.d)).toEqual({ state: 'partial', firstClear: false });
      expect(x.attack).toHaveBeenCalledTimes(1);
      expect(x.grade).not.toHaveBeenCalled();
      expect(x.onAttack.mock.calls).toEqual([[o]]);
    }
  });
  it('a first answer already within 5 km decides it: no second send', async () => {
    const x = deps([result(), result()], [verdict({ home: 'street' })]);
    expect(await runDoubleCheck(dry, x.d)).toMatchObject({ state: 'near', band: 'street' });
    expect(x.attack).toHaveBeenCalledTimes(1);
  });
  it('a first answer that links the copy to the vault decides it: no second send', async () => {
    const x = deps([result(), result()], [withLines(verdict({ home: 'city' }), [line('echo', 'HIGH', 'kid')])]);
    expect(await runDoubleCheck(dry, x.d)).toMatchObject({ state: 'linked', vaultId: 'kid' });
    expect(x.attack).toHaveBeenCalledTimes(1);
  });
  it('an ungradable first result (the grade failed) sends nothing more', async () => {
    const x = deps([result(), result()], [null]);
    expect(await runDoubleCheck(dry, x.d)).toMatchObject({ state: 'partial' });
    expect(x.attack).toHaveBeenCalledTimes(1);
  });
  it('attack 2 refused after a clear attack 1: partial, and both outcomes are reported (the session records the refusal)', async () => {
    const x = deps([result(), refused], [verdict({ home: 'city' })]);
    expect(await runDoubleCheck(dry, x.d)).toEqual({ state: 'partial', firstClear: true });
    expect(x.onAttack).toHaveBeenCalledTimes(2);
    expect(x.onAttack.mock.calls[1]).toEqual([refused]);
  });
  it('a rejected attack or consent is partial, never a throw', async () => {
    const x = deps([], []);
    x.d.attack = vi.fn(async () => { throw new Error('ABORTED'); });
    expect(await runDoubleCheck(dry, x.d)).toEqual({ state: 'partial', firstClear: false });
    expect(x.onAttack).not.toHaveBeenCalled(); // nothing came back: nothing for the receipt
    const y = deps([result()], []);
    y.d.consent = vi.fn(async () => { throw new Error('no'); });
    expect(await runDoubleCheck(dry, y.d)).toEqual({ state: 'partial', firstClear: false });
    expect(y.attack).not.toHaveBeenCalled();
  });
  it('dropped when the photo session is over: null, and no further send (the sent attack is still reported)', async () => {
    let alive = true;
    const x = deps([result(), result()], [verdict({ home: 'city' })], () => alive);
    x.d.attack = vi.fn(async () => { alive = false; return result(); });
    expect(await runDoubleCheck(dry, x.d)).toBeNull();
    expect(x.d.attack).toHaveBeenCalledTimes(1);
    expect(x.onAttack).toHaveBeenCalledTimes(1);
    const y = deps([result()], [], () => false);
    expect(await runDoubleCheck(dry, y.d)).toBeNull();
    expect(y.attack).not.toHaveBeenCalled(); // gone before the first send
  });
});

describe('the session record (doubleReduce, held by Check)', () => {
  const cut: AttackOutcome = { kind: 'failed', state: 'truncated', code: 'CLOUD_TRUNCATED', copyId: 'copy.err.cloudFailed', retry: false, call };
  const bad: AttackOutcome = { kind: 'failed', state: 'unreadable', code: 'PARSE_FAILED', copyId: 'copy.err.cloudFailed', retry: false, call };
  it('keeps the result per export sha256: shown again for the same bytes, never for other bytes', () => {
    let s = emptyDouble('s1');
    s = doubleReduce(s, 's1', { type: 'view', sha256: 'aa', view: { kind: 'running', step: 1 } });
    s = doubleReduce(s, 's1', { type: 'view', sha256: 'aa', view: { kind: 'done', result: { state: 'near', vaultId: 'home', band: 'street', confidence: 'high' } } });
    expect(s.views['aa']).toMatchObject({ kind: 'done', result: { state: 'near' } });
    expect(s.views['bb']).toBeUndefined();
    // the card's offer is gone for these bytes: a remount reads the stored view (not idle), so no re-roll
    const view = s.views['aa'] ?? { kind: 'idle' };
    expect(view.kind).not.toBe('idle');
  });
  it('a new photo session starts empty (an older session\'s record never carries over)', () => {
    const s = doubleReduce(emptyDouble('s1'), 's1', { type: 'attack', outcome: refused });
    expect(s.refused).toBe(true);
    const t2 = doubleReduce(s, 's2', { type: 'view', sha256: 'aa', view: { kind: 'running', step: 1 } });
    expect(t2).toMatchObject({ sessionId: 's2', refused: false, attacks: [] });
  });
  it('a refusal ends S3 for the session; a cut-off or unreadable answer ends double-checks; a result or failure does neither', () => {
    expect(doubleReduce(emptyDouble('s'), 's', { type: 'attack', outcome: blocked })).toMatchObject({ refused: true, noMore: false });
    for (const o of [cut, bad]) expect(doubleReduce(emptyDouble('s'), 's', { type: 'attack', outcome: o })).toMatchObject({ refused: false, noMore: true });
    for (const o of [result(), failed, notSent]) expect(doubleReduce(emptyDouble('s'), 's', { type: 'attack', outcome: o })).toMatchObject({ refused: false, noMore: false });
    expect([cut, bad, failed, refused, result()].map(unreadable)).toEqual([true, true, false, false, false]);
  });
  it('the receipt counts the double-check attacks and their on-device grades', () => {
    let s = emptyDouble('s');
    s = doubleReduce(s, 's', { type: 'attack', outcome: result() });
    s = doubleReduce(s, 's', { type: 'referee', ref: { route: 'ON_DEVICE', fallback: null } });
    s = doubleReduce(s, 's', { type: 'attack', outcome: result() });
    s = doubleReduce(s, 's', { type: 'referee', ref: { route: 'RULES_ONLY', fallback: 'no_device' } });
    s = doubleReduce(s, 's', { type: 'referee', ref: { route: 'RULES_ONLY', fallback: 'skipped' } });
    const main = [result(), result()]; // the first attack and one re-attack
    const w = withDoubleChecks(main, 2, 0, s);
    expect(receiptParams(w.outcomes, w.onDevice, w.rulesFallbacks)).toEqual({ images: 4, requests: 4, k: 3, r: 1 });
    expect(receiptParams(withDoubleChecks(main, 2, 0, emptyDouble('s')).outcomes)).toMatchObject({ images: 2 });
  });
});

describe('DoubleCheckPanel', () => {
  const render = (offer: Parameters<typeof DoubleCheckPanel>[0]['offer'], view: Parameters<typeof DoubleCheckPanel>[0]['view']) =>
    renderToStaticMarkup(createElement(DoubleCheckPanel, { offer, view, vault: VAULT, onRun: () => undefined }));
  it('nothing when hidden (no-cloud card, after a decline)', () => {
    expect(render({ kind: 'hidden' }, { kind: 'idle' })).toBe('');
  });
  it('the offer: one line and the consent button for these exact bytes', () => {
    const html = render({ kind: 'offer' }, { kind: 'idle' });
    expect(html).toContain('data-action="export-double"');
    expect(html).toContain('data-state="idle"');
    expect(html).toContain(esc(S['ui.export.double.body']!));
    expect(html).toContain(esc(S['ui.export.double.send']!));
  });
  it('a blocked reason replaces the button', () => {
    const html = render({ kind: 'blocked', copy: 'ui.export.double.capLow', params: { left: 1 } }, { kind: 'idle' });
    expect(html).not.toContain('data-action="export-double"');
    expect(html).toContain('data-state="blocked"');
    expect(html).toContain(esc(t('ui.export.double.capLow', { left: 1 })));
  });
  it('running, clear, near and partial render with their data-state', () => {
    expect(render({ kind: 'offer' }, { kind: 'running', step: 2 })).toContain('data-state="running"');
    const res = (r: DoubleResult) => render({ kind: 'offer' }, { kind: 'done', result: r });
    const clear = res({ state: 'clear', guesses: [{ level: 'city', confidence: 'low' }, null] });
    expect(clear).toContain('data-state="clear"');
    expect(clear).toContain(esc(S['ui.export.double.clear']!));
    expect(clear).not.toContain('data-action="export-double"');
    const near = res({ state: 'near', vaultId: 'home', band: 'district', confidence: 'medium' });
    expect(near).toContain('data-state="near"');
    expect(near).toContain(esc(t('ui.export.double.near', { band: S['ui.band.district']!, pin: 'HOME' })));
    expect(res({ state: 'partial', firstClear: false })).toContain('data-state="partial"');
    const linked = res({ state: 'linked', vaultId: 'kid', confidence: null });
    expect(linked).toContain('data-state="linked"');
    expect(linked).toContain('border-verdict-amber');
    expect(linked).not.toContain(esc(S['ui.export.double.clear']!));
    // the result stays even if the offer has since gone (e.g. that attack declined)
    expect(render({ kind: 'hidden' }, { kind: 'done', result: { state: 'partial', firstClear: true } })).toContain(esc(S['ui.export.double.partialOne']!));
  });
});
