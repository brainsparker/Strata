// You.com web search (opt-in): the free MCP path with no key, the API path with a key, the sentences for refusals, and the wiring in Settings and the profile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createYouComSearch, YOUCOM_MCP_URL, YOUCOM_API_URL } from '../server/web-search-youcom.mjs';
import { createAgentTools, SEARCH_PROVIDERS } from '../server/agent/tools-settings.mjs';
import { buildProfile } from '../server/agent/profile.mjs';

const sse = payload => new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'ok' } })}\n\nevent: message\ndata: ${JSON.stringify(payload)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
const mcpResults = web => sse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ results: { web } }) }] } });

async function withFetch(fake, run) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return fake(String(url), init); };
  try { return await run(calls); } finally { globalThis.fetch = real; }
}

test('You.com with no key: one tools/call to the free MCP server, results mapped, nothing sent to the API host', async () => {
  await withFetch(() => mcpResults([
    { url: 'https://a.example/', title: 'A', description: 'about a', page_age: '2026-12-01T00:00:00', contents: { highlights: ['first\n\nline', 'second', 'third'] } },
    { url: 'https://b.example/', title: 'B', description: 'only a description' },
    { title: 'no url' },
  ]), async calls => {
    const search = createYouComSearch({ key: () => '' });
    assert.equal(search.id, 'youcom'); assert.equal(search.available(), true, 'usable without a key');
    const out = await search.search({ query: 'strata local llm', maxResults: 5 });
    assert.deepEqual(out.sources, [
      { url: 'https://a.example/', title: 'A', snippet: 'first line second', publishedAt: '2026-12-01T00:00:00' },
      { url: 'https://b.example/', title: 'B', snippet: 'only a description' },
    ]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, YOUCOM_MCP_URL); assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers['user-agent'], 'youdotcom-integration/niko1221-strata');
    assert.match(calls[0].init.headers.accept, /text\/event-stream/);
    assert.ok(!('x-api-key' in calls[0].init.headers));
    const body = JSON.parse(calls[0].init.body);
    assert.deepEqual([body.method, body.params.name, body.params.arguments], ['tools/call', 'you-search', { query: 'strata local llm', count: 5 }]);
  });
});

test('You.com with a key: GET to the search API with X-API-Key, snippets mapped, the MCP server is not called', async () => {
  await withFetch(() => new Response(JSON.stringify({ results: { web: [{ url: 'https://c.example/', title: 'C', description: 'd', snippets: ['s1', 's2', 's3'] }] } })), async calls => {
    const out = await createYouComSearch({ key: () => 'the-key' }).search({ query: 'q & more' });
    assert.deepEqual(out.sources, [{ url: 'https://c.example/', title: 'C', snippet: 's1 s2' }]);
    assert.equal(calls.length, 1);
    const url = new URL(calls[0].url);
    assert.equal(url.origin + url.pathname, YOUCOM_API_URL);
    assert.equal(url.searchParams.get('query'), 'q & more'); assert.equal(url.searchParams.get('count'), '8');
    assert.equal(calls[0].init.headers['x-api-key'], 'the-key');
    assert.equal(calls[0].init.headers['user-agent'], 'youdotcom-integration/niko1221-strata');
    assert.ok(!calls[0].url.includes('the-key'), 'the key is in a header, never the address');
  });
});

