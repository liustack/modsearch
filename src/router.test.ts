import { afterAll, describe, expect, it } from 'vitest';
import {
  BARE_ENV as BARE,
  cleanupTempDirs,
  withTempHome,
  envWithBinaries,
  withSignedInGrok,
} from './testing/helpers.ts';
import type { ModsearchConfig } from './config.ts';
import {
  defaultSources,
  isXQuery,
  parseSources,
  planRole,
  planRun,
  X_DEGRADE_NOTE,
} from './router.ts';

const WITH_AGY = envWithBinaries('agy');

/** agy plus a signed-in grok, since grok availability also checks ~/.grok. */
function envWithGrok(): { env: NodeJS.ProcessEnv; restoreHome: () => void } {
  const { env, restore } = withSignedInGrok();
  return { env, restoreHome: restore };
}

afterAll(cleanupTempDirs);

const names = (engines: Array<{ name: string }>) => engines.map((engine) => engine.name);

function config(overrides: ModsearchConfig = {}): ModsearchConfig {
  return overrides;
}

describe('isXQuery', () => {
  it.each([
    'DeepSeek V4 Flash 在推特上的评价',
    'what are people saying about deepseek on twitter',
    'latest tweets about grok build',
    'reactions on X to the launch',
    '在 X 上搜一下 DeepSeek',
  ])('matches %s', (query) => expect(isXQuery(query)).toBe(true));

  it.each(['current Node.js LTS version', '在 OS X 上安装 node', 'xcode build failing', ''])(
    'leaves %s alone',
    (query) => expect(isXQuery(query)).toBe(false),
  );
});

describe('source selection', () => {
  it('sends X-flavored questions to X alone, sparing web quota', () => {
    expect(defaultSources('推特上怎么说')).toEqual(['x']);
    expect(defaultSources('node lts version')).toEqual(['web']);
  });

  it('parses explicit source lists and rejects nonsense', () => {
    expect(parseSources('web,x')).toEqual(['web', 'x']);
    expect(parseSources(' X ')).toEqual(['x']);
    expect(parseSources('web,web')).toEqual(['web']);
    expect(() => parseSources('bing')).toThrow('Unknown source');
    expect(() => parseSources(' ')).toThrow('No sources given');
  });
});

