/**
 * Instagram <-> Claude connector: a single-file Cloudflare Worker (free plan).
 * By OnePlace Digital Academy. MIT licence.
 *
 * You deploy this to YOUR Cloudflare account and paste YOUR Instagram token on YOUR /setup page.
 * Nothing is sent to OnePlace or anyone else: the only outside services this code talks to are Meta's
 * graph.instagram.com (IGAA tokens) and graph.facebook.com (EAA tokens from Meta's newer "Unified login" setup).
 *
 * Routes
 *   GET/POST /setup          One-time setup page: paste your Instagram token, get your private Claude link
 *   POST     /mcp/<secret>   MCP server (add this URL in Claude as a custom connector)
 *   GET      /u/<ticket>     Upload page: the user picks a photo/video in the browser (no curl needed)
 *   POST     /u/<ticket>     One-time file upload (from the media_upload tool); ?part=&parts=&size= for videos over 25 MB
 *   GET      /m/<key>        Public media host so Instagram can fetch your images/videos
 *   GET      /               Health check
 */

const GRAPH = 'https://graph.instagram.com';     // tokens starting with IG (Instagram login)
const FB_GRAPH = 'https://graph.facebook.com';   // tokens starting with EAA (Unified / Facebook login)
const VERSION = 'v25.0';
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER = { name: 'instagram-claude-connector', version: '3.4.0' };

// ---------------------------------------------------------------- helpers
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rand = (n = 40) => [...crypto.getRandomValues(new Uint8Array(n / 2))].map((b) => b.toString(16).padStart(2, '0')).join('');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isVideo = (url) => /\.(mp4|mov)(\?|$)/i.test(url);

async function cfg(env) { return JSON.parse((await env.KV.get('cfg')) || 'null'); }

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const hostFor = (token) => (/^IG/.test(token) ? GRAPH : FB_GRAPH);
const kindOf = (token) => (/^IG/.test(token) ? 'Instagram (IG...)' : /^EA/.test(token) ? `Facebook (${String(token).slice(0, 3)}...)` : `unknown (starts with ${String(token).slice(0, 3)}...)`);

