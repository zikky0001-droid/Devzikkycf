'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const LIMIT = 50000; // below maxDuration (60s)
const COOKIE = process.env.YT_COOKIE; // optional: "name=value; name2=value2"

const videoId = t => String(t || '').match(
  /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:[^\s#]*&)?v=|shorts\/|live\/|embed\/))([\w-]{11})/i
)?.[1];

const clean = t => String(t)
  .replace(/https?:\/\/[^\s"']*googlevideo\.com[^\s"']*/g, '[media-url]')
  .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]');

async function count(stream, signal) {
  let bytes = 0;
  for await (const chunk of stream) {
    signal.throwIfAborted();
    bytes += chunk.length;
  }
  if (!bytes) throw new Error('0 bytes received');
  return bytes;
}

const engines = {
  async '@distube/ytdl-core'(id, signal) {
    const { Ytdl, Quality } = await import('@distube/ytdl-core');
    const yt = new Ytdl(COOKIE ? { cookie: COOKIE } : {});
    try {
      const info = await yt.getInfo(`https://www.youtube.com/watch?v=${id}`);
      const stream = yt.download(info, {
        quality: Quality.HighestAudio,
        filter: { hasAudio: true, hasVideo: false },
      });
      signal.addEventListener('abort', () => stream.destroy(signal.reason), { once: true });
      return await count(stream, signal);
    } finally {
      await yt.dispose?.();
    }
  },

  async 'youtubei.js'(id, signal) {
    const { Innertube, Platform, UniversalCache } = await import('youtubei.js');
    // Required: youtubei.js needs a JS evaluator to decipher stream URLs
    Platform.shim.eval = async data => new Function(data.output)();
    const yt = await Innertube.create({
      cache: new UniversalCache(false),
      ...(COOKIE ? { cookie: COOKIE } : {}),
    });
    const errors = [];
    for (const client of ['ANDROID_VR', 'IOS', 'TV', 'MWEB']) {
      signal.throwIfAborted();
      try {
        const stream = await yt.download(id, { type: 'audio', quality: 'best', format: 'any', client });
        return await count(stream, signal);
      } catch (e) {
        errors.push(`${client}: ${e.message}`);
      }
    }
    throw new Error(errors.join(' | '));
  },

  async 'yt-dlp'(id, signal) {
    const bin = path.join(process.cwd(), 'bin', 'yt-dlp');
    if (!fs.existsSync(bin)) throw new Error('bin/yt-dlp missing: check that the build script ran');
    const child = spawn(bin, [
      '-f', 'bestaudio', '--no-playlist', '--no-cache-dir',
      '--js-runtimes', `node:${process.execPath}`,
      '-o', '-', `https://www.youtube.com/watch?v=${id}`,
    ], { env: { ...process.env, HOME: '/tmp' }, signal, killSignal: 'SIGKILL' });

    let stderr = '', bytes = 0;
    child.stdout.on('data', c => { bytes += c.length; });
    child.stderr.on('data', c => { stderr = (stderr + c).slice(-1500); });
    await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', code => code === 0 && bytes
        ? resolve()
        : reject(new Error(`exit ${code}, ${bytes} bytes\n${stderr}`)));
    });
    return bytes;
  },
};

async function run(name, id) {
  const t0 = Date.now();
  const ac = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`TIMEOUT after ${LIMIT}ms`);
      ac.abort(err);
      reject(err);
    }, LIMIT);
  });
  try {
    const bytes = await Promise.race([engines[name](id, ac.signal), timeout]);
    return { ok: true, text: `✅ ${name}: ${bytes} bytes in ${Date.now() - t0}ms` };
  } catch (e) {
    const detail = [e.code, e.message, e.cause?.message].filter(Boolean).join('\n');
    return { ok: false, text: `❌ ${name} (${Date.now() - t0}ms)\n${detail.slice(0, 1800)}` };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  const id = videoId(new URL(req.url, 'http://x').searchParams.get('url'));
  if (!id) return res.end('RESULT: ❌ FAILED (not a valid YouTube link)');

  const results = await Promise.all(Object.keys(engines).map(n => run(n, id)));
  const ok = results.some(r => r.ok);
  res.end(clean([
    `Video: ${id} | Node ${process.version}`,
    ...results.map(r => r.text),
    `RESULT: ${ok ? '✅ SUCCESS' : '❌ FAILED'}`,
  ].join('\n\n')));
};