describe('engine chains per role', () => {
  it('leads search with keyless firecrawl, then agy, then tavily when keyed', () => {
    const withKey = config({ engines: { tavily: { apiKey: 'k' } } });
    expect(names(planRole('search', withKey, undefined, WITH_AGY).chain)).toEqual([
      'firecrawl',
      'parallel',
      'keenable',
      'youcom',
      'antigravity-cli',
      'tavily',
    ]);
  });

  it('adds exa to the search chain after tavily when an exa key exists', () => {
    const withKeys = config({ engines: { tavily: { apiKey: 't' }, exa: { apiKey: 'e' } } });
    expect(names(planRole('search', withKeys, undefined, WITH_AGY).chain)).toEqual([
      'firecrawl',
      'parallel',
      'keenable',
      'youcom',
      'antigravity-cli',
      'tavily',
      'exa',
    ]);
  });

  it('keeps firecrawl at the front of the search chain when keyed', () => {
    const keyed = config({
      engines: { tavily: { apiKey: 't' }, exa: { apiKey: 'e' }, firecrawl: { apiKey: 'f' } },
    });
    expect(names(planRole('search', keyed, undefined, WITH_AGY).chain)).toEqual([
      'firecrawl',
      'parallel',
      'keenable',
      'youcom',
      'antigravity-cli',
      'tavily',
      'exa',
    ]);
  });

  it('leads the fetch chain with firecrawl, keenable, agy next, local as the floor', () => {
    const keyed = config({ engines: { firecrawl: { apiKey: 'k' } } });
    expect(names(planRole('fetch', keyed, undefined, WITH_AGY).chain)).toEqual([
      'firecrawl',
      'keenable',
      'antigravity-cli',
      'local',
    ]);
    // On a bare machine, the two keyless cloud readers lead and local still floors.
    expect(names(planRole('fetch', keyed, undefined, BARE).chain)).toEqual([
      'firecrawl',
      'keenable',
      'local',
    ]);
  });

  it('searches through the keyless engines on a bare machine', () => {
    // Zero config, nothing installed: search still works, because Firecrawl,
    // Keenable, You.com, and Parallel all accept unauthenticated calls against
    // a free keyless allowance (no signup), and each backs up the one before.
    expect(names(planRole('search', config(), undefined, BARE).chain)).toEqual([
      'firecrawl',
      'parallel',
      'keenable',
      'youcom',
    ]);
  });

  it('leaves a disabled ready engine out of the automatic chain', () => {
    const disabled = config({ engines: { firecrawl: { enabled: false } } });
    expect(names(planRole('search', disabled, undefined, WITH_AGY).chain)).toEqual([
      'parallel',
      'keenable',
      'youcom',
      'antigravity-cli',
    ]);
  });

  it('does not treat comma-only API key settings as configured keys', () => {
    const commaOnly = config({
      engines: {
        firecrawl: { enabled: false },
        keenable: { enabled: false },
        youcom: { enabled: false },
        parallel: { enabled: false },
        tavily: { apiKey: ', ,' },
        exa: { apiKey: ',,' },
      },
    });
    expect(planRole('search', commaOnly, undefined, BARE).chain).toEqual([]);

    const firecrawlOptOut = config({
      engines: {
        firecrawl: { apiKey: ',,', keylessFetch: false },
        keenable: { apiKey: ',,', keylessFetch: false },
        local: { enabled: false },
      },
    });
    expect(planRole('fetch', firecrawlOptOut, undefined, BARE).chain).toEqual([]);
  });

  it('runs keyless cloud fetch by default and honors the keylessFetch opt-out', () => {
    expect(names(planRole('fetch', config(), undefined, BARE).chain)).toEqual([
      'firecrawl',
      'keenable',
      'local',
    ]);
    expect(names(planRole('fetch', config({ engine: 'tavily' }), undefined, BARE).chain)).toEqual([
      'firecrawl',
      'keenable',
      'local',
    ]);
    // Each engine's opt-out removes only that engine from automatic fetch.
    expect(
      names(
        planRole(
          'fetch',
          config({ engines: { firecrawl: { keylessFetch: false } } }),
          undefined,
          BARE,
        ).chain,
      ),
    ).toEqual(['keenable', 'local']);
    // Both off is local-only automatic fetch.
    expect(
      names(
        planRole(
          'fetch',
          config({
            engines: { firecrawl: { keylessFetch: false }, keenable: { keylessFetch: false } },
          }),
          undefined,
          BARE,
        ).chain,
      ),
    ).toEqual(['local']);
    // Choosing keenable as the engine is consent too, and it leads fetch.
    expect(
      names(
        planRole(
          'fetch',
          config({ engine: 'keenable', engines: { keenable: { keylessFetch: false } } }),
          undefined,
          BARE,
        ).chain,
      ),
    ).toEqual(['keenable', 'firecrawl', 'local']);
    // Choosing firecrawl as the engine is consent, even with the opt-out set.
    expect(
      names(
        planRole(
          'fetch',
          config({ engine: 'firecrawl', engines: { firecrawl: { keylessFetch: false } } }),
          undefined,
          BARE,
        ).chain,
      ),
    ).toEqual(['firecrawl', 'keenable', 'local']);
    expect(names(planRole('fetch', config(), undefined, WITH_AGY).chain)).toEqual([
      'firecrawl',
      'keenable',
      'antigravity-cli',
      'local',
    ]);
  });

  it('can remove the local fetch floor without blocking an explicit force', () => {
    const disabled = config({
      engines: {
        firecrawl: { enabled: false },
        keenable: { enabled: false },
        local: { enabled: false },
      },
    });
    expect(planRole('fetch', disabled, undefined, BARE).chain).toEqual([]);
    expect(names(planRole('fetch', disabled, 'local', BARE).chain)).toEqual(['local']);
  });

  it('forces exactly the --engine given, with no floor and no other engine', () => {
    // -e is a hard force: no http floor, no silent switch to another engine's
    // quota. A bad or unfetchable choice yields an empty chain plus a note, and
    // search.ts turns that into a loud error.
    expect(planRole('fetch', config(), 'nonsense', BARE).chain).toEqual([]);
    expect(planRole('fetch', config(), 'nonsense', BARE).notes[0]).toContain('Unknown engine');
    expect(planRole('fetch', config(), 'tavily', BARE).chain).toEqual([]);
    expect(planRole('fetch', config(), 'tavily', BARE).notes[0]).toContain('cannot fetch');
    // The http alias still forces the local engine.
    expect(names(planRole('fetch', config(), 'http', BARE).chain)).toEqual(['local']);
    // A search force does not fall through to the other search engine.
    expect(names(planRole('search', config({}), 'tavily', WITH_AGY).chain)).toEqual(['tavily']);
    // No note when nothing is forced.
    expect(planRole('fetch', config(), undefined, BARE).notes).toEqual([]);
  });

  it('honors the engine chosen in the config file', () => {
    const pinned = config({ engine: 'tavily', engines: { tavily: { apiKey: 'k' } } });
    expect(names(planRole('search', pinned, undefined, WITH_AGY).chain)[0]).toBe('tavily');
    // --engine still wins over the file, and wins alone
    expect(names(planRole('search', pinned, 'antigravity-cli', WITH_AGY).chain)).toEqual([
      'antigravity-cli',
    ]);
  });

  it('ignores a disabled configured preference and explains why', () => {
    const pinned = config({
      engine: 'tavily',
      engines: { tavily: { apiKey: 'k', enabled: false } },
    });
    const planned = planRole('search', pinned, undefined, WITH_AGY);
    expect(names(planned.chain)).not.toContain('tavily');
    expect(planned.notes.join(' ')).toMatch(/tavily.*disabled/i);
  });
});