async function igRaw(token, path, { method = 'GET', params = {}, host } = {}) {
  const url = new URL(`${host || hostFor(token)}/${VERSION}/${String(path).replace(/^\//, '')}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  url.searchParams.set('access_token', token);
  const r = await fetch(url.toString(), { method });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) {
    const e = data.error || {};
    throw new Error(`Instagram API ${r.status}: ${e.message || 'unknown error'} (code ${e.code ?? '-'})`);
  }
  if (data && data.paging) { delete data.paging.next; delete data.paging.previous; } // paging URLs contain the token
  return data;
}

async function ig(env, path, opts) {
  const c = await cfg(env);
  if (!c) throw new Error('Not set up yet. Open /setup on your worker and paste your Instagram token.');
  return igRaw(c.token, path, { ...opts, host: c.host });
}
async function me(env) { return (await cfg(env)).user_id; }

async function waitReady(env, id, maxSec = 240) {
  const t0 = Date.now();
  while ((Date.now() - t0) / 1000 < maxSec) {
    const s = await ig(env, id, { params: { fields: 'status_code,status' } });
    if (s.status_code === 'FINISHED') return;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`Instagram could not process the file: ${s.status || s.status_code}`);
    await sleep(4000);
  }
  throw new Error(`Still processing after ${maxSec}s. Call ig_publish_container later with creation_id ${id}.`);
}

async function publish(env, creationId) {
  await waitReady(env, creationId);
  const p = await ig(env, `${await me(env)}/media_publish`, { method: 'POST', params: { creation_id: creationId } });
  return ig(env, p.id, { params: { fields: 'id,permalink,media_type,timestamp' } }).catch(() => ({ id: p.id }));
}

function container(job) {
  const u = job.media_urls || [];
  if (job.type === 'reel') return { media_type: 'REELS', video_url: u[0], caption: job.caption, cover_url: job.cover_url, share_to_feed: 'true' };
  if (job.type === 'image') return { image_url: u[0], caption: job.caption, alt_text: job.alt_text };
  if (job.type === 'story') return isVideo(u[0]) ? { media_type: 'STORIES', video_url: u[0] } : { media_type: 'STORIES', image_url: u[0] };
  throw new Error(`Unknown type ${job.type}`);
}
const child = (x) => (isVideo(x) ? { media_type: 'VIDEO', video_url: x, is_carousel_item: true } : { image_url: x, is_carousel_item: true });

// ---------------------------------------------------------------- media host (KV)
// Files up to 25 MB are stored as one KV value. Bigger videos (up to 300 MB, Meta's reel limit) are uploaded
// by the browser page in 20 MB parts and stored as parts; /m/<key> streams them back as one file.
const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', mp4: 'video/mp4', mov: 'video/quicktime' };
const MAX_BYTES = 25 * 1024 * 1024;
const PART_BYTES = 20 * 1024 * 1024;
const MAX_BIG_BYTES = 300 * 1024 * 1024;
const BIG_TTL = 60 * 60 * 24 * 14; // big files are kept 14 days to protect the free 1 GB KV storage
const extOf = (name) => (String(name || '').split('.').pop() || '').toLowerCase();
const mediaKey = (name) => `${Date.now().toString(36)}-${String(name).replace(/[^\w.-]/g, '_')}`;

async function mediaStore(env, base, buf, name) {
  const type = TYPES[extOf(name)];
  if (!type) throw new Error('File name must end with .jpg .jpeg .png .mp4 or .mov');
  if (buf.byteLength > MAX_BYTES) throw new Error('Files over 25 MB must be sent in parts: open the upload page in a browser (it does this automatically).');
  const key = mediaKey(name);
  await env.KV.put(`media:${key}`, buf, { metadata: { type }, expirationTtl: 60 * 60 * 24 * 30 });
  return { url: `${base}/m/${key}`, bytes: buf.byteLength, type, expires_in_days: 30 };
}

async function uploadTicket(env, base, name) {
  const type = TYPES[extOf(name)];
  if (!type) throw new Error('File name must end with .jpg .jpeg .png .mp4 or .mov');
  const tk = rand(40);
  await env.KV.put(`uptk:${tk}`, JSON.stringify({ name }), { expirationTtl: 3600 });
  return { ticket: tk, upload_page_for_user: `${base}/u/${tk}`, upload_url: `${base}/u/${tk}`, method: 'POST', content_type: type, single_use: true, expires_in_minutes: 60,
    max_mb: type.startsWith('video/') ? 300 : 25,
    how: `EITHER give the user upload_page_for_user to open in their browser, pick the file and click Upload (videos over 25 MB, up to 300 MB, are sent in parts automatically), then call media_upload_result with this ticket to get the public URL; OR, if you can run commands and the file is 25 MB or less: curl -sS -X POST -H "Content-Type: ${type}" --data-binary @<local file> "${base}/u/${tk}"  -> returns {"url": "<public link>"}. For a bigger file with curl: split it into 20 MB parts (split -b 20m) and POST each part in order to "${base}/u/${tk}?part=<0-based index>&parts=<count>&size=<total bytes>"; the last part returns {"url": ...}.` };
}

// One 20 MB part of a big video. The ticket stays valid until the last part arrives.
async function uploadPart(request, env, base, tk, rec, q) {
  const part = Number(q.get('part')), parts = Number(q.get('parts')), size = Number(q.get('size'));
  const type = TYPES[extOf(rec.name)];
  if (!type || !type.startsWith('video/')) return json({ error: 'Only .mp4 or .mov videos can be sent in parts. Images must be 25 MB or less.' }, 400);
  if (![part, parts, size].every(Number.isInteger) || size <= MAX_BYTES || size > MAX_BIG_BYTES)
    return json({ error: `Videos sent in parts must be over 25 MB and at most ${MAX_BIG_BYTES / 1048576} MB (Instagram's reel limit). Compress the video or give Claude a public link.` }, 400);
  if (parts !== Math.ceil(size / PART_BYTES) || part < 0 || part >= parts) return json({ error: 'Wrong part numbers. Start the upload again.' }, 400);
  const buf = await request.arrayBuffer();
  const want = part < parts - 1 ? PART_BYTES : size - PART_BYTES * (parts - 1);
  if (buf.byteLength !== want) return json({ error: `Part ${part + 1} should be ${want} bytes but ${buf.byteLength} arrived. Try again.` }, 400);
  let prog = JSON.parse((await env.KV.get(`upprog:${tk}`)) || 'null');
  if (prog && (prog.parts !== parts || prog.size !== size)) return json({ error: 'A different file was already being uploaded on this link. Ask Claude for a new upload link.' }, 409);
  if (!prog) prog = { key: mediaKey(rec.name), parts, size, got: [] };
  await env.KV.put(`mpart:${prog.key}:${part}`, buf, { expirationTtl: BIG_TTL });
  if (!prog.got.includes(part)) prog.got.push(part);
  if (prog.got.length < parts) {
    await env.KV.put(`upprog:${tk}`, JSON.stringify(prog), { expirationTtl: 3600 });
    await env.KV.put(`uptk:${tk}`, JSON.stringify(rec), { expirationTtl: 3600 }); // keep the link alive while parts arrive
    return json({ ok: true, received_part: part + 1, of: parts });
  }
  await env.KV.put(`mmeta:${prog.key}`, JSON.stringify({ type, size, parts }), { expirationTtl: BIG_TTL });
  const out = { url: `${base}/m/${prog.key}`, bytes: size, type, parts, expires_in_days: BIG_TTL / 86400 };
  await env.KV.put(`upres:${tk}`, JSON.stringify(out), { expirationTtl: 60 * 60 * 24 });
  await env.KV.delete(`uptk:${tk}`); await env.KV.delete(`upprog:${tk}`);
  return json(out);
}

async function uploadRoute(request, env, base, tk) {
  if (!/^[a-f0-9]{40}$/.test(tk)) return new Response('not found', { status: 404 });
  const rec = JSON.parse((await env.KV.get(`uptk:${tk}`)) || 'null');
  if (request.method === 'GET') {
    const done = JSON.parse((await env.KV.get(`upres:${tk}`)) || 'null');
    if (done) return uploadPage(null, 'Already uploaded. Go back to Claude and say: <b>uploaded</b>.');
    if (!rec) return uploadPage(null, 'This upload link has expired. Ask Claude for a new one.');
    return uploadPage(rec.name);
  }
  if (request.method !== 'POST') return new Response('GET or POST only', { status: 405 });
  if (!rec) return json({ error: 'Upload link expired or already used. Call media_upload again.' }, 404);
  const q = new URL(request.url).searchParams;
  if (q.has('part')) return uploadPart(request, env, base, tk, rec, q);
  await env.KV.delete(`uptk:${tk}`);
  try {
    const out = await mediaStore(env, base, await request.arrayBuffer(), rec.name);
    await env.KV.put(`upres:${tk}`, JSON.stringify(out), { expirationTtl: 60 * 60 * 24 });
    return json(out);
  } catch (e) { await env.KV.put(`uptk:${tk}`, JSON.stringify(rec), { expirationTtl: 3600 }); return json({ error: e.message }, 400); }
}

// Browser upload page: lets people without curl (e.g. Claude on the web or the phone app) send a local file.
const uploadPage = (name, msg) => { const vid = /\.(mp4|mov)$/i.test(name || ''); return html(`<h1>Upload for Instagram</h1>${msg ? `<div class="card"><p>${msg}</p></div>` : `<p class="muted">Pick the ${vid ? 'video' : 'image'} Claude asked for. Max ${vid ? '300 MB (big videos are sent in parts automatically, keep this page open until it says Uploaded)' : '25 MB'}. The file gets a private-looking public link so Instagram can fetch it.</p>
<div class="card"><label for="f">Choose file</label><input id="f" type="file" accept="${vid ? 'video/mp4,video/quicktime' : 'image/jpeg,image/png'}">
<button id="b" type="button">Upload</button><p id="s" class="muted"></p></div>
<script>
const MB=1024*1024,ONE=25*MB,PART=20*MB,MAX=${vid ? 300 : 25}*MB;
const b=document.getElementById('b'),s=document.getElementById('s');
const fail=(m)=>{s.textContent='Upload failed: '+m;b.disabled=false};
const send=async(url,body,type)=>{for(let t=1;;t++){try{const r=await fetch(url,{method:'POST',headers:{'content-type':type},body});const d=await r.json();
if(!r.ok||d.error){if(r.status>=500&&t<3)continue;throw new Error(d.error||r.status)}return d}catch(e){if(t>=3||/should be|Wrong part|different file|must be/.test(e.message))throw e}}};
b.onclick=async()=>{const f=document.getElementById('f').files[0];if(!f){s.textContent='Choose a file first.';return}
if(f.size>MAX){s.textContent='This file is over '+(MAX/MB)+' MB. Compress it, or give Claude a public link to it.';return}
const type=f.type||'application/octet-stream';b.disabled=true;
try{if(f.size<=ONE){s.textContent='Uploading...';await send(location.pathname,f,type)}
else{const n=Math.ceil(f.size/PART);for(let i=0;i<n;i++){s.textContent='Uploading part '+(i+1)+' of '+n+' ('+Math.round(i/n*100)+'%)... keep this page open.';
await send(location.pathname+'?part='+i+'&parts='+n+'&size='+f.size,f.slice(i*PART,Math.min((i+1)*PART,f.size)),'application/octet-stream')}}
s.innerHTML='<span class="ok">Uploaded.</span> Go back to Claude and say: <b>uploaded</b>.';}catch(e){fail(e.message)}};
</script>`}`); };

async function mediaGet(request, env, key) {
  const meta = JSON.parse((await env.KV.get(`mmeta:${key}`)) || 'null');
  if (meta) return bigMediaGet(request, env, key, meta);
  const { value, metadata } = await env.KV.getWithMetadata(`media:${key}`, { type: 'arrayBuffer' });
  if (!value) return new Response('not found', { status: 404 });
  return new Response(request.method === 'HEAD' ? null : value, { headers: { 'content-type': (metadata && metadata.type) || 'application/octet-stream', 'cache-control': 'public, max-age=86400' } });
}

// Streams a file stored in 20 MB parts as one file. Supports HEAD and byte ranges (some fetchers ask for ranges).
async function bigMediaGet(request, env, key, meta) {
  let start = 0, end = meta.size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), meta.size - 1); }
    else start = Math.max(0, meta.size - Number(m[2]));
    if (start > end || start >= meta.size) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${meta.size}` } });
    status = 206;
  }
  const len = end - start + 1;
  const headers = { 'content-type': meta.type, 'content-length': String(len), 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=86400' };
  if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${meta.size}`;
  if (request.method === 'HEAD') return new Response(null, { status, headers });
  let i = Math.floor(start / PART_BYTES), pos = start;
  const src = new ReadableStream({
    async pull(ctrl) {
      if (pos > end) { ctrl.close(); return; }
      const buf = await env.KV.get(`mpart:${key}:${i}`, { type: 'arrayBuffer' });
      if (!buf) { ctrl.error(new Error(`part ${i} missing`)); return; }
      const base0 = i * PART_BYTES, from = pos - base0, to = Math.min(end - base0 + 1, buf.byteLength);
      ctrl.enqueue(new Uint8Array(buf, from, to - from)); pos = base0 + to; i++;
    },
  });
  if (typeof FixedLengthStream === 'function') { // Cloudflare: send a real Content-Length instead of chunked encoding
    const f = new FixedLengthStream(len); src.pipeTo(f.writable).catch(() => {}); return new Response(f.readable, { status, headers });
  }
  return new Response(src, { status, headers });
}

