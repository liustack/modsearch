// Parallel (https://docs.parallel.ai). In-process engine, search only, in the
// same shape as keenable.ts. It calls the `web_search` tool on Parallel's MCP
// server with one stateless JSON-RPC POST: no handshake and no session. With
// no key the server serves the public tools at lower rate limits and needs no
// signup. A key goes in as a Bearer token and lifts those limits. Results are
// ranked pages with excerpts and no written answer, so the summary is
// mechanical.
//
// The tool takes no result count, so the list is trimmed here. It asks for an
// objective and keyword queries, and a run carries one query, so the query
// fills both. Parallel's optional `session_id` and `client_model` are never
// sent: they identify the caller and buy the user nothing.
import { ApiKeyFailureError, isQuotaFailureMessage, splitApiKeys } from '../util/apiKeys.ts';
import { redactSecrets } from '../util/redact.ts';
import { resetClause, retryAfterSeconds, SPENT_ALLOWANCE_MIN_SECONDS } from '../util/retryAfter.ts';
import { requestText } from '../util/timedRequest.ts';
import { resolveEndpoint } from './endpoint.ts';
import type { EngineOutput, EngineRequest, SearchEngine } from './index.ts';

const DEFAULT_MAX_RESULTS = 10;
const PARALLEL_DEFAULT_BASE = 'https://mcp.parallel.ai';
const RPC_ID = 1;

interface ParallelResult {
  url?: string;
  title?: string;
  publish_date?: string | null;
  excerpts?: string[];
}

interface ParallelSearchOutput {
  results?: ParallelResult[];
}

interface RpcMessage {
  id?: unknown;
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: ParallelSearchOutput;
    isError?: boolean;
  };
  error?: { code?: number; message?: string };
}

/**
 * The JSON-RPC reply to our call. The server answers as an event stream even
 * when asked for JSON, so both a bare JSON body and `data:` lines are read.
 */
function readRpcReply(text: string): RpcMessage {
  const body = text.trim();
  if (body.startsWith('{')) {
    return JSON.parse(body) as RpcMessage;
  }
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data) {
      continue;
    }
    const message = JSON.parse(data) as RpcMessage;
    if (message.id === RPC_ID) {
      return message;
    }
  }
  throw new Error(`parallel sent no reply to the search call. ${body.slice(0, 300)}`);
}

/** Turn a non-2xx response into an actionable error, as keenable.ts does. */
function ensureOk(
  response: Response,
  text: string,
  apiKey: string | null,
  secrets: ReadonlyArray<string | undefined>,
): void {
  if (response.ok) {
    return;
  }
  const detail = redactSecrets(text.trim(), secrets);
  const message = `parallel returned ${response.status} ${response.statusText}.${detail ? ` ${detail}` : ''}`;
  if (response.status >= 500) {
    throw new Error(message);
  }
  if (!apiKey) {
    // The keyless pool is shared by everyone on this IP, so a 429 is not about
    // anything the user configured. A Retry-After of a minute or more becomes
    // the reset the cooldown holds Parallel until.
    if (response.status === 429) {
      const wait = retryAfterSeconds(response);
      const when =
        wait !== null && wait >= SPENT_ALLOWANCE_MIN_SECONDS ? ` ${resetClause(wait)}.` : '';
      throw new Error(
        `parallel's keyless rate limit for this IP is used up.${when} Set a key for higher limits: modsearch config set parallel.apiKey <key> (https://platform.parallel.ai)`,
      );
    }
    throw new Error(message);
  }
  if (response.status === 402 || isQuotaFailureMessage(detail)) {
    throw new ApiKeyFailureError(
      `parallel is out of credits (HTTP ${response.status}).${detail ? ` ${detail}` : ''} Add credit at https://platform.parallel.ai, or search with another engine.`,
    );
  }
  if (response.status === 401 || response.status === 403 || response.status === 429) {
    throw new ApiKeyFailureError(
      `parallel rejected the API key (${response.status}). Fix it: modsearch config set parallel.apiKey <key>${detail ? ` (${detail})` : ''}`,
    );
  }
  throw new Error(message);
}

export async function executeParallelSearch(options: EngineRequest): Promise<EngineOutput> {
  if (options.mode === 'fetch') {
    throw new Error('The parallel engine does not support page fetch (-u). It searches only.');
  }
  if (!options.query) {
    throw new Error('Search mode requires a query.');
  }

  const apiKeys = splitApiKeys(options.settings.apiKey);
  const apiKey = apiKeys[0] ?? null;
  const apiKeySecrets = [...new Set([...apiKeys, ...(options.apiKeySecrets ?? [])])];
  const secrets = [...apiKeySecrets, options.settings.baseURL];
  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
  const startedAt = Date.now();

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }

  const { response, text } = await requestText(
    'parallel',
    resolveEndpoint(options.settings.baseURL, PARALLEL_DEFAULT_BASE, '/mcp'),
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: RPC_ID,
        method: 'tools/call',
        params: {
          name: 'web_search',
          arguments: { objective: options.query, search_queries: [options.query] },
        },
      }),
    },
    AbortSignal.timeout(options.timeoutMs),
    options.timeoutMs,
    secrets,
  );
  ensureOk(response, text, apiKey, secrets);

  const reply = readRpcReply(text);
  if (reply.error) {
    throw new Error(
      `parallel refused the search: ${redactSecrets(reply.error.message ?? JSON.stringify(reply.error), secrets)}`,
    );
  }
  const toolText = (reply.result?.content ?? [])
    .map((part) => part.text ?? '')
    .join('\n')
    .trim();
  if (reply.result?.isError) {
    throw new Error(`parallel refused the search: ${redactSecrets(toolText, secrets)}`);
  }
  const data: ParallelSearchOutput =
    reply.result?.structuredContent ?? (JSON.parse(toolText) as ParallelSearchOutput);

  const items = (data.results ?? []).slice(0, maxResults).map((r) => {
    const item: {
      title: string;
      url: string;
      snippet: string;
      source: string | undefined;
      published_at?: string;
    } = {
      title: r.title ?? '',
      url: r.url ?? '',
      // Excerpts are the passages matched to the query, already cut for an LLM.
      snippet: (r.excerpts ?? []).join('\n\n'),
      source: r.url ? safeHostname(r.url) : undefined,
    };
    if (r.publish_date) {
      item.published_at = r.publish_date;
    }
    return item;
  });

  const summary =
    items.length > 0
      ? `Parallel returned ${items.length} ranked result(s) for "${options.query}". Read items for the sources.`
      : '';

  return {
    result: {
      summary,
      items,
      uncertainty: items.length === 0 ? ['No results found for this query.'] : [],
      warnings: [
        'Parallel returns ranked results without an LLM summary, so the summary is mechanical: read items directly for the evidence.',
      ],
    },
    meta: {
      conversationId: null,
      durationSeconds: (Date.now() - startedAt) / 1000,
      usage: { resultCount: items.length },
    },
  };
}

function safeHostname(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

export const parallelProvider: SearchEngine = {
  name: 'parallel',
  roles: ['search'],
  requirement: 'nothing: search works keyless at lower rate limits; a key lifts them',
  isAvailable: () => true,
  execute: executeParallelSearch,
};
