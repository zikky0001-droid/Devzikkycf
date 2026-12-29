'use strict';
const util = require('util');

const LIMIT = 30000;
const CLIENTS = ['VISIONOS', 'MWEB', 'WEB_EMBEDDED', 'WEB'];

// Signed URLs and IP addresses are hidden so the report is safe to share
const clean = text => String(text)
    .replace(/https?:\/\/[^\s"']*googlevideo\.com[^\s"']*/g, '[media-url]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]');

const videoId = text => String(text || '').match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:[^\s#]*&)?v=|shorts\/|live\/|embed\/))([\w-]{11})/i)?.[1];

async function test(id, out, signal) {
    const log = line => out.push(clean(`[${new Date().toISOString().slice(11, 23)}] ${line}`));
    const fail = (label, error) => log(`${label} FAILED\n${util.inspect(error, { depth: 6, breakLength: 100 })}`);

    const { Innertube } = await import('youtubei.js');
    const { downloadMultiStep, ytdlDebugger } = await import('simple-ytdl-core');
    ytdlDebugger.onDebug(log);
    const tube = await Innertube.create();
    log('Innertube ready');

    await Promise.all(CLIENTS.map(async client => {
        try {
            const info = await tube.getBasicInfo(id, { client });
            const data = info.streaming_data;
            const formats = [...(data?.formats || []), ...(data?.adaptive_formats || [])];
            log([
                `--- ${client}: ${info.playability_status?.status} ${info.playability_status?.reason || ''}`,
                `title: ${info.basic_info?.title || '(none)'} | formats: ${formats.length}`,
                ...formats.map(f => `itag ${f.itag} | ${f.mime_type} | ${f.quality_label || f.audio_quality || ''} | ${f.bitrate} bps | ${f.content_length || '?'} bytes`)
            ].join('\n'));
        } catch (error) { fail(`--- ${client}`, error); }
    }));

    if (signal.aborted) return false;
    try {
        const stream = await downloadMultiStep(tube, id);
        let bytes = 0;
        const stop = () => stream.destroy(new Error('Stopped at time limit'));
        signal.addEventListener('abort', stop, { once: true });
        for await (const chunk of stream) bytes += chunk.length;
        signal.removeEventListener('abort', stop);
        if (!bytes) throw new Error('Stream ended with 0 bytes');
        log(`DOWNLOAD SUCCESS: ${bytes} bytes`);
        return true;
    } catch (error) {
        fail('DOWNLOAD', error);
        return false;
    }
}

module.exports = async (req, res) => {
    const id = videoId(new URL(req.url, 'http://x').searchParams.get('url'));
    const out = [];
    const started = Date.now();
    const controller = new AbortController();
    let timer;
    let ok = false;

    if (!id) out.push('FAILED: not a valid YouTube link');
    else {
        out.push(`Video: ${id} | Node ${process.version} | ${process.platform}/${process.arch} | ${process.env.VERCEL ? 'Vercel' : process.env.RENDER ? 'Render' : 'other'}`);
        try {
            ok = await Promise.race([
                test(id, out, controller.signal),
                new Promise((_, reject) => {
                    timer = setTimeout(() => {
                        controller.abort();
                        reject(new Error('Timed out after 30 seconds'));
                    }, LIMIT);
                })
            ]);
        } catch (error) {
            out.push(clean(util.inspect(error, { depth: 6 })));
        } finally {
            clearTimeout(timer);
        }
    }

    out.push(`RESULT: ${ok ? '✅ SUCCESS' : '❌ FAILED'} in ${Date.now() - started}ms`);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(out.join('\n\n'));
};