// ---------------------------------------------------------------- scheduler (cron every 5 minutes)
const PREP_MIN = 20, MISSED_HOURS = 6;
const TZ = (env) => (Number.isFinite(Number(env.TZ_OFFSET_MINUTES)) && env.TZ_OFFSET_MINUTES !== undefined && env.TZ_OFFSET_MINUTES !== '' ? Number(env.TZ_OFFSET_MINUTES) : 330); // default India time

function parseWhen(env, v) {
  if (!v) throw new Error('publish_at is required, e.g. 2026-12-01T20:30');
  let s = String(v).trim().replace(' ', 'T');
  if (!/[zZ]|[+-]\d\d:?\d\d$/.test(s)) {
    const o = TZ(env), a = Math.abs(o);
    s += `${o < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
  }
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error(`Cannot read publish_at "${v}"`);
  return t;
}
const local = (env, ms) => new Date(ms + TZ(env) * 60e3).toISOString().replace('T', ' ').slice(0, 16);
const pub = (env, j) => ({ id: j.id, type: j.type, publish_at_local: local(env, j.publish_at), state: j.state, permalink: j.permalink, error: j.error,
  caption_start: (j.caption || '').slice(0, 80), first_comment: j.first_comment ? (j.first_comment_id ? 'posted' : j.first_comment_error ? `failed: ${j.first_comment_error}` : 'pending') : 'none' });

async function schedList(env) {
  const l = await env.KV.list({ prefix: 'sched:', limit: 1000 });
  const jobs = await Promise.all(l.keys.map(async (k) => JSON.parse((await env.KV.get(k.name)) || 'null')));
  return jobs.filter(Boolean).sort((a, b) => a.publish_at - b.publish_at);
}
async function schedSave(env, job) {
  const done = ['done', 'error', 'cancelled'].includes(job.state);
  await env.KV.put(`sched:${job.id}`, JSON.stringify(job), done ? { expirationTtl: 60 * 60 * 24 * 14 } : {});
}

async function schedulePost(env, a) {
  const type = String(a.type || '').toLowerCase();
  if (!['reel', 'image', 'carousel', 'story'].includes(type)) throw new Error('type must be reel, image, carousel or story');
  const media_urls = a.media_urls || [];
  if (!media_urls.length) throw new Error('media_urls required (public links, e.g. from media_upload)');
  if (type === 'carousel' && (media_urls.length < 2 || media_urls.length > 20)) throw new Error('A carousel needs 2 to 20 media_urls');
  if (type === 'story' && a.first_comment) throw new Error('Stories cannot have comments; remove first_comment');
  const at = parseWhen(env, a.publish_at);
  if (at < Date.now() - 60e3) throw new Error(`publish_at ${local(env, at)} is in the past`);
  if (at > Date.now() + 60 * 864e5) throw new Error('publish_at must be within 60 days (the Instagram token lasts 60 days between refreshes)');
  const job = { id: `${at.toString(36)}-${rand(6)}`, type, media_urls, cover_url: a.cover_url, alt_text: a.alt_text, caption: a.caption || '',
    first_comment: a.first_comment ? String(a.first_comment).slice(0, 2200) : undefined, publish_at: at, state: 'queued', tries: 0 };
  await schedSave(env, job);
  return { scheduled: true, ...pub(env, job), note: 'Your worker publishes it by itself (checks every 5 minutes). Claude does not need to be open.' };
}

async function stepJob(env, job, now) {
  const uid = await me(env);
  const status = async (id) => (await ig(env, id, { params: { fields: 'status_code' } })).status_code;
  try {
    if (!job.media_id) {
      if (!job.container && !job.children) {
        if (job.type === 'carousel') { job.children = []; for (const x of job.media_urls) job.children.push((await ig(env, `${uid}/media`, { method: 'POST', params: child(x) })).id); }
        else job.container = (await ig(env, `${uid}/media`, { method: 'POST', params: container(job) })).id;
        job.state = 'processing';
      }
      if (job.children && !job.container) {
        const st = []; for (const k of job.children) st.push(await status(k));
        if (st.some((s) => s === 'ERROR' || s === 'EXPIRED')) throw new Error(`FAILED: a carousel item could not be processed (${st.join(',')})`);
        if (st.every((s) => s === 'FINISHED')) job.container = (await ig(env, `${uid}/media`, { method: 'POST', params: { media_type: 'CAROUSEL', children: job.children.join(','), caption: job.caption } })).id;
      }
      if (job.container && now >= job.publish_at) {
        const s = await status(job.container);
        if (s === 'ERROR' || s === 'EXPIRED') throw new Error(`FAILED: Instagram could not process the file (${s})`);
        if (s === 'FINISHED') {
          const p = await ig(env, `${uid}/media_publish`, { method: 'POST', params: { creation_id: job.container } });
          job.media_id = p.id;
          job.permalink = (await ig(env, p.id, { params: { fields: 'permalink' } }).catch(() => ({}))).permalink;
        }
      }
    }
    if (job.media_id && job.first_comment && !job.first_comment_id && !job.first_comment_error) {
      try { job.first_comment_id = (await ig(env, `${job.media_id}/comments`, { method: 'POST', params: { message: job.first_comment } })).id; }
      catch (e) { job.fc_tries = (job.fc_tries || 0) + 1; if (job.fc_tries >= 3) job.first_comment_error = e.message; }
    }
  } catch (e) {
    job.tries = (job.tries || 0) + 1;
    if (job.tries >= 3 || /^FAILED/.test(e.message)) job.error = e.message; else job.last_error = e.message;
  }
  if (job.error) job.state = 'error';
  else if (job.media_id && (!job.first_comment || job.first_comment_id || job.first_comment_error)) job.state = 'done';
  else if (now > job.publish_at + MISSED_HOURS * 3600e3) { job.state = 'error'; job.error = 'Missed: Instagram never finished processing the file'; }
  await schedSave(env, job);
}

async function runScheduler(env, now = Date.now()) {
  if (!(await cfg(env))) return [];
  const due = (await schedList(env)).filter((j) => ['queued', 'processing'].includes(j.state) && now >= j.publish_at - PREP_MIN * 60e3);
  const out = [];
  for (const j of due.slice(0, 3)) { await stepJob(env, j, now); out.push(pub(env, j)); }
  return out;
}

async function refreshToken(env, force = false) {
  const c = await cfg(env);
  if (!c) return { skipped: 'not set up' };
  if (c.host === FB_GRAPH) return { skipped: 'Facebook (EAA) token from Unified login: system-user tokens do not expire, nothing to refresh' };
  if (!force && Date.now() - (c.refreshed_at || c.setup_at || 0) < 7 * 864e5) return { skipped: 'refreshed within 7 days' };
  const r = await fetch(`${GRAPH}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(c.token)}`);
  const d = await r.json().catch(() => ({}));
  if (!d.access_token) throw new Error(`Token refresh failed: ${(d.error && d.error.message) || 'unknown error'}`);
  await env.KV.put('cfg', JSON.stringify({ ...c, token: d.access_token, refreshed_at: Date.now() }));
  return { refreshed: true, expires_in_days: Math.round((d.expires_in || 0) / 86400) };
}

// ---------------------------------------------------------------- MCP tools
const S = (props, required = []) => ({ type: 'object', properties: props, required });
const str = (d) => ({ type: 'string', description: d });
const num = (d) => ({ type: 'number', description: d });
const arr = (d) => ({ type: 'array', items: { type: 'string' }, description: d });

const TOOLS = [
  { name: 'ig_profile', description: 'Your account: username, followers, following, post count, bio.', inputSchema: S({}),
    run: async (env) => {
      const c = await cfg(env);
      if (c && c.host === FB_GRAPH) return ig(env, c.user_id, { params: { fields: 'id,username,name,followers_count,follows_count,media_count,biography,website' } });
      return ig(env, 'me', { params: { fields: 'user_id,username,name,account_type,followers_count,follows_count,media_count,biography,website' } });
    } },

  { name: 'ig_media_list', description: 'Your recent posts, reels and carousels with caption, type, link, likes, comments and time. Page with "after".',
    inputSchema: S({ limit: num('Max 50, default 25'), after: str('Paging cursor') }),
    run: async (env, a) => ig(env, `${await me(env)}/media`, { params: { fields: 'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count', limit: Math.min(a.limit || 25, 50), after: a.after } }) },

  { name: 'ig_media_insights', description: 'Insights for one post or reel. Default metrics: reach,views,saved,shares,likes,comments,total_interactions. Reels also accept ig_reels_avg_watch_time. If a metric is not supported for that post type, retry with fewer.',
    inputSchema: S({ media_id: str('Media id from ig_media_list'), metrics: str('Comma-separated metrics (optional)') }, ['media_id']),
    run: (env, a) => ig(env, `${a.media_id}/insights`, { params: { metric: a.metrics || 'reach,views,saved,shares,likes,comments,total_interactions' } }) },

  { name: 'ig_account_insights', description: 'Account insights for a date range (max 30 days). Metrics e.g. reach,views,accounts_engaged,total_interactions,follows_and_unfollows,profile_links_taps.',
    inputSchema: S({ metrics: str('Comma-separated metrics'), since: str('Start date YYYY-MM-DD'), until: str('End date YYYY-MM-DD'), breakdown: str('Optional, e.g. media_product_type or follow_type') }, ['metrics']),
    run: async (env, a) => {
      const ts = (d) => (d ? Math.floor(Date.parse(d) / 1000) : undefined);
      return ig(env, `${await me(env)}/insights`, { params: { metric: a.metrics, period: 'day', metric_type: 'total_value', since: ts(a.since), until: ts(a.until), breakdown: a.breakdown } });
    } },

  { name: 'ig_audience', description: 'Follower demographics. breakdown: city, country, age or gender.',
    inputSchema: S({ breakdown: str('city | country | age | gender') }, ['breakdown']),
    run: async (env, a) => ig(env, `${await me(env)}/insights`, { params: { metric: 'follower_demographics', period: 'lifetime', metric_type: 'total_value', breakdown: a.breakdown, timeframe: 'this_month' } }) },

  { name: 'ig_comments', description: 'Comments on one post or reel, with replies.', inputSchema: S({ media_id: str('Media id'), limit: num('Default 50') }, ['media_id']),
    run: (env, a) => ig(env, `${a.media_id}/comments`, { params: { fields: 'id,text,username,timestamp,like_count,replies{id,text,username,timestamp}', limit: a.limit || 50 } }) },

  { name: 'ig_reply_comment', description: 'Post a public reply to a comment. Ask the user to confirm the text first.', inputSchema: S({ comment_id: str('Comment id'), message: str('Reply text') }, ['comment_id', 'message']),
    run: (env, a) => ig(env, `${a.comment_id}/replies`, { method: 'POST', params: { message: a.message } }) },

  { name: 'ig_comment', description: 'Post a new top-level comment from your account on your own post (e.g. a first comment). Ask the user to confirm the text first.',
    inputSchema: S({ media_id: str('Media id'), message: str('Comment text') }, ['media_id', 'message']),
    run: (env, a) => ig(env, `${a.media_id}/comments`, { method: 'POST', params: { message: a.message } }) },

  { name: 'media_upload', description: 'Instagram can only post files from a public link. Use this when the user has a photo or video on their device (or attached in chat). Returns upload_page_for_user: give that link to the user, they open it, pick the file and click Upload; then call media_upload_result with the ticket to get the public URL. If you can run shell commands you may instead upload with curl as shown in "how". Valid 1 hour. Images up to 25 MB; videos up to 300 MB (the upload page sends big videos in parts by itself). Files up to 25 MB are kept 30 days, bigger videos 14 days. A public https link the user already has (e.g. their website image) can be used directly without this.',
    inputSchema: S({ name: str('File name with extension, e.g. reel.mp4 or slide_01.jpg') }, ['name']),
    run: (env, a, ctx) => uploadTicket(env, ctx.base, a.name) },

  { name: 'media_upload_result', description: 'After the user uploaded a file on the upload page from media_upload, get its public URL (for schedule_post or ig_publish_now).',
    inputSchema: S({ ticket: str('The ticket returned by media_upload') }, ['ticket']),
    run: async (env, a) => {
      const r = JSON.parse((await env.KV.get(`upres:${String(a.ticket).trim()}`)) || 'null');
      if (r) return r;
      if (await env.KV.get(`uptk:${String(a.ticket).trim()}`)) throw new Error('Not uploaded yet. Ask the user to open the upload page, pick the file and click Upload, then try again.');
      throw new Error('Unknown or expired ticket. Call media_upload again.');
    } },

  { name: 'schedule_post', description: 'Schedule a reel, image, carousel or story. The worker publishes it by itself at that time. media_urls must be public links (use media_upload for local files). publish_at like 2026-12-01T20:30 is read in the account time zone (India time unless TZ_OFFSET_MINUTES is set). Always confirm caption and time with the user first.',
    inputSchema: S({ type: str('reel | image | carousel | story'), media_urls: arr('Public media URLs in order'), caption: str('Caption'), publish_at: str('When, e.g. 2026-12-01T20:30'),
      cover_url: str('Reel cover image (public JPEG)'), alt_text: str('Image alt text'), first_comment: str('Optional first comment, posted right after the post goes live') }, ['type', 'media_urls', 'publish_at']),
    run: (env, a) => schedulePost(env, a) },

  { name: 'list_scheduled', description: 'Scheduled posts: upcoming, processing, and finished in the last 14 days, with status, links and errors.', inputSchema: S({}),
    run: async (env) => (await schedList(env)).map((j) => pub(env, j)) },

  { name: 'cancel_scheduled', description: 'Cancel a scheduled post by id, before it is published.', inputSchema: S({ id: str('Job id from schedule_post or list_scheduled') }, ['id']),
    run: async (env, a) => {
      const j = JSON.parse((await env.KV.get(`sched:${a.id}`)) || 'null');
      if (!j) throw new Error('No scheduled post with that id');
      if (j.media_id) throw new Error('Already published. Delete it in the Instagram app instead.');
      j.state = 'cancelled'; await schedSave(env, j); return pub(env, j);
    } },

  { name: 'ig_publish_now', description: 'Publish a reel, image, carousel or story immediately. media_urls must be public links. Always confirm with the user first: this goes live on their account.',
    inputSchema: S({ type: str('reel | image | carousel | story'), media_urls: arr('Public media URLs in order'), caption: str('Caption'), cover_url: str('Reel cover image (public JPEG)'), alt_text: str('Image alt text') }, ['type', 'media_urls']),
    run: async (env, a) => {
      const uid = await me(env), type = String(a.type || '').toLowerCase(), u = a.media_urls || [];
      if (!u.length) throw new Error('media_urls required');
      if (type === 'carousel') {
        if (u.length < 2 || u.length > 20) throw new Error('A carousel needs 2 to 20 media_urls');
        const kids = []; for (const x of u) kids.push((await ig(env, `${uid}/media`, { method: 'POST', params: child(x) })).id);
        for (const k of kids) await waitReady(env, k, 180);
        return publish(env, (await ig(env, `${uid}/media`, { method: 'POST', params: { media_type: 'CAROUSEL', children: kids.join(','), caption: a.caption } })).id);
      }
      return publish(env, (await ig(env, `${uid}/media`, { method: 'POST', params: container({ ...a, type, media_urls: u }) })).id);
    } },

  { name: 'ig_publish_container', description: 'Finish publishing a file that was still processing earlier (creation_id from the error message).', inputSchema: S({ creation_id: str('Container id') }, ['creation_id']),
    run: (env, a) => publish(env, a.creation_id) },

  { name: 'connector_status', description: 'Health check: connected account, when the token was last refreshed, how many posts are scheduled, last scheduler error.', inputSchema: S({}),
    run: async (env) => {
      const c = await cfg(env);
      return { connected_account: c && `@${c.username}`, token_type: c && kindOf(c.token), setup_at: c && new Date(c.setup_at).toISOString(), token_refreshed_at: c && c.refreshed_at ? new Date(c.refreshed_at).toISOString() : 'not yet (auto-refresh runs weekly)',
        scheduled_waiting: (await schedList(env)).filter((j) => ['queued', 'processing'].includes(j.state)).length, last_error: await env.KV.get('last_error'), version: SERVER.version };
    } },
];

// ---------------------------------------------------------------- MCP JSON-RPC (Streamable HTTP, JSON responses)
async function mcpOne(msg, env, ctx) {
  const { id, method, params = {} } = msg || {};
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  if (id === undefined || id === null) return null; // notification
  if (method === 'initialize') {
    const pv = PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0];
    return ok({ protocolVersion: pv, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER,
      instructions: 'Tools for the user\'s own Instagram professional account. To post a local file: media_upload -> upload it with curl -> schedule_post (or ig_publish_now). Always confirm captions, replies and publish times with the user before anything goes live. Story stickers (poll, link, question) cannot be added through the API.' });
  }
  if (method === 'ping') return ok({});
  if (method === 'tools/list') return ok({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
  if (method === 'tools/call') {
    const t = TOOLS.find((x) => x.name === params.name);
    if (!t) return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool ${params.name}` } };
    try { return ok({ content: [{ type: 'text', text: JSON.stringify(await t.run(env, params.arguments || {}, ctx), null, 2) }] }); }
    catch (e) { return ok({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true }); }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

