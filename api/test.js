'use strict';
const util = require('util');
const path = require('path');
const fs = require('fs');
const { createRequire } = require('module');

const PER_ENGINE_TIMEOUT = 30000;
const PER_DOWNLOAD_TIMEOUT = 30000;
const GLOBAL_BUDGET = 88000;
const RESPONSE_MARGIN = 4000;
const MIN_DOWNLOAD_BUDGET = 5000;

const clean = text => String(text)
  .replace(/https?:\/\/[^\s"'<>]*googlevideo\.com[^\s"'<>]*/g, '[media-url]')
  .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]');

const videoId = text => String(text || '').match(
  /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:[^\s#]*&)?v=|shorts\/|live\/|embed\/))([\w-]{11})/i
)?.[1];

function inspectError(err, max = 2000) {
  if (!err) return 'Unknown error (falsy)';
  const lines = [];
  lines.push(`type: ${err.name || typeof err}`);
  lines.push(`message: ${err.message || String(err)}`);
  if (err.code) lines.push(`code: ${err.code}`);
  if (err.errno) lines.push(`errno: ${err.errno}`);
  if (err.syscall) lines.push(`syscall: ${err.syscall}`);
  if (err.path) lines.push(`path: ${err.path}`);
  if (err.cause) lines.push(`cause: ${err.cause?.message || inspectError(err.cause, 500)}`);
  const stack = String(err.stack || '');
  if (stack) {
    const trimmed = stack.split('\n').slice(1, 16).join('\n');
    if (trimmed) lines.push(`stack:\n${trimmed}`);
  }
  const extra = {};
  for (const k of Object.keys(err)) {
    if (!['name', 'message', 'stack', 'cause', 'code', 'errno', 'syscall', 'path'].includes(k)) {
      try { extra[k] = err[k]; } catch {}
    }
  }
  if (Object.keys(extra).length) {
    try { lines.push('extra: ' + util.inspect(extra, { depth: 4, breakLength: 140 }).slice(0, 900)); } catch {}
  }
  let text = clean(lines.join('\n'));
  if (text.length > max) text = text.slice(0, max) + '\n…[truncated]';
  return text;
}

const MODULE_PATHS = [
  process.cwd(),
  __dirname,
  path.join(process.cwd(), 'node_modules'),
  path.join(__dirname, '..', 'node_modules'),
  path.join(__dirname, '..'),
];

function resolveModule(name) {
  try {
    const p = require.resolve(name, { paths: MODULE_PATHS });
    return { ok: true, path: p };
  } catch (error) {
    return { ok: false, error };
  }
}

function readPackageDeps() {
  const pkgPath = path.join(process.cwd(), 'package.json');
  try {
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const pkg = JSON.parse(raw);
    return {
      ok: true,
      path: pkgPath,
      deps: { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) },
    };
  } catch (error) {
    return { ok: false, path: pkgPath, error, deps: {} };
  }
}

function withTimeout(promise, ms, label, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { onTimeout?.(); } catch {}
      reject(Object.assign(new Error(`${label} — TIMEOUT after ${ms}ms`), { code: 'ETIMEDOUT', timeout_ms: ms, label }));
    }, ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

async function loadModule(name) {
  try {
    return require(name);
  } catch (e) {
    if (e.code === 'ERR_REQUIRE_ESM' || e.code === 'ERR_REQUIRE_ASYNC_MODULE' ||
        /Cannot use import|is an ES module|require\(\) of ES Module/i.test(e.message || '')) {
      try {
        return await import(name);
      } catch (e2) {
        throw Object.assign(new Error(`dynamic import failed for ${name}: ${e2.message}`), { cause: e2, code: e2.code });
      }
    }
    if (/not yet fully loaded|race condition/i.test(e.message || '')) {
      await new Promise(r => setTimeout(r, 1500));
      try { return require(name); } catch (e3) { throw e3; }
    }
    throw e;
  }
}

function flattenExports(mod) {
  if (!mod) return {};
  const out = {};
  if (mod.default && typeof mod.default === 'object') Object.assign(out, mod.default);
  if (typeof mod === 'object') Object.assign(out, mod);
  return out;
}

function pickFunction(mod, names) {
  const ex = flattenExports(mod);
  for (const n of names) {
    if (typeof ex[n] === 'function') return { name: n, fn: ex[n], available: Object.keys(ex), functions: Object.keys(ex).filter(k => typeof ex[k] === 'function') };
  }
  return { name: null, fn: null, available: Object.keys(ex), functions: Object.keys(ex).filter(k => typeof ex[k] === 'function') };
}

function extractUrls(obj, out = [], depth = 0, seen = new WeakSet()) {
  if (depth > 8 || obj == null) return out;
  if (typeof obj === 'string') {
    if (/^https?:\/\//i.test(obj)) out.push(obj);
    return out;
  }
  if (typeof obj !== 'object') return out;
  if (seen.has(obj)) return out;
  seen.add(obj);
  if (Array.isArray(obj)) {
    for (const v of obj) extractUrls(v, out, depth + 1, seen);
    return out;
  }
  for (const v of Object.values(obj)) extractUrls(v, out, depth + 1, seen);
  return out;
}

function pickMediaUrl(urls) {
  if (!urls || !urls.length) return null;
  const score = u => {
    let s = 0;
    if (/googlevideo\.com/i.test(u)) s += 100;
    if (/mime=audio/i.test(u)) s += 20;
    if (/\.(m4a|mp3|webm|opus|aac)(\?|$)/i.test(u)) s += 30;
    if (/\.(mp4)(\?|$)/i.test(u)) s += 5;
    if (/expire=|sig=/.test(u)) s += 10;
    return s;
  };
  return urls.slice().sort((a, b) => score(b) - score(a))[0];
}

async function consumeBytes(input, signal) {
  if (!input) throw new Error('download returned no stream/url (falsy)');
  let stream = input;

  if (typeof stream === 'string') {
    if (!/^https?:\/\//i.test(stream)) throw new Error(`download returned non-URL string: ${stream.slice(0, 140)}`);
    const res = await fetch(stream, {
      signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Range': 'bytes=0-',
      },
    });
    if (!res.ok && res.status !== 206) {
      const body = await res.text().catch(() => '');
      throw Object.assign(new Error(`fetch media URL failed: HTTP ${res.status} ${res.statusText}; body head: ${body.slice(0, 220)}`), { status: res.status });
    }
    stream = res.body;
  }

  if (stream && typeof stream.getReader === 'function') {
    let bytes = 0;
    const reader = stream.getReader();
    const onAbort = () => { try { reader.cancel(); } catch {} };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      while (true) {
        if (signal?.aborted) throw signal.reason || new Error('aborted');
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength ?? value.length ?? 0;
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return bytes;
  }

  if (stream && (typeof stream[Symbol.asyncIterator] === 'function' || typeof stream.pipe === 'function')) {
    let bytes = 0;
    const onAbort = () => { try { stream.destroy?.(signal.reason || new Error('aborted')); } catch {} };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for await (const chunk of stream) {
        if (signal?.aborted) throw signal.reason || new Error('aborted');
        bytes += chunk?.length ?? chunk?.byteLength ?? 0;
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return bytes;
  }

  throw new Error(`unsupported stream type from download: ${Object.prototype.toString.call(stream)} (typeof ${typeof stream})`);
}

async function downloadWithTimeout(engine, probed, id, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`download TIMEOUT after ${timeoutMs}ms`)), timeoutMs);
  const abortPromise = new Promise((_, reject) => {
    ac.signal.addEventListener('abort', () => reject(ac.signal.reason || new Error('aborted')), { once: true });
  });
  try {
    const stream = await Promise.race([
      Promise.resolve().then(() => engine.download(id, probed, ac.signal)),
      abortPromise,
    ]);
    const bytes = await consumeBytes(stream, ac.signal);
    if (!bytes) throw new Error('stream ended with 0 bytes (download produced nothing)');
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

const ENGINES = [
  {
    name: 'distube/ytdl-core',
    deps: ['@distube/ytdl-core'],
    async probe(id) {
      const mod = await loadModule('@distube/ytdl-core');
      const ytdl = mod.default || mod;
      if (typeof ytdl.getInfo !== 'function') throw new Error(`loaded but getInfo missing. exports: ${Object.keys(mod).join(', ')}`);
      const info = await ytdl.getInfo(`https://www.youtube.com/watch?v=${id}`);
      const audio = info.formats.filter(f => f.hasAudio && !f.hasVideo);
      if (!audio.length) throw new Error(`getInfo ok but no audio-only formats; total=${info.formats.length}`);
      return { ytdl, info, audio };
    },
    describe(p) { return `audio formats: ${p.audio.length}; title: ${p.info?.videoDetails?.title || '?'}`; },
    async download(id, p) {
      const fmt = p.ytdl.chooseFormat(p.info.formats, { quality: 'highestaudio', filter: 'audioonly' })
        || p.audio.sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0))[0];
      if (!fmt) throw new Error('no audio format chosen');
      return p.ytdl.downloadFromInfo(p.info, { format: fmt });
    },
  },
  {
    name: 'ytdl-core (v4)',
    deps: ['ytdl-core'],
    async probe(id) {
      const mod = await loadModule('ytdl-core');
      const ytdl = mod.default || mod;
      if (typeof ytdl.getInfo !== 'function') throw new Error(`loaded but getInfo missing. exports: ${Object.keys(mod).join(', ')}`);
      const info = await ytdl.getInfo(`https://www.youtube.com/watch?v=${id}`);
      const audio = info.formats.filter(f => f.hasAudio && !f.hasVideo);
      if (!audio.length) throw new Error(`getInfo ok but no audio-only formats; total=${info.formats.length}`);
      return { ytdl, info, audio };
    },
    describe(p) { return `audio formats: ${p.audio.length}; title: ${p.info?.videoDetails?.title || '?'}`; },
    async download(id, p) {
      const fmt = p.ytdl.chooseFormat(p.info.formats, { quality: 'highestaudio', filter: 'audioonly' })
        || p.audio.sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0))[0];
      if (!fmt) throw new Error('no audio format chosen');
      return p.ytdl.downloadFromInfo(p.info, { format: fmt });
    },
  },
  {
    name: 'youtubei.js',
    deps: ['youtubei.js'],
    async probe(id) {
      const { Innertube } = await import('youtubei.js');
      const tube = await Innertube.create();
      const info = await tube.getInfo(id);
      const s = info.streaming_data || {};
      const formats = [...(s.formats || []), ...(s.adaptive_formats || [])];
      if (!formats.length) {
        throw new Error(`getInfo returned no formats; playability=${info.playability_status?.status} ${info.playability_status?.reason || ''}`);
      }
      const audio = formats.filter(f => f.has_audio && !f.has_video);
      if (!audio.length) throw new Error(`formats=${formats.length} but no audio-only`);
      return { info, formats, audio };
    },
    describe(p) { return `formats: ${p.formats.length}; audio: ${p.audio.length}; title: ${p.info?.basic_info?.title || '?'}`; },
    async download(id, p) {
      const best = p.audio.slice().sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
      if (!best) throw new Error('no audio format');
      if (typeof best.download === 'function') return await best.download();
      if (typeof p.info.download === 'function') return await p.info.download({ type: 'audio', quality: 'best' });
      throw new Error('no download method on format or info');
    },
  },
  {
    name: 'simple-ytdl-core',
    deps: ['simple-ytdl-core', 'youtubei.js'],
    async probe(id) {
      const { Innertube } = await import('youtubei.js');
      const mod = await loadModule('simple-ytdl-core');
      const ex = flattenExports(mod);
      const fn = ex.downloadMultiStep || ex.default?.downloadMultiStep;
      if (typeof fn !== 'function') throw new Error(`downloadMultiStep missing. exports: ${Object.keys(ex).join(', ')}`);
      const tube = await Innertube.create();
      return { fn, tube };
    },
    describe() { return 'module + Innertube ready'; },
    async download(id, p) {
      return await p.fn(p.tube, id);
    },
  },
  {
    name: 'bochilteam/scraper',
    deps: ['@bochilteam/scraper'],
    async probe(id) {
      const mod = await loadModule('@bochilteam/scraper');
      const picked = pickFunction(mod, ['youtubedl', 'youtubedlv2', 'youtubedlv3', 'ytdl', 'youtube']);
      if (!picked.fn) throw new Error(`no known function. available exports: ${picked.available.join(', ')} | functions: ${picked.functions.join(', ')}`);
      let lastErr = null;
      for (const arg of [`https://www.youtube.com/watch?v=${id}`, id]) {
        try {
          const res = await picked.fn(arg);
          const urls = extractUrls(res);
          const media = pickMediaUrl(urls);
          if (media) return { raw: res, urls, media, fnName: picked.name };
          lastErr = new Error(`function ${picked.name}(${arg}) returned no URLs. keys: ${res && typeof res === 'object' ? Object.keys(res).join(', ') : typeof res}`);
        } catch (e) { lastErr = e; }
      }
      throw lastErr || new Error('all attempts failed');
    },
    describe(p) { return `fn=${p.fnName}; urls=${p.urls.length}; media=${p.media.slice(0, 100)}`; },
    async download(id, p) { return p.media; },
  },
  {
    name: '@vreden/youtube_scraper',
    deps: ['@vreden/youtube_scraper'],
    async probe(id) {
      const mod = await loadModule('@vreden/youtube_scraper');
      const picked = pickFunction(mod, ['youtube', 'ytdl', 'yt', 'download', 'downloader', 'ytmp3', 'y2mate', 'youtubeDownload', 'youtubeMp3', 'downloadAudio', 'downloadMp3', 'getYoutube', 'scrape']);
      if (!picked.fn) throw new Error(`no known function. available exports: ${picked.available.join(', ')} | functions: ${picked.functions.join(', ')}`);
      let lastErr = null;
      for (const arg of [`https://www.youtube.com/watch?v=${id}`, id]) {
        try {
          const res = await picked.fn(arg);
          const urls = extractUrls(res);
          const media = pickMediaUrl(urls);
          if (media) return { raw: res, urls, media, fnName: picked.name };
          lastErr = new Error(`function ${picked.name}(${arg}) returned no URLs. keys: ${res && typeof res === 'object' ? Object.keys(res).join(', ') : typeof res}`);
        } catch (e) { lastErr = e; }
      }
      throw lastErr || new Error('all attempts failed');
    },
    describe(p) { return `fn=${p.fnName}; urls=${p.urls.length}; media=${p.media.slice(0, 100)}`; },
    async download(id, p) { return p.media; },
  },
  {
    name: 'ruhend-scraper',
    deps: ['ruhend-scraper'],
    async probe(id) {
      const mod = await loadModule('ruhend-scraper');
      const picked = pickFunction(mod, ['ytdl', 'youtube', 'yt', 'ytDownload', 'youtubeDownload', 'ytmp3', 'ytmp4', 'download', 'downloader', 'play', 'youtubePlay']);
      if (!picked.fn) throw new Error(`no known function. available exports: ${picked.available.join(', ')} | functions: ${picked.functions.join(', ')}`);
      let lastErr = null;
      for (const arg of [`https://www.youtube.com/watch?v=${id}`, id]) {
        try {
          const res = await picked.fn(arg);
          const urls = extractUrls(res);
          const media = pickMediaUrl(urls);
          if (media) return { raw: res, urls, media, fnName: picked.name };
          lastErr = new Error(`function ${picked.name}(${arg}) returned no URLs. keys: ${res && typeof res === 'object' ? Object.keys(res).join(', ') : typeof res}`);
        } catch (e) { lastErr = e; }
      }
      throw lastErr || new Error('all attempts failed');
    },
    describe(p) { return `fn=${p.fnName}; urls=${p.urls.length}; media=${p.media.slice(0, 100)}`; },
    async download(id, p) { return p.media; },
  },
  {
    name: '@totallynotdavid/downloader',
    deps: ['@totallynotdavid/downloader'],
    async probe(id) {
      const mod = await loadModule('@totallynotdavid/downloader');
      const picked = pickFunction(mod, ['youtube', 'ytdl', 'yt', 'download', 'downloader', 'ytDownload', 'youtubeDownload', 'ytmp3', 'getYoutube']);
      if (!picked.fn) throw new Error(`no known function. available exports: ${picked.available.join(', ')} | functions: ${picked.functions.join(', ')}`);
      let lastErr = null;
      for (const arg of [`https://www.youtube.com/watch?v=${id}`, id]) {
        try {
          const res = await picked.fn(arg);
          const urls = extractUrls(res);
          const media = pickMediaUrl(urls);
          if (media) return { raw: res, urls, media, fnName: picked.name };
          lastErr = new Error(`function ${picked.name}(${arg}) returned no URLs. keys: ${res && typeof res === 'object' ? Object.keys(res).join(', ') : typeof res}`);
        } catch (e) { lastErr = e; }
      }
      throw lastErr || new Error('all attempts failed');
    },
    describe(p) { return `fn=${p.fnName}; urls=${p.urls.length}; media=${p.media.slice(0, 100)}`; },
    async download(id, p) { return p.media; },
  },
];

