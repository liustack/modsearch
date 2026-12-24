import { afterEach, describe, expect, it, vi } from 'vitest';
import { isApiKeyFailure } from '../util/apiKeys.ts';
import { resolveEngine } from './index.ts';
import { executeParallelSearch } from './parallel.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The server's real reply shape: one SSE event carrying the JSON-RPC result. */
function sse(result: unknown, id = 1): string {
  return `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`;
}

function toolResult(output: unknown) {
  return {
    content: [{ type: 'text', text: JSON.stringify(output) }],
    structuredContent: output,
    isError: false,
  };
}

function mockFetch(text: string, status = 200, headers: Record<string, string> = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, requestInit: RequestInit) => {
      calls.push({ url, init: requestInit });
      return {
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? 'OK' : 'Error',
        headers: new Headers(headers),
        text: async () => text,
      } as unknown as Response;
    }),
  );
  return calls;
}

function search(extra: Record<string, unknown> = {}) {
  return executeParallelSearch({
    mode: 'search',
    query: 'typescript 5.9 release notes',
    timeoutMs: 1000,
    settings: {},
    ...extra,
  });
}

const RESULTS = {
  search_id: 'search_1',
  session_id: 'session_1',
  results: [
    {
      url: 'https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-9',
      title: 'TypeScript: Documentation - TypeScript 5.9',
      publish_date: null,
      excerpts: ['# TypeScript 5.9', 'Support for `import defer`'],
    },
    {
      url: 'https://devblogs.microsoft.com/typescript/announcing-typescript-5-9',
      title: 'Announcing TypeScript 5.9',
      publish_date: '2025-08-01',
      excerpts: ['Today we are excited to announce TypeScript 5.9.'],
    },
  ],
};

describe('parallel provider', () => {
  it('is a search engine that needs no setup', () => {
    const engine = resolveEngine('parallel');
    expect(engine.name).toBe('parallel');
    expect(engine.roles).toEqual(['search']);
    expect(engine.isAvailable({}, {}, 'search')).toBe(true);
  });

  it('rejects fetch mode', async () => {
    await expect(
      executeParallelSearch({
        mode: 'fetch',
        url: 'https://example.com',
        timeoutMs: 1000,
        settings: {},
      }),
    ).rejects.toThrow(/does not support page fetch/);
  });

  it('calls the web_search tool keyless, with no caller identity', async () => {
    const calls = mockFetch(sse(toolResult(RESULTS)));
    await search();
    expect(calls[0].url).toBe('https://mcp.parallel.ai/mcp');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({ jsonrpc: '2.0', method: 'tools/call' });
    expect(body.params).toEqual({
      name: 'web_search',
      arguments: {
        objective: 'typescript 5.9 release notes',
        search_queries: ['typescript 5.9 release notes'],
      },
    });
  });

  it('sends the first configured key as a Bearer token', async () => {
    const calls = mockFetch(sse(toolResult(RESULTS)));
    await search({ settings: { apiKey: 'par-first, par-second' } });
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe(
      'Bearer par-first',
    );
  });

  it('maps results into the search contract and trims to the requested count', async () => {
    mockFetch(sse(toolResult(RESULTS)));
    const output = await search({ maxResults: 1 });
    const result = output.result as {
      summary: string;
      items: Array<Record<string, unknown>>;
      warnings: string[];
    };
    expect(result.items).toEqual([
      {
        title: 'TypeScript: Documentation - TypeScript 5.9',
        url: 'https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-9',
        snippet: '# TypeScript 5.9\n\nSupport for `import defer`',
        source: 'www.typescriptlang.org',
      },
    ]);
    expect(result.summary).toMatch(/Parallel returned 1 ranked result/);
    expect(result.warnings.join(' ')).toMatch(/mechanical/);
  });

  it('keeps the publish date when there is one', async () => {
    mockFetch(sse(toolResult(RESULTS)));
    const items = ((await search()).result as { items: Array<Record<string, unknown>> }).items;
    expect(items[1].published_at).toBe('2025-08-01');
  });

  it('reads the text content when the reply has no structured content', async () => {
    mockFetch(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: JSON.stringify(RESULTS) }] },
      }),
    );
    const items = ((await search()).result as { items: unknown[] }).items;
    expect(items).toHaveLength(2);
  });

  it('reports a tool error as a plain failure', async () => {
    mockFetch(
      sse({
        content: [{ type: 'text', text: 'Missing required argument: objective.' }],
        isError: true,
      }),
    );
    const error = await search().catch((caught: unknown) => caught);
    expect(isApiKeyFailure(error)).toBe(false);
    expect((error as Error).message).toMatch(/parallel refused the search: Missing required/);
  });

  it('treats a 401 with a key as a key failure, and keeps the key out of the message', async () => {
    mockFetch('{"code":16,"message":"Invalid API key (C.1) par-secret"}', 401);
    const error = await search({ settings: { apiKey: 'par-secret' } }).catch(
      (caught: unknown) => caught,
    );
    expect(isApiKeyFailure(error)).toBe(true);
    expect((error as Error).message).toMatch(/rejected the API key \(401\)/);
    expect((error as Error).message).not.toContain('par-secret');
  });

  it('treats a 402 with a key as spent credits', async () => {
    mockFetch('{"message":"payment needed"}', 402);
    const error = await search({ settings: { apiKey: 'par-key' } }).catch(
      (caught: unknown) => caught,
    );
    expect(isApiKeyFailure(error)).toBe(true);
    expect((error as Error).message).toMatch(/out of credits/);
  });

  it('explains a keyless 429 without blaming a key', async () => {
    mockFetch('{"message":"Too Many Requests"}', 429);
    const error = await search().catch((caught: unknown) => caught);
    expect(isApiKeyFailure(error)).toBe(false);
    expect((error as Error).message).toMatch(/keyless rate limit for this IP is used up/);
  });

  it('keeps a server error a plain failure', async () => {
    mockFetch('upstream down', 503);
    const error = await search().catch((caught: unknown) => caught);
    expect(isApiKeyFailure(error)).toBe(false);
    expect((error as Error).message).toMatch(/parallel returned 503/);
  });
});
