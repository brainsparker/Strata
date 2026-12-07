/**
 * Search through You.com. Opt-in: nothing uses it until the person picks "You.com" in Settings, Tools, Web search.
 *
 *   No key:  You.com's free MCP server (https://api.you.com/mcp/free), the `you-search` tool, over MCP's streamable HTTP (one JSON-RPC
 *            `tools/call`; the server keeps no session, so there is no `initialize` round trip).
 *   Own key: You.com's search API (GET https://ydc-index.io/v1/search, the key in `X-API-Key`).
 *
 * Both calls say who is asking in the User-Agent, and both errors become one plain sentence like Exa's and Perplexity's.
 */
import { SearchUnavailable } from './web-search-ddg.mjs';

export const YOUCOM_MCP_URL = 'https://api.you.com/mcp/free';
export const YOUCOM_API_URL = 'https://ydc-index.io/v1/search';
const USER_AGENT = 'youdotcom-integration/niko1221-strata';
const NAME = 'You.com';
const DEFAULT_COUNT = 8;
const MAX_COUNT = 20;
const TIMEOUT_MS = 20_000;

const abortError = e => e?.name === 'AbortError';
const limited = () => new SearchUnavailable(`${NAME} says there have been too many searches. Try again later, or save a You.com key in Settings, Tools.`, 'WEB_RATE_LIMITED');

async function send(url, options, signal) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  try { return await fetch(url, { ...options, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout }); }
  catch (error) {
    if (signal?.aborted || (abortError(error) && !timeout.aborted)) throw new SearchUnavailable('The search was cancelled.', 'WEB_ABORTED', { cause: error });
    throw new SearchUnavailable(`The search could not reach ${NAME}. Check the internet connection and try again.`, 'WEB_PROVIDER_ERROR', { cause: error });
  }
}

/** An HTTP status that is not a success, as the sentence the person reads. `keyed` says whether a key was sent. */
async function refuse(res, keyed) {
  let detail = '';
  try { const body = await res.json(); detail = typeof body.error === 'string' ? body.error : body.error?.message ?? body.detail ?? body.message ?? ''; } catch { /* not JSON */ }
  if (res.status === 429) return limited();
  if (keyed && (res.status === 401 || res.status === 403)) return new SearchUnavailable(`${NAME} did not accept the key. Check it in Settings, Tools.`, 'WEB_PROVIDER_ERROR');
  if (keyed && res.status === 402) return new SearchUnavailable(`${NAME} says this key has no search credit left. Check the account, or clear the key to use the free service.`, 'WEB_PROVIDER_ERROR');
  return new SearchUnavailable(`${NAME} could not search (error ${res.status}).${detail ? ' ' + String(detail).slice(0, 200) : ''}`, 'WEB_PROVIDER_ERROR');
}

/** The reply of a streamable-HTTP MCP server: one JSON body, or a text/event-stream whose `data:` lines carry JSON-RPC messages. */
async function rpcResult(res, id) {
  const text = await res.text();
  const messages = [];
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      try { messages.push(JSON.parse(line.slice(5).trim())); } catch { /* a keep-alive or a partial line */ }
    }
  } else {
    try { messages.push(JSON.parse(text)); } catch { /* handled below */ }
  }
  const reply = messages.find(m => m && m.id === id && (m.result !== undefined || m.error !== undefined));
  if (!reply) throw new SearchUnavailable(`${NAME} sent an answer that could not be read.`, 'WEB_PROVIDER_ERROR');
  return reply;
}

/** One result of either service as the Harness's source: url, title, a snippet, and the page's date when there is one. */
function toSource(r) {
  if (!r || typeof r.url !== 'string' || !r.url) return [];
  const pieces = [r.snippets, r.contents?.highlights].find(list => Array.isArray(list) && list.some(s => String(s).trim()));
  const snippet = pieces ? pieces.map(s => String(s).replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 2).join(' ').slice(0, 800) : String(r.description ?? '').replace(/\s+/g, ' ').trim();
  return [{ url: r.url, ...(r.title ? { title: r.title } : {}), ...(snippet ? { snippet } : {}), ...(r.page_age ? { publishedAt: r.page_age } : {}) }];
}

export function createYouComSearch({ key } = {}) {
  const keyOf = () => (typeof key === 'function' ? key() : key) || '';
  return {
    id: 'youcom',
    // Always usable: without a key it goes through the free MCP server.
    available: () => true,
    async search(request, signal) {
      const count = Math.min(Math.max(Math.trunc(request.maxResults ?? DEFAULT_COUNT) || DEFAULT_COUNT, 1), MAX_COUNT);
      const apiKey = keyOf().trim();
      let results;
      if (apiKey) {
        const res = await send(`${YOUCOM_API_URL}?${new URLSearchParams({ query: request.query, count: String(count) })}`, {
          headers: { 'x-api-key': apiKey, accept: 'application/json', 'user-agent': USER_AGENT },
        }, signal);
        if (!res.ok) throw await refuse(res, true);
        let body;
        try { body = await res.json(); } catch (error) { throw new SearchUnavailable(`${NAME} sent an answer that could not be read.`, 'WEB_PROVIDER_ERROR', { cause: error }); }
        results = body?.results;
      } else {
        const res = await send(YOUCOM_MCP_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': USER_AGENT },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'you-search', arguments: { query: request.query, count } } }),
        }, signal);
        if (!res.ok) throw await refuse(res, false);
        const reply = await rpcResult(res, 1);
        const text = reply.result?.content?.find(c => c?.type === 'text')?.text ?? '';
        if (reply.error || reply.result?.isError) {
          const message = String(reply.error?.message ?? text);
          if (/rate|limit|quota|too many/i.test(message)) throw limited();
          throw new SearchUnavailable(`${NAME} could not search. ${message.slice(0, 200)}`.trim(), 'WEB_PROVIDER_ERROR');
        }
        try { results = JSON.parse(text)?.results; } catch (error) { throw new SearchUnavailable(`${NAME} sent an answer that could not be read.`, 'WEB_PROVIDER_ERROR', { cause: error }); }
      }
      return { sources: (results?.web ?? []).flatMap(toSource), truncated: false };
    },
  };
}