const REQUIRED_DEPS = [...new Set(ENGINES.flatMap(e => e.deps))];

async function runProbe(engine, id, log) {
  const t0 = Date.now();
  const missing = engine.deps.filter(d => !resolveModule(d).ok);
  if (missing.length) {
    const duration = Date.now() - t0;
    const err = Object.assign(new Error(`DEPENDENCY MISSING: ${missing.join(', ')}`), { code: 'MODULE_NOT_FOUND' });
    log(`❌ ${engine.name} — FAIL in ${duration}ms\n${inspectError(err, 900)}`);
    return { engine, ok: false, error: err, duration };
  }
  try {
    const probed = await withTimeout(
      Promise.resolve().then(() => engine.probe(id)),
      PER_ENGINE_TIMEOUT,
      `${engine.name} probe`
    );
    const duration = Date.now() - t0;
    let summary = '';
    try { summary = engine.describe ? engine.describe(probed) : ''; } catch {}
    log(`✅ ${engine.name} — OK in ${duration}ms${summary ? '\n   ' + summary : ''}`);
    return { engine, ok: true, probed, duration };
  } catch (error) {
    const duration = Date.now() - t0;
    log(`❌ ${engine.name} — FAIL in ${duration}ms\n${inspectError(error, 1800)}`);
    return { engine, ok: false, error, duration };
  }
}

