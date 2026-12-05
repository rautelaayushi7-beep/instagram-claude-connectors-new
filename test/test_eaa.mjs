// Offline tests for EAA tokens (Meta's newer "Unified login" apps) -> graph.facebook.com. Run: npm test
import assert from 'node:assert/strict';
import worker from '../src/index.js';

const m = new Map();
const KV = { async get(k) { const v = m.get(k); return v ? v.value : null; }, async put(k, value) { m.set(k, { value }); }, async delete(k) { m.delete(k); },
  async list({ prefix = '' } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }; } };
const hosts = new Set(); const calls = [];
globalThis.fetch = async (u, init = {}) => {
  const url = new URL(u); const path = url.pathname.replace(/^\/v[\d.]+\//, '/'); const method = init.method || 'GET';
  hosts.add(url.host); calls.push(`${method} ${url.host}${path}`);
  const ok = (o) => new Response(JSON.stringify(o), { status: 200 });
  if (url.host !== 'graph.facebook.com') return new Response(JSON.stringify({ error: { message: 'Cannot parse access token', code: 190 } }), { status: 400 });
  if (path === '/me' ) return ok({ id: 'sysuser1' });
  if (path === '/me/accounts') return ok({ data: [] });
  if (path === '/me/businesses') return ok({ data: [] });
  if (path === '/debug_token') return ok({ data: { granular_scopes: [{ scope: 'instagram_basic', target_ids: ['1789'] }, { scope: 'ads_read', target_ids: ['act_9'] }] } });
  if (path === '/1789' && method === 'GET') return ok({ id: '1789', username: 'aicoachvikas', followers_count: 10 });
  if (path === '/1789/media' && method === 'GET') return ok({ data: [{ id: 'm1' }] });
  return new Response(JSON.stringify({ error: { message: `unmocked ${path}` } }), { status: 404 });
};
const env = { KV, TZ_OFFSET_MINUTES: '330' };
const B = 'https://w.example.workers.dev';
const req = (path, init) => worker.fetch(new Request(B + path, init), env);
const TOKEN = 'EAG' + 'z'.repeat(150);
const page = await (await req('/setup', { method: 'POST', body: new URLSearchParams({ token: TOKEN }), headers: { 'content-type': 'application/x-www-form-urlencoded' } })).text();
assert.match(page, /Connected<\/span> to @aicoachvikas/, page.slice(0, 400));
assert.ok(!page.includes(TOKEN));
const c = JSON.parse(m.get('cfg').value);
assert.equal(c.host, 'https://graph.facebook.com'); assert.equal(c.user_id, '1789');
assert.deepEqual([...hosts], ['graph.facebook.com'], 'EAA tokens must never be sent to graph.instagram.com');

const link = page.match(/value="(https:[^"]+\/mcp\/[a-f0-9]{48})"/)[1].slice(B.length);
const call = async (name, args = {}) => { const r = (await (await req(link, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json()).result; return { err: r.isError, out: r.content[0].text }; };
const prof = await call('ig_profile'); assert.ok(!prof.err, prof.out); assert.match(prof.out, /aicoachvikas/);
const list = await call('ig_media_list'); assert.ok(!list.err, list.out);
const st = JSON.parse((await call('connector_status')).out); assert.match(st.token_type, /Facebook \(EAG/);
const sched = () => worker.scheduled({}, env, { waitUntil: (p) => (sched.p = p) });
await sched(); await sched.p; assert.ok(!calls.some((x) => x.includes('refresh_access_token')), 'no IG refresh for EAA tokens');
// manual Instagram id path
m.delete('cfg');
const p2 = await (await req('/setup', { method: 'POST', body: new URLSearchParams({ token: TOKEN, ig_id: ' 1789 ' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } })).text();
assert.match(p2, /Connected<\/span> to @aicoachvikas/);
console.log('EAA tests passed');