describe('run plans', () => {
  it('keeps web and x separate when both are asked for and X is reachable', () => {
    const { env, restoreHome } = envWithGrok();
    try {
      const plans = planRun({
        mode: 'search',
        query: 'anything',
        config: config(),
        requestedSources: ['web', 'x'],
        env,
      });
      expect(plans.map((plan) => plan.source)).toEqual(['web', 'x']);
      expect(plans[0].engine?.name).toBe('firecrawl');
      expect(plans[1].engine?.name).toBe('grok-cli');
    } finally {
      restoreHome();
    }
  });

  it('does not search the web twice, but keeps an explicit unavailable X slot', () => {
    // Both sources asked for, no grok: the web entry covers its own ground, so
    // no second identical query runs. The X slot is not dropped, though: it
    // comes back as an explicit unavailable entry so the gap is visible.
    const plans = planRun({
      mode: 'search',
      query: 'anything',
      config: config(),
      requestedSources: ['web', 'x'],
      env: WITH_AGY,
    });
    expect(plans.map((plan) => plan.source)).toEqual(['web', 'x']);
    // The web entry is a clean web answer, not a degraded one.
    expect(plans[0].notes).not.toContain(X_DEGRADE_NOTE);
    expect(plans[0].unavailable).toBeFalsy();
    // The X entry runs nothing and carries the honest caveat.
    expect(plans[1].unavailable).toBe(true);
    expect(plans[1].engine).toBeUndefined();
    expect(plans[1].notes).toContain(X_DEGRADE_NOTE);
  });

  it('carries the degrade note on the plan so a mid-run grok failure is flagged', () => {
    const { env, restoreHome } = envWithGrok();
    try {
      const [plan] = planRun({ mode: 'search', query: '推特上怎么说', config: config(), env });
      expect(plan.engine?.name).toBe('grok-cli');
      expect(plan.degradeNote).toBe(X_DEGRADE_NOTE);
      expect(plan.fallbacks.length).toBeGreaterThan(0);
    } finally {
      restoreHome();
    }
  });

  it('degrades an X request to the web with an honest note when grok is missing', () => {
    // An empty HOME, so a real ~/.grok on the dev machine cannot make this pass.
    const { restore } = withTempHome();
    const [plan] = planRun({
      mode: 'search',
      query: '推特上怎么说',
      config: config(),
      env: WITH_AGY,
    });
    restore();
    expect(plan.source).toBe('x');
    expect(plan.engine?.name).toBe('firecrawl');
    expect(plan.notes).toContain(X_DEGRADE_NOTE);
  });

  it('fetch mode ignores sources and always plans a fetch chain', () => {
    const [plan] = planRun({ mode: 'fetch', config: config(), env: BARE });
    expect(plan.engine?.name).toBe('firecrawl');
    expect(plan.fallbacks.map((engine) => engine.name)).toContain('local');
    expect(plan.source).toBe('web');
  });
});

