'use strict';
const util = require('util');

const LIMIT = 30000;             // total hard cap
const PROBE_TIMEOUT = 7000;      // per-engine info probe
const DOWNLOAD_RESERVE = 2500;   // leave room for final response

const clean = text => String(text)
  .replace(/https?:\/\/[^\s"']*googlevideo\.com[^\s"']*/g, '[media-url]')
  .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]');

const videoId = text => String(text || '').match(
  /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:[^\s#]*&)?v=|shorts\/|live\/|embed\/))([\w-]{11})/i
)?.[1];

function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error(`${label}: timeout ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

async function loadModule(name) {
  try { return require(name); }
  catch (e) {
    if (e.code === 'ERR_REQUIRE_ESM' || e.code === 'ERR_REQUIRE_ASYNC_MODULE' ||
        /Cannot use import|is an ES module/.test(e.message || '')) {
      return await import(name);
    }
    throw e;
  }
}

async function consumeBytes(input, signal) {
  if (!input) throw new Error('no stream returned');
  let stream = input;

  if (typeof stream === 'string' && /^https?:/i.test(stream)) {
    const res = await fetch(stream);
    if (!res.ok) throw new Error(`fetch ${res.status}`);
    stream = res.body;
  }

  if (stream && typeof stream.getReader === 'function') {
    let bytes = 0;
    const reader = stream.getReader();
    const stop = () => { try { reader.cancel(); } catch {} };
    signal?.addEventListener('abort', stop, { once: true });
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength || value.length || 0;
        if (signal?.aborted) break;
      }
    } finally { signal?.removeEventListener('abort', stop); }
    return bytes;
  }

  let bytes = 0;
  const stop = () => { try { stream.destroy?.(new Error('aborted')); } catch {} };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    if (stream && typeof stream[Symbol.asyncIterator] === 'function') {
      for await (const chunk of stream) {
        bytes += chunk.length || chunk.byteLength || 0;
        if (signal?.aborted) break;
      }
    } else throw new Error(`unsupported stream: ${typeof stream}`);
  } finally { signal?.removeEventListener('abort', stop); }
  return bytes;
}

const ENGINES = [
  {
    name: 'distube/ytdl-core',
    async probe(id) {
      const mod = await loadModule('@distube/ytdl-core');
      const ytdl = mod.default || mod;
      const info = await ytdl.getInfo(`https://www.youtube.com/watch?v=${id}`);
      const audio = info.formats.filter(f => f.hasAudio && !f.hasVideo);
      return { ytdl, info, audio };
    },
    async download(id, p) {
      const fmt = p.ytdl.chooseFormat(p.info.formats, { quality: 'highestaudio', filter: 'audioonly' })
        || p.audio.sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0))[0];
      if (!fmt) throw new Error('no audio format');
      return p.ytdl.downloadFromInfo(p.info, { format: fmt });
    },
  },
  {
    name: 'youtubei.js',
    async probe(id) {
      const { Innertube } = await import('youtubei.js');
      const tube = await Innertube.create();
      const info = await tube.getInfo(id);
      const s = info.streaming_data || {};
      const formats = [...(s.formats || []), ...(s.adaptive_formats || [])];
      return { info, formats };
    },
    async download(id, p) {
      const audio = p.formats.filter(f => f.has_audio && !f.has_video);
      const best = audio.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
      if (!best) throw new Error('no audio format');
      if (typeof best.download === 'function') return await best.download();
      if (typeof p.info.download === 'function') return await p.info.download({ type: 'audio', quality: 'best' });
      throw new Error('no download method');
    },
  },
  {
    name: 'ytdl-core (v4)',
    async probe(id) {
      const mod = await loadModule('ytdl-core');
      const ytdl = mod.default || mod;
      const info = await ytdl.getInfo(`https://www.youtube.com/watch?v=${id}`);
      const audio = info.formats.filter(f => f.hasAudio && !f.hasVideo);
      return { ytdl, info, audio };
    },
    async download(id, p) {
      const fmt = p.ytdl.chooseFormat(p.info.formats, { quality: 'highestaudio', filter: 'audioonly' })
        || p.audio.sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0))[0];
      if (!fmt) throw new Error('no audio format');
      return p.ytdl.downloadFromInfo(p.info, { format: fmt });
    },
  },
  {
    name: 'simple-ytdl-core',
    async probe(id) {
      await loadModule('simple-ytdl-core');
      await loadModule('youtubei.js');
      return { ready: true };
    },
    async download(id) {
      const { Innertube } = await import('youtubei.js');
      const { downloadMultiStep } = await import('simple-ytdl-core');
      const tube = await Innertube.create();
      return await downloadMultiStep(tube, id);
    },
  },
  {
    name: 'bochilteam/scraper',
    async probe(id) {
      const mod = await loadModule('@bochilteam/scraper');
      const fn = mod.youtubedl || mod.youtubedlv2 || mod.ytdl;
      if (typeof fn !== 'function') throw new Error(`no youtubedl (exports: ${Object.keys(mod).join(',').slice(0, 60)})`);
      const data = await fn(`https://www.youtube.com/watch?v=${id}`);
      return { data };
    },
    async download(id, p) {
      const url = p.data?.mp3?.url || p.data?.mp4?.url;
      if (!url) throw new Error('no URL in response');
      return url;
    },
  },
  {
    name: 'social-dl',
    async probe(id) {
      const mod = await loadModule('social-dl');
      const fn = mod.youtube || mod.ytdl || mod.yt || mod.download || mod.ytDownload || mod.ytMp3;
      if (typeof fn !== 'function') throw new Error(`no youtube fn (exports: ${Object.keys(mod).join(',').slice(0, 60)})`);
      const res = await fn(`https://www.youtube.com/watch?v=${id}`);
      return { res };
    },
    async download(id, p) {
      const url = p.res?.url || p.res?.mp3?.url || p.res?.audio?.url || p.res?.mp4?.url;
      if (!url) throw new Error('no URL in response');
      return url;
    },
  },
  {
    name: '@vreden/youtube_scraper',
    async probe(id) {
      const mod = await loadModule('@vreden/youtube_scraper');
      const fn = mod.youtube || mod.download || mod.ytmp3 || mod.y2mate || mod.downloadAudio || mod.downloadMp3 || mod.downloader;
      if (typeof fn !== 'function') throw new Error(`no known fn (exports: ${Object.keys(mod).join(',').slice(0, 60)})`);
      const res = await fn(id);
      return { res };
    },
    async download(id, p) {
      const url = p.res?.url || p.res?.mp3?.url || p.res?.audio?.url || p.res?.link;
      if (!url) throw new Error('no URL');
      return url;
    },
  },
  {
    name: 'ruhend-scraper',
    async probe(id) {
      const mod = await loadModule('ruhend-scraper');
      const fn = mod.ytdl || mod.youtube || mod.youtubeDownload || mod.yt || mod.download;
      if (typeof fn !== 'function') throw new Error(`no youtube fn (exports: ${Object.keys(mod).join(',').slice(0, 60)})`);
      const res = await fn(`https://www.youtube.com/watch?v=${id}`);
      return { res };
    },
    async download(id, p) {
      const url = p.res?.url || p.res?.mp3?.url || p.res?.link || p.res?.audio;
      if (!url) throw new Error('no URL');
      return url;
    },
  },
  {
    name: '@totallynotdavid/downloader',
    async probe(id) {
      const mod = await loadModule('@totallynotdavid/downloader');
      const fn = mod.youtube || mod.ytdl || mod.yt || mod.download || mod.ytdlDownload;
      if (typeof fn !== 'function') throw new Error(`no youtube fn (exports: ${Object.keys(mod).join(',').slice(0, 60)})`);
      const res = await fn(`https://www.youtube.com/watch?v=${id}`);
      return { res };
    },
    async download(id, p) {
      const url = p.res?.url || p.res?.mp3?.url || p.res?.link || p.res?.audio;
      if (!url) throw new Error('no URL');
      return url;
    },
  },
];

