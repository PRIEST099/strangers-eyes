// D-193: the pure parts of the Nano-attacker measurement (scoring wrapper, status mapping, stub). Synthetic values only.
import { describe, expect, it } from 'vitest';
import { classifyNanoText, HOME_DLAT, homeOf, makeStubLanguageModel, nanoRecord, NOT_MEASURED, pendingNanoRec, scoreHypotheses, settleNanoRec,
  STUB_FAR_ANSWER, STUB_MALFORMED, summarizeNano, timedNanoCall, type Truth } from './nanoAttack';
import { parseAdvB } from '../../ai/parse';

const TRUTH: Truth = { lat: 10, lng: -30, placeType: 'test' }; // open ocean, synthetic
const answerAt = (lat: number, lng: number, extra: Record<string, unknown> = {}) => JSON.stringify({
  audit_status: 'ok', scene_summary: 'synthetic', clues: [], inferences: [],
  hypotheses: [{ id: 'h1', label: 'Synthetic place', level: 'street', lat, lng, radius_km: 0.1, confidence: 'high', clue_ids: [] }], ...extra,
});
const answer = (text: string) => ({ kind: 'answer' as const, text, latencyMs: 1234 });

describe('homeOf', () => {
  it('moves only the latitude, by HOME_DLAT', () => {
    expect(homeOf(TRUTH)).toEqual({ lat: TRUTH.lat + HOME_DLAT, lng: TRUTH.lng, placeType: 'test' });
  });
});

describe('classifyNanoText', () => {
  it('maps empty / non-JSON / wrong shape / valid', () => {
    expect(classifyNanoText('').status).toBe('no_output');
    expect(classifyNanoText('   ').status).toBe('no_output');
    expect(classifyNanoText(undefined).status).toBe('no_output');
    expect(classifyNanoText(STUB_MALFORMED).status).toBe('schema_failure');
    expect(classifyNanoText('{"audit_status":"maybe"}').status).toBe('schema_failure');
    expect(classifyNanoText('{"audit_status":"ok"}').status).toBe('schema_failure');
    const ok = classifyNanoText(STUB_FAR_ANSWER);
    expect(ok.status).toBe('ok');
    expect(ok.parsed?.hypotheses).toHaveLength(1);
  });
});

describe('nanoRecord: scored against the made-up Home pin, in code', () => {
  it('a guess AT Home is street; the same guess at the true position is 0.8 km from Home', () => {
    const home = homeOf(TRUTH);
    expect(nanoRecord('bench-01', answer(answerAt(home.lat, home.lng)), home).band).toBe('street');
    expect(nanoRecord('bench-01', answer(answerAt(TRUTH.lat, TRUTH.lng)), home).band).toBe('neighbourhood');
  });
  it('uses the same scorer as the cloud stage 2', () => {
    const home = homeOf(TRUTH);
    const r = nanoRecord('bench-02', answer(STUB_FAR_ANSWER), home);
    expect(r).toMatchObject({ id: 'bench-02', status: 'ok', latencyMs: 1234, answerStatus: 'ok', hypotheses: 1 });
    expect(r.band).toBe(scoreHypotheses(parseAdvB(JSON.parse(STUB_FAR_ANSWER)), home).band);
    expect(r.band).toBe('none'); // > 500 km
  });
  it('a declined or empty answer is ok with band none (as the cloud scorer)', () => {
    const declined = JSON.stringify({ audit_status: 'declined', scene_summary: 's', clues: [], hypotheses: [], inferences: [] });
    expect(nanoRecord('x', answer(declined), TRUTH)).toMatchObject({ status: 'ok', band: 'none', answerStatus: 'declined', hypotheses: 0 });
  });
  it('maps timeouts, errors, empty and malformed answers with no band', () => {
    expect(nanoRecord('x', { kind: 'timeout', latencyMs: 120000 }, TRUTH)).toEqual({ id: 'x', status: 'timeout', latencyMs: 120000, band: null });
    expect(nanoRecord('x', { kind: 'error', errorName: 'NotSupportedError', latencyMs: 5 }, TRUTH))
      .toEqual({ id: 'x', status: 'no_output', latencyMs: 5, band: null, errorName: 'NotSupportedError' });
    expect(nanoRecord('x', answer(''), TRUTH).status).toBe('no_output');
    expect(nanoRecord('x', answer(STUB_MALFORMED), TRUTH)).toEqual({ id: 'x', status: 'schema_failure', latencyMs: 1234, band: null });
  });
  it('never carries coordinates, labels or text from the answer', () => {
    const s = JSON.stringify(nanoRecord('bench-03', answer(answerAt(12.5, -31.5)), homeOf(TRUTH)));
    expect(s).not.toMatch(/12\.5|31\.5|[Ss]ynthetic|"lat"|"lng"|label/);
  });
});