describe('fetch follows the chosen engine without being configured', () => {
  it('uses the search engine for fetching when that engine can fetch', () => {
    const chain = planRole('fetch', config({ engine: 'antigravity-cli' }), undefined, WITH_AGY);
    expect(names(chain.chain)).toEqual(['antigravity-cli', 'firecrawl', 'keenable', 'local']);
    expect(chain.notes).toEqual([]);
  });

  it('falls through the default fetch chain when the search engine cannot fetch', () => {
    // Choosing Tavily is a normal setup, not a mistake, so it earns no warning.
    const chain = planRole('fetch', config({ engine: 'tavily' }), undefined, WITH_AGY);
    expect(names(chain.chain)).toEqual(['firecrawl', 'keenable', 'antigravity-cli', 'local']);
    expect(chain.notes).toEqual([]);
  });

  it('still fetches with nothing installed at all', () => {
    expect(names(planRole('fetch', config({ engine: 'tavily' }), undefined, BARE).chain)).toEqual([
      'firecrawl',
      'keenable',
      'local',
    ]);
  });

  it('lets fetchEngine lead page fetch apart from the search engine (#58)', () => {
    const own = config({ engine: 'tavily', fetchEngine: 'keenable' });
    const fetch = planRole('fetch', own, undefined, BARE);
    expect(names(fetch.chain)).toEqual(['keenable', 'firecrawl', 'local']);
    expect(fetch.notes).toEqual([]);
    // Search keeps its own choice and ignores fetchEngine.
    const search = planRole('search', own, undefined, { ...BARE, TAVILY_API_KEY: 'k' });
    expect(names(search.chain).slice(0, 4)).toEqual([
      'tavily',
      'firecrawl',
      'parallel',
      'keenable',
    ]);
  });

  it('fetchEngine wins over a search engine that can also fetch', () => {
    const chain = planRole(
      'fetch',
      config({ engine: 'antigravity-cli', fetchEngine: 'local' }),
      undefined,
      WITH_AGY,
    );
    expect(names(chain.chain)).toEqual(['local', 'firecrawl', 'keenable', 'antigravity-cli']);
  });

  it('treats a fetchEngine choice as consent to its keyless fetch', () => {
    const chain = planRole(
      'fetch',
      config({ fetchEngine: 'keenable', engines: { keenable: { keylessFetch: false } } }),
      undefined,
      BARE,
    );
    expect(names(chain.chain)).toEqual(['keenable', 'firecrawl', 'local']);
  });

  it('says so when fetchEngine names an engine that cannot fetch', () => {
    const chain = planRole('fetch', config({ fetchEngine: 'tavily' }), undefined, BARE);
    expect(names(chain.chain)).toEqual(['firecrawl', 'keenable', 'local']);
    expect(chain.notes[0]).toMatch(/fetchEngine tavily cannot fetch/);
  });

  it('skips a disabled fetchEngine with a note', () => {
    const chain = planRole(
      'fetch',
      config({ fetchEngine: 'keenable', engines: { keenable: { enabled: false } } }),
      undefined,
      BARE,
    );
    expect(names(chain.chain)).toEqual(['firecrawl', 'local']);
    expect(chain.notes[0]).toMatch(/keenable preference is disabled/);
  });

  it('complains and refuses to fall back when --engine names something that cannot fetch', () => {
    const chain = planRole('fetch', config(), 'tavily', BARE);
    expect(chain.chain).toEqual([]);
    expect(chain.notes[0]).toContain('cannot fetch');
  });
});