module.exports = async (req, res) => {
  const out = [];
  const log = line => out.push(clean(String(line)));
  const started = Date.now();
  const deadline = started + GLOBAL_BUDGET - RESPONSE_MARGIN;
  let ok = false;
  let successEngine = null;

  const id = videoId(new URL(req.url, 'http://x').searchParams.get('url'));

  if (!id) {
    log('FAILED: not a valid YouTube link');
  } else {
    log(`Video: ${id}`);
    log(`Node ${process.version} | ${process.platform}/${process.arch} | env: ${process.env.RENDER ? 'Render' : process.env.VERCEL ? 'Vercel' : 'local'}`);
    log(`cwd: ${process.cwd()}`);
    log(`api dir: ${__dirname}`);
    log(`timeouts: probe=${PER_ENGINE_TIMEOUT}ms each (parallel), download=${PER_DOWNLOAD_TIMEOUT}ms each (sequential), global=${GLOBAL_BUDGET}ms`);

    const pkg = readPackageDeps();
    if (pkg.ok) {
      log(`package.json: ${pkg.path}`);
      log(`deps listed (${Object.keys(pkg.deps).length}): ${Object.keys(pkg.deps).join(', ') || '(none)'}`);
    } else {
      log(`package.json unreadable at ${pkg.path}: ${inspectError(pkg.error, 400)}`);
    }

    log('\n═══ DEPENDENCY CHECK ═══');
    const depStatus = {};
    for (const dep of REQUIRED_DEPS) {
      const r = resolveModule(dep);
      const inPkg = pkg.ok && Object.prototype.hasOwnProperty.call(pkg.deps, dep);
      depStatus[dep] = r.ok;
      if (r.ok) {
        log(`✅ ${dep} — resolved at ${r.path}${inPkg ? '' : '  [NOT listed in package.json!]'}`);
      } else {
        log(`❌ ${dep} — NOT INSTALLED. in package.json: ${inPkg ? 'YES (listed, but missing in node_modules → npm install likely failed or stale build cache)' : 'NO'}\n   hint: add "${dep}" to dependencies, push, then Render → Manual Deploy → Clear build cache & deploy. Check build logs for npm ERR!\n${inspectError(r.error, 600)}`);
      }
    }

    if (depStatus['youtubei.js']) {
      log('\n═══ PRELOAD youtubei.js (fix ESM race with simple-ytdl-core) ═══');
      try {
        await withTimeout(import('youtubei.js'), PER_ENGINE_TIMEOUT, 'preload youtubei.js');
        log('✅ youtubei.js main loaded');
        try {
          const req2 = createRequire(__filename);
          req2('youtubei.js/dist/src/platform/node.js');
          log('✅ youtubei.js platform/node subpath loaded');
        } catch (e) {
          log(`ℹ platform/node subpath preload skipped: ${inspectError(e, 400)}`);
        }
      } catch (e) {
        log(`❌ preload youtubei.js failed: ${inspectError(e, 1200)}`);
      }
    }

    log('\n═══ PHASE 1: probes (parallel, 30s timeout each) ═══');
    const results = await Promise.all(ENGINES.map(engine => runProbe(engine, id, log)));
    const ready = results.filter(r => r.ok);

    log(`\n═══ PHASE 1 SUMMARY: ${ready.length}/${ENGINES.length} engines ready ═══`);
    for (const r of results) {
      log(`${r.ok ? '✅' : '❌'} ${r.engine.name} — ${r.ok ? 'ready' : 'failed'} (${r.duration}ms)`);
    }

    const missingDepsCount = REQUIRED_DEPS.filter(d => !depStatus[d]).length;
    const allMissing = missingDepsCount === REQUIRED_DEPS.length;

    if (!ready.length) {
      log('\n═══ PHASE 2: skipped — no engine ready ═══');
      if (allMissing) {
        log('VERDICT: ❌ ALL DEPENDENCIES MISSING in node_modules. This is a build/package.json problem, NOT an IP block. Update package.json, push, clear build cache, redeploy, and check Render build logs.');
      } else {
        log('VERDICT: ❌ all installed engines failed at probe/extraction → likely datacenter IP block (Render IP rejected by YouTube) or YouTube API change. Read each error above.');
      }
    } else {
      log(`\n═══ PHASE 2: downloads (sequential, ${PER_DOWNLOAD_TIMEOUT}ms max each, ${Math.max(0, deadline - Date.now())}ms global budget left) ═══`);
      ready.sort((a, b) => a.duration - b.duration);

      for (const r of ready) {
        const remaining = deadline - Date.now();
        if (remaining < MIN_DOWNLOAD_BUDGET) {
          log(`⏰ SKIP ${r.engine.name}: only ${remaining}ms budget left (need ${MIN_DOWNLOAD_BUDGET}ms)`);
          continue;
        }
        const perTimeout = Math.min(PER_DOWNLOAD_TIMEOUT, remaining - 1000);
        log(`\n▶ DOWNLOAD ATTEMPT: ${r.engine.name} (timeout ${perTimeout}ms)`);
        const t0 = Date.now();
        try {
          const bytes = await downloadWithTimeout(r.engine, r.probed, id, perTimeout);
          const dur = Date.now() - t0;
          log(`✅ DOWNLOAD SUCCESS: ${r.engine.name} — ${bytes} bytes in ${dur}ms`);
          ok = true;
          successEngine = r.engine.name;
          break;
        } catch (error) {
          const dur = Date.now() - t0;
          log(`❌ DOWNLOAD FAIL: ${r.engine.name} in ${dur}ms\n${inspectError(error, 2000)}`);
        }
      }

      if (!ok) {
        log('\nVERDICT: ❌ probes OK but ALL downloads failed → signed URLs likely IP-bound (minted for another IP), expired, or signature rejected. Read download errors above.');
      } else {
        log(`\nVERDICT: ✅ SUCCESS via ${successEngine}`);
      }
    }
  }

  log(`\nRESULT: ${ok ? '✅ SUCCESS' : '❌ FAILED'} in ${Date.now() - started}ms`);

  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(out.join('\n'));
};