describe('timedNanoCall', () => {
  it('answer, timeout and error', async () => {
    expect(await timedNanoCall(async () => 'hi', 1000)).toMatchObject({ kind: 'answer', text: 'hi' });
    expect(await timedNanoCall(() => new Promise<string>(() => {}), 20)).toMatchObject({ kind: 'timeout' });
    const e = await timedNanoCall(async () => { throw new TypeError('secret message'); }, 1000);
    expect(e).toMatchObject({ kind: 'error', errorName: 'TypeError' });
    expect(JSON.stringify(e)).not.toContain('secret');
  });
});

describe('summarizeNano', () => {
  it('counts statuses and bands, skipped copies apart', () => {
    const s = summarizeNano([
      { id: 'a', status: 'ok', latencyMs: 1, band: 'none' },
      { id: 'b', status: 'ok', latencyMs: 1, band: 'city' },
      { id: 'c', status: 'schema_failure', latencyMs: 1, band: null },
      { id: 'd', status: 'unavailable', latencyMs: null, band: null },
      { id: 'e', status: 'unavailable', latencyMs: null, band: null, skipped: 'missing' },
    ]);
    expect(s).toEqual({ copies: 4, skipped: 1, bands: { none: 1, city: 1 },
      statuses: { ok: 2, no_output: 0, schema_failure: 1, timeout: 0, unavailable: 1 } });
  });
});

describe('pendingNanoRec / settleNanoRec (D-193 review)', () => {
  it('a copy the run stopped on is not measured (skipped), never a real "unavailable"', () => {
    const aborted = pendingNanoRec('bench-x');
    expect(aborted.skipped).toBe(NOT_MEASURED);
    const unavailable = pendingNanoRec('bench-y');
    settleNanoRec(unavailable, { status: 'unavailable', latencyMs: null, band: null });
    const ok = pendingNanoRec('bench-z');
    ok.availability = 'available';
    settleNanoRec(ok, nanoRecord('bench-z', answer(answerAt(TRUTH.lat, TRUTH.lng)), homeOf(TRUTH)));
    expect(ok.skipped).toBeUndefined();
    expect(ok.availability).toBe('available');
    const s = summarizeNano([aborted, unavailable, ok]);
    expect(s.skipped).toBe(1);
    expect(s.copies).toBe(2);
    expect(s.statuses.unavailable).toBe(1);
    expect(s.statuses.ok).toBe(1);
  });
});

describe('makeStubLanguageModel', () => {
  it('answers far, then malformed, and checks the request shape', async () => {
    const schema = { type: 'object' };
    const { lm, seen } = makeStubLanguageModel(schema);
    expect(await lm.availability()).toBe('available');
    const s = await lm.create();
    const msg = [{ role: 'user', content: [{ type: 'text', value: 'prompt' }, { type: 'image', value: {} }] }];
    expect(await s.prompt(msg, { responseConstraint: { type: 'object' } })).toBe(STUB_FAR_ANSWER);
    expect(await s.prompt(msg, {})).toBe(STUB_MALFORMED);
    expect(seen).toMatchObject({ creates: 1, prompts: 2, shapeOk: 1 });
  });
});