describe('cooldown reorders the chain without changing the base order', () => {
  const now = new Date('2026-08-06T00:00:00.000Z');
  const keyed = config({
    engines: { tavily: { apiKey: 't' }, exa: { apiKey: 'e' }, firecrawl: { apiKey: 'f' } },
  });

  /** A cooldown view where each named engine is cooling until the given time. */
  function cooling(engines: Record<string, string>) {
    const engineCooldowns = Object.fromEntries(
      Object.entries(engines).map(([engine, until]) => [
        engine,
        { until, reason: `${engine} spent`, observedAt: '2026-01-01T00:00:00.000Z' },
      ]),
    );
    return { state: { engineCooldowns }, now };
  }

  const FUTURE = '2999-01-01T00:00:00.000Z';
  const PAST = '2000-01-01T00:00:00.000Z';

  it('moves a cooling engine to the back and notes it, keeping the rest in order', () => {
    const { chain, notes } = planRole(
      'search',
      keyed,
      undefined,
      WITH_AGY,
      cooling({ tavily: FUTURE }),
    );
    expect(names(chain)).toEqual([
      'firecrawl',
      'parallel',
      'keenable',
      'youcom',
      'antigravity-cli',
      'exa',
      'tavily',
    ]);
    expect(notes.join(' ')).toMatch(/tavily engine is cooling until 2999/);
  });

  it('keeps an engine in place while one key is healthy and demotes it when every key cools', () => {
    const multiKey = config({
      engines: {
        tavily: { apiKey: 'first,second' },
        exa: { apiKey: 'exa-key' },
        firecrawl: { apiKey: 'fc-key' },
      },
    });
    const partlyCooling = cooling({ 'tavily::key:0': FUTURE });
    expect(names(planRole('search', multiKey, undefined, WITH_AGY, partlyCooling).chain)).toEqual([
      'firecrawl',
      'parallel',
      'keenable',
      'youcom',
      'antigravity-cli',
      'tavily',
      'exa',
    ]);

    const fullyCooling = cooling({ 'tavily::key:0': FUTURE, 'tavily::key:1': FUTURE });
    const { chain, notes } = planRole('search', multiKey, undefined, WITH_AGY, fullyCooling);
    expect(names(chain)).toEqual([
      'firecrawl',
      'parallel',
      'keenable',
      'youcom',
      'antigravity-cli',
      'exa',
      'tavily',
    ]);
    expect(notes.join(' ')).toMatch(/tavily engine is cooling/);
  });

  it('keeps every cooling engine in the chain and preserves the base order', () => {
    const cd = cooling({
      'antigravity-cli': FUTURE,
      tavily: FUTURE,
      exa: FUTURE,
      firecrawl: FUTURE,
      keenable: FUTURE,
      youcom: FUTURE,
      parallel: FUTURE,
    });
    const { chain } = planRole('search', keyed, undefined, WITH_AGY, cd);
    // All cooling means the base order is unchanged, and nothing is dropped.
    expect(names(chain)).toEqual([
      'firecrawl',
      'parallel',
      'keenable',
      'youcom',
      'antigravity-cli',
      'tavily',
      'exa',
    ]);
  });

  it('demotes a cooling firecrawl below the local floor on fetch', () => {
    const keyedFetch = config({ engines: { firecrawl: { apiKey: 'f' } } });
    const { chain } = planRole(
      'fetch',
      keyedFetch,
      undefined,
      WITH_AGY,
      cooling({ firecrawl: FUTURE }),
    );
    expect(names(chain)).toEqual(['keenable', 'antigravity-cli', 'local', 'firecrawl']);
  });

  it('ignores cooldown entirely under a forced --engine', () => {
    const { chain, notes } = planRole(
      'search',
      keyed,
      'tavily',
      WITH_AGY,
      cooling({ tavily: FUTURE }),
    );
    expect(names(chain)).toEqual(['tavily']);
    expect(notes).toEqual([]);
  });

  it('does not demote an engine whose cooldown has already expired', () => {
    const { chain, notes } = planRole(
      'search',
      keyed,
      undefined,
      WITH_AGY,
      cooling({ tavily: PAST }),
    );
    expect(names(chain)).toEqual([
      'firecrawl',
      'parallel',
      'keenable',
      'youcom',
      'antigravity-cli',
      'tavily',
      'exa',
    ]);
    expect(notes).toEqual([]);
  });
});