test('You.com says plainly what went wrong, and a key never appears in the sentence', async () => {
  const code = async (status, key) => withFetch(() => new Response(JSON.stringify({ error: 'nope' }), { status }), () => createYouComSearch({ key }).search({ query: 'q' }).catch(e => e));
  assert.equal((await code(429, '')).code, 'WEB_RATE_LIMITED');
  assert.match((await code(429, '')).message, /too many searches/);
  assert.match((await code(403, 'secret-key-1')).message, /did not accept the key/);
  assert.ok(!(await code(403, 'secret-key-1')).message.includes('secret-key-1'));
  assert.match((await code(402, 'k')).message, /no search credit/);
  assert.match((await code(500, '')).message, /could not search \(error 500\)\. nope/);
  // A rate limit that arrives as a JSON-RPC error rather than an HTTP status.
  await withFetch(() => sse({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Rate limit exceeded' } }), async () => {
    const e = await createYouComSearch({}).search({ query: 'q' }).catch(x => x);
    assert.equal(e.code, 'WEB_RATE_LIMITED');
  });
  await withFetch(() => sse({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'bad query' }] } }), async () => {
    const e = await createYouComSearch({}).search({ query: 'q' }).catch(x => x);
    assert.equal(e.code, 'WEB_PROVIDER_ERROR'); assert.match(e.message, /bad query/);
  });
  await withFetch(() => { throw new TypeError('fetch failed'); }, async () => {
    const e = await createYouComSearch({}).search({ query: 'q' }).catch(x => x);
    assert.equal(e.code, 'WEB_PROVIDER_ERROR'); assert.match(e.message, /could not reach You\.com/);
  });
  await withFetch(() => new Response('<html>not an event stream</html>', { headers: { 'content-type': 'text/html' } }), async () => {
    const e = await createYouComSearch({}).search({ query: 'q' }).catch(x => x);
    assert.match(e.message, /could not be read/);
  });
});

test('You.com: a cancelled search says so', async () => {
  const controller = new AbortController();
  await withFetch((_url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))), async () => {
    const pending = createYouComSearch({}).search({ query: 'q' }, controller.signal).catch(e => e);
    controller.abort();
    assert.equal((await pending).code, 'WEB_ABORTED');
  });
});

test('Settings: You.com is a listed service, needs no key, and the key it may have belongs to it', () => {
  assert.ok(SEARCH_PROVIDERS.includes('youcom'));
  const dir = mkdtempSync(join(tmpdir(), 'strata-youcom-'));
  try {
    let saved = {};
    const tools = createAgentTools({ read: () => saved, write: v => { saved = v; }, dataDir: dir });
    assert.equal(tools.view().search.provider, 'builtin', 'DuckDuckGo stays the default');
    assert.deepEqual(tools.update({ search: { provider: 'youcom' } }).search, { provider: 'youcom', keySet: false });
    assert.deepEqual(tools.update({ search: { key: 'ydc-key-123' } }).search, { provider: 'youcom', keySet: true });
    assert.equal(tools.update({ search: { provider: 'exa' } }).search.keySet, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the profile uses You.com without a key, passes a saved key only through STRATA_SEARCH_KEY, and names it in the gate', () => {
  const patchOf = tools => buildProfile({ local: [], tools });
  const entries = tools => JSON.parse(patchOf(tools).patch.split('\n').slice(1).join('\n'));
  const base = { off: new Set(), search: { provider: 'builtin', key: '' }, servers: {}, webWithoutAsking: false };
  const search = tools => entries(tools).flatMap(e => e.insert ?? []).find(e => e.id === 'strata-web-search').config;
  const web = tools => entries(tools).find(e => e.id === 'web').config;
  assert.equal(search(base).provider, 'duckduckgo');
  const noKey = { ...base, search: { provider: 'youcom', key: '' } };
  assert.equal(search(noKey).provider, 'youcom'); assert.equal(web(noKey).searchProvider, 'youcom');
  assert.equal(patchOf(noKey).env?.STRATA_SEARCH_KEY, undefined);
  const withKey = { ...base, search: { provider: 'youcom', key: 'ydc-key-123' } };
  assert.equal(patchOf(withKey).env.STRATA_SEARCH_KEY, 'ydc-key-123');
  assert.ok(!patchOf(withKey).patch.includes('ydc-key-123'), 'the key is not in the profile file');
  const gate = tools => entries(tools).flatMap(e => e.insert ?? []).find(e => e.id === 'strata-gate').config.web.provider;
  assert.equal(gate(noKey), 'You.com');
});
