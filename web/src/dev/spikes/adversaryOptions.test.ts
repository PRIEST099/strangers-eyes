// D-193 review: the spike page's option parser refuses an experiment flag with the schema probe (it would run the
// probe's cloud calls under an experiment's label, e.g. the 0-cloud-call Nano attacker). Synthetic query strings only.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../firebase/init', () => ({ ai: {}, authReady: Promise.resolve() }));
const { parseOptions } = await import('./adversaryRun');

describe('parseOptions: --mode schema guard', () => {
  const base = 'set=bench&photos=02&models=flash';
  it('schema alone is accepted; dry/live with the Nano attacker still are', () => {
    expect(parseOptions(`?autorun=schema&${base}`)).not.toBeNull();
    expect(parseOptions(`?autorun=live&${base}&coverexp=places&nanoattacker=1`)).not.toBeNull();
    expect(parseOptions(`?autorun=dry&${base}&coverexp=places&nanoattacker=1&nanostub=1`)).not.toBeNull();
  });
  it('schema with any experiment flag is refused', () => {
    for (const extra of ['coverexp=places', 'coverexp=places&nanoattacker=1', 'coverexp=places&nanoattacker=1&nanostub=1',
      'coverexp=places&coverdir=x', 'fixexp=1', 'textexp=1', 'coverexp=names']) {
      expect(parseOptions(`?autorun=schema&${base}&${extra}`)).toBeNull();
    }
  });
});
