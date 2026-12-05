const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const FPS = 30;
const WIDTH = 1920;
const HEIGHT = 1080;
const ROOT = __dirname;
const SUPPORTED_AUDIO = ['.mp3', '.wav', '.m4a', '.ogg', '.aac', '.flac', '.opus'];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.json': 'application/json',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
};

function readJsonIfExists(file, label) {
  if (!fs.existsSync(file)) return null;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log(`Loaded ${file} (${Array.isArray(data) ? data.length : 0} ${label})`);
  return data;
}

async function main() {
  const deltaSec = 1 / FPS;

  fs.rmSync('frames', { recursive: true, force: true });
  fs.mkdirSync('frames', { recursive: true });

  /* ---------- الصوت ---------- */
  const audioFile = fs.readdirSync(ROOT).find((f) =>
    f.toLowerCase().startsWith('voice.') &&
    SUPPORTED_AUDIO.includes(path.extname(f).toLowerCase())
  );
  if (!audioFile) throw new Error('No voice.* audio file found');
  console.log(`Found audio file: ${audioFile}`);

  execFileSync('ffmpeg', ['-y', '-i', audioFile, '-ac', '1', '-ar', '16000', '-f', 's16le', 'audio.raw'], {
    stdio: 'ignore'
  });
  const raw = fs.readFileSync('audio.raw');
  const samples = new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length - (raw.length % 2)));

  const samplesPerFrame = Math.floor(16000 / FPS);
  const totalFrames = Math.floor(samples.length / samplesPerFrame);
  const durationSec = samples.length / 16000;
  console.log(`Starting render: ${totalFrames} frames (${durationSec.toFixed(1)}s)`);

  /* ---------- ملفات التحكم الاختيارية ---------- */
  const timeline = readJsonIfExists('timeline.json', 'motion events');   // حركات الجسم
  const emotions = readJsonIfExists('emotions.json', 'emotion events');  // المشاعر والتعابير

  /* ---------- صورة الخلفية ---------- */
  const bgFile = fs.readdirSync(ROOT).find((f) => /^background\.(jpe?g|png|webp)$/i.test(f));
  if (bgFile) console.log(`Found background image: ${bgFile}`);
  else console.warn('No background.jpg/png/webp found: a plain colour will be used.');

  /* ---------- خادم محلي ---------- */
  const server = http.createServer((req, res) => {
    try {
      const cleanUrl = decodeURIComponent(req.url.split('?')[0]);
      const filePath = path.normalize(path.join(ROOT, cleanUrl === '/' ? 'index.html' : cleanUrl));
      if (!filePath.startsWith(ROOT) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404);
        return res.end();
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    } catch (e) {
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  let browser;
  try {
    browser = await puppeteer.launch({
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader'
      ]
    });
    const page = await browser.newPage();
    page.on('console', (msg) => console.log('BROWSER:', msg.text()));
    page.on('pageerror', (err) => console.error('PAGE ERROR:', err));

    await page.setViewport({ width: WIDTH, height: HEIGHT });
    const query = bgFile ? `?bg=${encodeURIComponent(bgFile)}` : '';
    await page.goto(`http://127.0.0.1:${port}/${query}`, { waitUntil: 'domcontentloaded' });

    await page.waitForFunction('window.readyPromise !== undefined', { timeout: 60000 });
    await page.evaluate(() => window.readyPromise);   // يرمي الخطأ الحقيقي إذا فشل تحميل النموذج

    await page.evaluate((d) => window.setTotalDuration(d), durationSec);
    if (timeline) await page.evaluate((tl) => window.setTimeline(tl), timeline);
    if (emotions) await page.evaluate((em) => window.setEmotions(em), emotions);

    /* ---------- الإطارات ---------- */
    let smoothVol = 0;
    for (let i = 0; i < totalFrames; i++) {
      let sum = 0;
      const start = i * samplesPerFrame;
      for (let j = 0; j < samplesPerFrame; j++) sum += Math.abs(samples[start + j]);
      const rawVol = Math.min(sum / samplesPerFrame / 7500, 1.0);
      smoothVol = smoothVol * 0.55 + rawVol * 0.45;

      const base64 = await page.evaluate(
        (t, dt, v) => window.renderFrame(t, dt, v),
        i * deltaSec, deltaSec, smoothVol
      );
      fs.writeFileSync(`frames/frame_${String(i).padStart(5, '0')}.png`, base64, 'base64');

      if (i % 300 === 0) console.log(`Progress: ${i} / ${totalFrames} frames rendered`);
    }
    console.log('All frames rendered successfully!');
  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
