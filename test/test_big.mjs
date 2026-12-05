// Offline test: videos over 25 MB are uploaded in 20 MB parts and served back as one file (with ranges).
import assert from 'node:assert/strict';
import worker from '../src/index.js';

const m = new Map();
const KV = {
  async get(k, o = {}) { const v = m.get(k); if (!v) return null; return o.type === 'arrayBuffer' ? v.value : (typeof v.value === 'string' ? v.value : null); },
  async getWithMetadata(k) { const v = m.get(k); return v ? { value: v.value, metadata: v.metadata } : { value: null, metadata: null }; },
  async put(k, value, o = {}) { if (value instanceof ArrayBuffer && value.byteLength > 25 * 1024 * 1024) throw new Error('KV value too large'); m.set(k, { value, metadata: o.metadata }); },
  async delete(k) { m.delete(k); },
  async list({ prefix = '' } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
};
globalThis.fetch = async (u) => {
  const path = new URL(u).pathname.replace(/^\/v[\d.]+\//, '/');
  if (path === '/me') return new Response(JSON.stringify({ user_id: '1784', username: 't' }));
  return new Response(JSON.stringify({ error: { message: 'unmocked' } }), { status: 404 });
};
const env = { KV, TZ_OFFSET_MINUTES: '330' };
const B = 'https://w.example.workers.dev';
const req = (path, init) => worker.fetch(new Request(B + path, init), env);

// setup + MCP
const done = await (await req('/setup', { method: 'POST', body: new URLSearchParams({ token: 'IGAA' + 'x'.repeat(80) }), headers: { 'content-type': 'application/x-www-form-urlencoded' } })).text();
const mcpPath = done.match(/value="https:[^"]+(\/mcp\/[a-f0-9]{48})"/)[1];
const call = async (name, args) => { const r = (await (await req(mcpPath, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json()).result; return { err: r.isError, out: r.content[0].text }; };

// 55 MB fake video -> 3 parts (20 + 20 + 15)
const MB = 1024 * 1024, SIZE = 55 * MB + 123, PART = 20 * MB;
const file = new Uint8Array(SIZE); for (let i = 0; i < SIZE; i += 4093) file[i] = (i / 4093) & 255; file[SIZE - 1] = 77;
const t = JSON.parse((await call('media_upload', { name: 'big reel.mp4' })).out);
assert.equal(t.max_mb, 300);
assert.match(await (await req(`/u/${t.ticket}`)).text(), /300 MB/);

// one-shot POST over 25 MB is refused and the link stays usable
const one = await req(`/u/${t.ticket}`, { method: 'POST', body: file });
assert.equal(one.status, 400); assert.match((await one.json()).error, /parts/);

const n = Math.ceil(SIZE / PART); assert.equal(n, 3);
const sendPart = (i, body = file.slice(i * PART, Math.min((i + 1) * PART, SIZE))) => req(`/u/${t.ticket}?part=${i}&parts=${n}&size=${SIZE}`, { method: 'POST', body });
// wrong size part is rejected
assert.equal((await sendPart(0, file.slice(0, 10))).status, 400);
// images can't be sent in parts
const ti = JSON.parse((await call('media_upload', { name: 'x.jpg' })).out);
assert.equal((await req(`/u/${ti.ticket}?part=0&parts=2&size=${30 * MB}`, { method: 'POST', body: file.slice(0, PART) })).status, 400);

const r0 = await (await sendPart(0)).json(); assert.equal(r0.received_part, 1);
assert.ok((await call('media_upload_result', { ticket: t.ticket })).err, 'not finished yet');
await sendPart(1); await sendPart(1); // a retried part is fine
const fin = await (await sendPart(2)).json();
assert.ok(fin.url, JSON.stringify(fin)); assert.equal(fin.bytes, SIZE); assert.equal(fin.parts, 3); assert.match(fin.url, /\.mp4$/);
const res = JSON.parse((await call('media_upload_result', { ticket: t.ticket })).out); assert.equal(res.url, fin.url);
assert.equal((await sendPart(0)).status, 404, 'link is single-use after the last part');

// served back byte-for-byte
const path = fin.url.slice(B.length);
const g = await req(path); assert.equal(g.status, 200);
assert.equal(g.headers.get('content-length'), String(SIZE)); assert.equal(g.headers.get('content-type'), 'video/mp4');
const back = new Uint8Array(await g.arrayBuffer()); assert.equal(back.byteLength, SIZE); assert.ok(Buffer.from(back).equals(Buffer.from(file)));
// HEAD
const h = await req(path, { method: 'HEAD' }); assert.equal(h.headers.get('content-length'), String(SIZE));
// range across a part boundary
const a = PART - 5, z = PART + 9;
const rg = await req(path, { headers: { range: `bytes=${a}-${z}` } });
assert.equal(rg.status, 206); assert.equal(rg.headers.get('content-range'), `bytes ${a}-${z}/${SIZE}`);
assert.ok(Buffer.from(await rg.arrayBuffer()).equals(Buffer.from(file.slice(a, z + 1))));
// suffix range + bad range
const sfx = await req(path, { headers: { range: 'bytes=-3' } }); assert.ok(Buffer.from(await sfx.arrayBuffer()).equals(Buffer.from(file.slice(SIZE - 3))));
assert.equal((await req(path, { headers: { range: `bytes=${SIZE}-` } })).status, 416);

// over 300 MB is refused
const t3 = JSON.parse((await call('media_upload', { name: 'huge.mp4' })).out);
assert.equal((await req(`/u/${t3.ticket}?part=0&parts=16&size=${301 * MB}`, { method: 'POST', body: file.slice(0, PART) })).status, 400);

console.log('big file tests passed');