async function mcp(request, env, base) {
  if (request.method === 'DELETE') return new Response(null, { status: 204 });
  if (request.method !== 'POST') return new Response('Use POST', { status: 405, headers: { allow: 'POST' } });
  let body;
  try { body = await request.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
  const ctx = { base };
  if (Array.isArray(body)) { const res = (await Promise.all(body.map((m) => mcpOne(m, env, ctx)))).filter(Boolean); return res.length ? json(res) : new Response(null, { status: 202 }); }
  const res = await mcpOne(body, env, ctx);
  return res ? json(res) : new Response(null, { status: 202 });
}

// ---------------------------------------------------------------- setup page
const html = (body) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Instagram + Claude setup</title>
<style>*{box-sizing:border-box}body{font:17px/1.55 system-ui,-apple-system,Segoe UI,sans-serif;max-width:640px;margin:0 auto;padding:32px 18px 60px;color:#16181d;background:#f6f7f9}
h1{font-size:28px;margin:0 0 6px}.card{background:#fff;border:1px solid #e3e6ea;border-radius:14px;padding:22px;margin-top:18px}
label{font-weight:600;display:block;margin-bottom:8px}textarea,input{width:100%;font:15px ui-monospace,Menlo,monospace;padding:12px;border:1px solid #c9ced6;border-radius:10px;background:#fff}
button{font:600 17px system-ui;background:#111;color:#fff;border:0;border-radius:10px;padding:13px 20px;margin-top:14px;cursor:pointer;width:100%}
.ok{color:#0a7a3d;font-weight:700}.err{background:#fdecec;border:1px solid #f3b4b4;color:#8a1c1c;border-radius:10px;padding:12px;margin-top:14px}
.muted{color:#5b6472;font-size:15px}.copy{display:flex;gap:8px;margin-top:8px}.copy input{flex:1}.copy button{width:auto;margin:0;padding:0 16px}ol{padding-left:20px}li{margin:6px 0}
@media(prefers-color-scheme:dark){body{background:#0f1115;color:#e9ebef}.card{background:#171a20;border-color:#272c35}textarea,input{background:#0f1115;color:#e9ebef;border-color:#333a45}button{background:#fff;color:#111}.muted{color:#9aa3b2}.err{background:#3a1616;border-color:#6b2a2a;color:#ffc9c9}.ok{color:#4ade80}}</style></head><body>${body}</body></html>`,
  { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });

const setupForm = (error) => html(`<h1>Connect Instagram to Claude</h1><p class="muted">Step 3 of 4. This page is on your own Cloudflare account. Your token is saved only in your own worker's storage.</p>
<div class="card"><form method="post" action="/setup" autocomplete="off">
<label for="t">Paste your Instagram access token</label>
<textarea id="t" name="token" rows="4" required placeholder="IGAA... or EAA..." spellcheck="false"></textarea>
<label for="i" style="margin-top:14px">Instagram account ID <span class="muted" style="font-weight:400">(only needed if asked)</span></label>
<input id="i" name="ig_id" inputmode="numeric" placeholder="1784..." autocomplete="off">
<p class="muted">From Meta for Developers: your app &rarr; Use cases &rarr; Instagram API &rarr; API setup &rarr; step 2 Generate access tokens &rarr; Generate token. Tokens starting with IGAA or EAA both work.</p>
${error ? `<div class="err">${esc(error)}</div>` : ''}
<button type="submit">Connect</button></form></div>`);

const setupDone = (base, c) => html(`<h1><span class="ok">Connected</span> to @${esc(c.username)}</h1><p class="muted">Step 4 of 4. Copy your private link now. For safety it is shown only on this page, only this once.</p>
<div class="card"><label>Your private Claude link</label>
<div class="copy"><input id="u" readonly value="${esc(base)}/mcp/${esc(c.mcp)}" onclick="this.select()"><button type="button" onclick="navigator.clipboard.writeText(document.getElementById('u').value);this.textContent='Copied'">Copy</button></div>
<ol><li>Open Claude &rarr; Settings &rarr; Connectors &rarr; Add custom connector.</li><li>Name it <b>Instagram</b>, paste the link, and click Add.</li><li>In a new chat, ask: <i>"Show my last 5 Instagram posts and which one did best."</i></li></ol>
<p class="muted">Treat this link like a password: anyone who has it can post to your account. If it ever leaks, delete the <b>cfg</b> key in your worker's KV storage and run setup again.</p></div>`);

const setupLocked = (c) => html(`<h1>Already set up</h1><div class="card"><p>This connector is linked to <b>@${esc(c.username)}</b>. For safety the private link is not shown again.</p>
<p class="muted">Lost the link, or want to connect a different account? In Cloudflare: Storage &amp; Databases &rarr; KV &rarr; this worker's namespace &rarr; delete the key <b>cfg</b>, then reload this page.</p></div>`);

// Find the Instagram professional account behind a token.
// IG... tokens: graph.instagram.com/me. EAA... tokens (Meta's newer Unified login): graph.facebook.com,
// via the Facebook Page link, else via the token's own granted Instagram account ids.
async function whoAmI(token, igId) {
  if (/^IG/.test(token)) {
    const w = await igRaw(token, 'me', { host: GRAPH, params: { fields: 'user_id,username,account_type' } });
    return { host: GRAPH, user_id: w.user_id || w.id, username: w.username };
  }
  const H = { host: FB_GRAPH };
  const found = (a) => ({ host: FB_GRAPH, user_id: String(a.id), username: a.username });
  const tryGet = async (path, params) => { try { return await igRaw(token, path, { ...H, params }); } catch { return null; } };
  // 0. The user typed the Instagram account id shown in the Meta app (most reliable for system-user tokens).
  if (igId) {
    const a = await igRaw(token, igId, { ...H, params: { fields: 'id,username' } });
    if (a.username) return found(a);
  }
  // 1. Token tied straight to the Instagram account.
  const meIg = await tryGet('me', { fields: 'id,username' });
  if (meIg && meIg.username) return found(meIg);
  // 2. Facebook Page -> linked Instagram account.
  const pages = await tryGet('me/accounts', { fields: 'instagram_business_account{id,username}', limit: 100 });
  for (const pg of (pages && pages.data) || []) if (pg.instagram_business_account) return found(pg.instagram_business_account);
  // 3. Instagram account ids granted to this token.
  const ids = [];
  const dbg = await tryGet('debug_token', { input_token: token });
  for (const g of (dbg && dbg.data && dbg.data.granular_scopes) || []) if (/^instagram_/.test(g.scope)) for (const id of g.target_ids || []) if (!ids.includes(id)) ids.push(id);
  // 4. Business portfolio -> its Instagram accounts.
  const biz = await tryGet('me/businesses', { fields: 'id', limit: 25 });
  for (const b of (biz && biz.data) || []) for (const edge of ['owned_instagram_accounts', 'instagram_accounts']) {
    const l = await tryGet(`${b.id}/${edge}`, { fields: 'id,username', limit: 25 });
    for (const a of (l && l.data) || []) if (a.username) return found(a); else if (a.id && !ids.includes(a.id)) ids.push(a.id);
  }
  for (const id of ids) { const a = await tryGet(id, { fields: 'id,username' }); if (a && a.username) return found(a); }
  await igRaw(token, 'me', { ...H, params: { fields: 'id' } }); // surfaces Meta's own error if the token itself is bad
  throw new Error('The token works, but the connector could not find your Instagram account by itself. Paste your Instagram account ID in the second box: it is the long number under your username in the Meta app, step 2 (it starts with 1784).');
}

async function setup(request, env, base) {
  const c = await cfg(env);
  if (c) return setupLocked(c);
  if (request.method !== 'POST') return setupForm();
  const form = await request.formData().catch(() => null);
  const token = String((form && form.get('token')) || '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9_\-.|]{40,1200}$/.test(token)) return setupForm('That does not look like an Instagram access token. Copy the whole token (it starts with IGAA or EA) and try again.');
  let who;
  const igId = String((form && form.get('ig_id')) || '').replace(/\D/g, '') || undefined;
  try { who = await whoAmI(token, igId); }
  catch (e) { return setupForm(`Instagram did not accept this token (type detected: ${kindOf(token)}): ${e.message}`); }
  if (await cfg(env)) return setupLocked(await cfg(env)); // someone finished setup while we were checking
  const saved = { token, host: who.host, user_id: String(who.user_id), username: who.username, mcp: rand(48), setup_at: Date.now() };
  await env.KV.put('cfg', JSON.stringify(saved));
  return setupDone(base, saved);
}

// ---------------------------------------------------------------- entry
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const base = `${url.protocol}//${url.host}`;
    const p = url.pathname.replace(/\/+$/, '') || '/';
    if (!env.KV) return new Response('KV binding missing: redeploy with the Deploy to Cloudflare button so storage is created.', { status: 500 });
    if (p === '/setup') return setup(request, env, base);
    if (p.startsWith('/mcp/')) {
      const c = await cfg(env);
      if (!c || !safeEqual(p.slice(5), c.mcp)) return new Response('not found', { status: 404 });
      return mcp(request, env, base);
    }
    if (p.startsWith('/u/')) return uploadRoute(request, env, base, p.slice(3));
    if (p.startsWith('/m/')) return mediaGet(request, env, p.slice(3));
    if (p === '/') { const c = await cfg(env); return c ? json({ ok: true, service: SERVER.name, version: SERVER.version }) : Response.redirect(`${base}/setup`, 302); }
    return new Response('not found', { status: 404 });
  },
  async scheduled(event, env, ctx) {
    const note = (e) => env.KV.put('last_error', `${new Date().toISOString()} ${e.message}`, { expirationTtl: 60 * 60 * 24 * 14 });
    ctx.waitUntil(Promise.allSettled([refreshToken(env).catch(note), runScheduler(env).catch(note)]));
  },
};

export const _internal = { TOOLS, mcpOne, parseWhen, schedulePost, runScheduler, refreshToken, setup, cfg };