async function runProbe(engine, id) {
  const t0 = Date.now();
  try {
    const probed = await withTimeout(
      Promise.resolve().then(() => engine.probe(id)),
      PROBE_TIMEOUT,
      engine.name
    );
    return { name: engine.name, ok: true, probed, duration: Date.now() - t0 };
  } catch (e) {
    return { name: engine.name, ok: false, error: String(e?.message || e).slice(0, 200), duration: Date.now() - t0 };
  }
}

module.exports = async (req, res) => {
  const id = videoId(new URL(req.url, 'http://x').searchParams.get('url'));
  const out = [];
  const log = line => out.push(clean(line));
  const started = Date.now();
  const deadline = started + LIMIT;
  const controller = new AbortController();
  const signal = controller.signal;
  let ok = false;

  if (!id) {
    log('FAILED: not a valid YouTube link');
  } else {
    log(`Video: ${id}`);
    log(`Node ${process.version} | ${process.platform}/${process.arch} | env: ${process.env.VERCEL ? 'Vercel' : process.env.RENDER ? 'Render' : 'local'}`);
    log(`Engines: ${ENGINES.length} | budget: ${LIMIT}ms | probe: ${PROBE_TIMEOUT}ms each`);

    const globalTimer = setTimeout(() => controller.abort(), LIMIT - DOWNLOAD_RESERVE);

    try {
      log(`\n═══ PHASE 1: parallel probes ═══`);
      const results = await Promise.all(ENGINES.map(e => runProbe(e, id)));

      for (const r of results) {
        if (r.ok) log(`✅ ${r.name.padEnd(28)} OK in ${r.duration}ms`);
        else log(`❌ ${r.name.padEnd(28)} FAIL in ${r.duration}ms — ${r.error}`);
      }

      const ready = results.filter(r => r.ok);
      log(`\n═══ PHASE 2: downloads (${ready.length} ready) ═══`);

      if (!ready.length) {
        log('⚠️  NO engine returned formats');
        log('VERDICT: all engines failed at extraction → likely datacenter IP block or YouTube API break.');
      } else {
        ready.sort((a, b) => a.duration - b.duration);

        for (const r of ready) {
          const remaining = deadline - DOWNLOAD_RESERVE - Date.now();
          if (remaining < 3000) {
            log(`⏰ Out of budget (${remaining}ms left) — stopping`);
            break;
          }
          const engine = ENGINES.find(e => e.name === r.name);
          if (!engine) continue;
          const t0 = Date.now();
          const perTimeout = Math.min(remaining - 500, 15000);
          try {
            const stream = await withTimeout(
              Promise.resolve().then(() => engine.download(id, r.probed)),
              perTimeout,
              `${r.name} download`
            );
            const bytes = await withTimeout(
              consumeBytes(stream, signal),
              perTimeout,
              `${r.name} stream`
            );
            if (!bytes) throw new Error('0 bytes received');
            log(`✅ DOWNLOAD OK ${r.name}: ${bytes} bytes in ${Date.now() - t0}ms`);
            ok = true;
            break;
          } catch (e) {
            log(`❌ DOWNLOAD FAIL ${r.name}: ${String(e?.message || e).slice(0, 200)} (${Date.now() - t0}ms)`);
          }
        }

        if (!ok) {
          log('\nVERDICT: probes OK, downloads all failed.');
          log('Possible: signed URL expired, signature issue, or download-time IP block.');
        }
      }
    } catch (e) {
      log(`\nFATAL: ${String(e?.message || e).slice(0, 300)}`);
    } finally {
      clearTimeout(globalTimer);
    }
  }

  log(`\nRESULT: ${ok ? '✅ SUCCESS' : '❌ FAILED'} in ${Date.now() - started}ms`);

  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(out.join('\n'));
};



