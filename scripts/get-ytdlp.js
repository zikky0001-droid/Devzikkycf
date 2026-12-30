// Runs at build time: fetches the standalone yt-dlp binary (no Python needed)
const fs = require('fs');
(async () => {
  const res = await fetch('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux');
  if (!res.ok) throw new Error(`yt-dlp download failed: HTTP ${res.status}`);
  fs.mkdirSync('bin', { recursive: true });
  fs.writeFileSync('bin/yt-dlp', Buffer.from(await res.arrayBuffer()), { mode: 0o755 });
  console.log('yt-dlp saved to bin/yt-dlp');
})().catch(e => { console.error(e); process.exit(1); });
