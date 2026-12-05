// Offline tests: fake KV + fake Instagram API. Run: npm test
import assert from 'node:assert/strict';
import worker from '../src/index.js';

function kv() {
  const m = new Map();
  return { m,
    async get(k, o) { const v = m.get(k); return v ? v.value : null; },
    async getWithMetadata(k) { const v = m.get(k); return v ? { value: v.value, metadata: v.metadata } : { value: null, metadata: null }; },
    async put(k, value, o = {}) { m.set(k, { value, metadata: o.metadata }); },
    async delete(k) { m.delete(k); },
    async list({ prefix = '' } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; } };
}
const calls = [];
let containerStatus = 'FINISHED';
globalThis.fetch = async (u, init = {}) => {
  const url = new URL(u); const path = url.pathname.replace(/^\/v[\d.]+\//, '/'); const method = init.method || 'GET';
  calls.push(`${method} ${path}`);
  const ok = (o) => new Response(JSON.stringify(o), { status: 200 });
  if (url.searchParams.get('access_token') === 'BAD'.repeat(20)) return new Response(JSON.stringify({ error: { message: 'Invalid OAuth access token', code: 190 } }), { status: 400 });
  if (path === '/me') return ok({ user_id: '1784', username: 'testaccount' });
  if (path === '/1784/media' && method === 'GET') return ok({ data: [{ id: 'm1', caption: 'hi' }], paging: { next: 'https://x?access_token=SECRET' } });
  if (path === '/1784/media' && method === 'POST') return ok({ id: 'c1' });
  if (path === '/c1') return ok({ status_code: containerStatus });
  if (path === '/1784/media_publish') return ok({ id: 'p1' });
  if (path === '/p1') return ok({ id: 'p1', permalink: 'https://instagram.com/p/x' });
  if (path === '/p1/comments') return ok({ id: 'fc1' });
  if (path === '/refresh_access_token') return ok({ access_token: 'N'.repeat(60), expires_in: 5184000 });
  return new Response(JSON.stringify({ error: { message: `unmocked ${path}` } }), { status: 404 });
};

const env = { KV: kv(), TZ_OFFSET_MINUTES: '330' };
const B = 'https://w.example.workers.dev';
const req = (path, init) => worker.fetch(new Request(B + path, init), env);
const form = (token) => ({ method: 'POST', body: new URLSearchParams({ token }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });

// 1. before setup
assert.equal((await req('/')).status, 302);
assert.match(await (await req('/setup')).text(), /Paste your Instagram access token/);
assert.equal((await req('/mcp/anything', { method: 'POST', body: '{}' })).status, 404);

// 2. bad tokens are rejected and nothing is saved
assert.match(await (await req('/setup', form('short'))).text(), /does not look like/);
assert.match(await (await req('/setup', form('BAD'.repeat(20)))).text(), /did not accept this token/);
assert.equal(env.KV.m.has('cfg'), false);

// 3. good token -> link shown once, then locked
const TOKEN = 'IGAA' + 'x'.repeat(80);
const done = await (await req('/setup', form(TOKEN))).text();
const link = done.match(/value="(https:[^"]+\/mcp\/[a-f0-9]{48})"/)[1];
assert.ok(link.startsWith(B + '/mcp/'));
assert.ok(!done.includes(TOKEN), 'token must never be echoed back');
const locked = await (await req('/setup')).text();
assert.match(locked, /Already set up/); assert.ok(!locked.includes('/mcp/'));
assert.match(await (await req('/setup', form('IGAA' + 'y'.repeat(80)))).text(), /Already set up/);
assert.equal(JSON.parse(env.KV.m.get('cfg').value).token, TOKEN);

// 4. MCP
const mcpPath = link.slice(B.length);
const rpc = async (method, params, id = 1) => (await req(mcpPath, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })).json();
assert.equal((await req('/mcp/' + 'a'.repeat(48), { method: 'POST', body: '{}' })).status, 404);
assert.equal((await rpc('initialize', { protocolVersion: '2025-06-18' })).result.protocolVersion, '2025-06-18');
assert.equal((await req(mcpPath, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).status, 202);
const tools = (await rpc('tools/list')).result.tools;
assert.ok(tools.length >= 14 && tools.every((t) => t.inputSchema.type === 'object'));
const call = async (name, args) => { const r = (await rpc('tools/call', { name, arguments: args })).result; return { err: r.isError, out: r.content[0].text }; };
const list = await call('ig_media_list', {});
assert.ok(!list.err && !list.out.includes('SECRET'), 'paging URLs with the token must be stripped');

// 5. schedule -> cron publishes -> first comment
const when = new Date(Date.now() + 10 * 60e3 + 330 * 60e3).toISOString().slice(0, 16); // 10 min from now, written in IST
const s = await call('schedule_post', { type: 'reel', media_urls: ['https://x/v.mp4'], caption: 'cap', publish_at: when, first_comment: 'first!' });
assert.ok(!s.err, s.out); const job = JSON.parse(s.out);
assert.equal(job.state, 'queued'); assert.equal(job.publish_at_local, when.replace('T', ' '));
assert.ok((await call('schedule_post', { type: 'reel', media_urls: ['https://x/v.mp4'], publish_at: '2020-01-01T10:00' })).err);
const sched = () => worker.scheduled({}, env, { waitUntil: (p) => (sched.p = p) });
await sched(); await sched.p;                                   // inside the 20-minute prep window: container created
assert.equal(JSON.parse(env.KV.m.get(`sched:${job.id}`).value).state, 'processing');
const j = JSON.parse(env.KV.m.get(`sched:${job.id}`).value); j.publish_at = Date.now() - 1000; env.KV.m.get(`sched:${job.id}`).value = JSON.stringify(j);
await sched(); await sched.p;                                   // due: publish + first comment
const fin = JSON.parse(env.KV.m.get(`sched:${job.id}`).value);
assert.equal(fin.state, 'done'); assert.equal(fin.media_id, 'p1'); assert.equal(fin.first_comment_id, 'fc1');
assert.ok(calls.includes('POST /1784/media_publish') && calls.includes('POST /p1/comments'));
assert.ok((await call('cancel_scheduled', { id: job.id })).err);

// 6. upload ticket is single-use and media is served back
const tk = JSON.parse((await call('media_upload', { name: 'a.jpg' })).out).upload_url.slice(B.length);
const up = await (await req(tk, { method: 'POST', body: new Uint8Array([1, 2, 3]) })).json();
assert.equal((await req(tk, { method: 'POST', body: new Uint8Array([1]) })).status, 404);
const got = await req(up.url.slice(B.length)); assert.equal(got.headers.get('content-type'), 'image/jpeg'); assert.equal((await got.arrayBuffer()).byteLength, 3);
// browser upload page + media_upload_result
const t2 = JSON.parse((await call('media_upload', { name: 'b.png' })).out);
assert.match(await (await req(`/u/${t2.ticket}`)).text(), /Choose file/);
assert.ok((await call('media_upload_result', { ticket: t2.ticket })).err, 'not uploaded yet');
await req(`/u/${t2.ticket}`, { method: 'POST', body: new Uint8Array([9, 9]) });
const res2 = await call('media_upload_result', { ticket: t2.ticket }); assert.ok(!res2.err, res2.out); assert.match(JSON.parse(res2.out).url, /\/m\/.+b\.png$/);
assert.match(await (await req(`/u/${t2.ticket}`)).text(), /Already uploaded/);

// 7. token refresh keeps the private link
const c0 = JSON.parse(env.KV.m.get('cfg').value); c0.refreshed_at = 0; c0.setup_at = 0; env.KV.m.get('cfg').value = JSON.stringify(c0);
await sched(); await sched.p;
const c1 = JSON.parse(env.KV.m.get('cfg').value);
assert.equal(c1.token, 'N'.repeat(60)); assert.equal(c1.mcp, c0.mcp);

console.log(`all tests passed (${tools.length} tools)`);
