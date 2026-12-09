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

/* قراءة ملف تحكم اختياري: يقبل قائمة [...] أو كائناً { "events": [...] } */
function readJsonIfExists(file, label) {
  if (!fs.existsSync(file)) return null;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list = Array.isArray(data) ? data : (data.events || data.motions || data.emotions || []);
  console.log(`Loaded ${file} (${list.length} ${label})`);
  return data;
}

/* ---------- تحليل الصوت: علو الصوت + مركز الطيف + نسبة الترددات العالية ---------- */
const FFT_N = 1024;
const SAMPLE_RATE = 16000;
const HANN = new Float64Array(FFT_N).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_N - 1)));

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = i + k + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}

function computeFeatures(samples, samplesPerFrame, totalFrames) {
  const vol = new Array(totalFrames), cen = new Array(totalFrames), hi = new Array(totalFrames);
  const re = new Float64Array(FFT_N), im = new Float64Array(FFT_N);
  const binHz = SAMPLE_RATE / FFT_N;
  for (let i = 0; i < totalFrames; i++) {
    const start = i * samplesPerFrame;
    let sum = 0;
    for (let j = 0; j < samplesPerFrame; j++) sum += Math.abs(samples[start + j]);
    const v = Math.min(sum / samplesPerFrame / 7500, 1.0);
    vol[i] = Math.round(v * 10000) / 10000;
    if (v < 0.02) { cen[i] = 0; hi[i] = 0; continue; }
    const c0 = start + (samplesPerFrame >> 1) - (FFT_N >> 1);
    for (let k = 0; k < FFT_N; k++) {
      const idx = c0 + k;
      re[k] = (idx >= 0 && idx < samples.length ? samples[idx] : 0) * HANN[k];
      im[k] = 0;
    }
    fft(re, im);
    let tot = 0, wsum = 0, high = 0;
    for (let b = Math.ceil(100 / binHz); b < Math.floor(8000 / binHz); b++) {
      const e = re[b] * re[b] + im[b] * im[b], f = b * binHz;
      tot += e;
      if (f <= 6000) wsum += e * f;
      if (f >= 3000) high += e;
    }
    cen[i] = tot > 0 ? Math.round(wsum / tot) : 0;
    hi[i] = tot > 0 ? Math.round((high / tot) * 100) / 100 : 0;
  }
  return { fps: FPS, vol, cen, hi };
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

  execFileSync('ffmpeg', ['-y', '-i', audioFile, '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'audio.raw'], {
    stdio: 'ignore'
  });
  const raw = fs.readFileSync('audio.raw');
  const samples = new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length - (raw.length % 2)));

  const samplesPerFrame = Math.floor(SAMPLE_RATE / FPS);
  const totalFrames = Math.floor(samples.length / samplesPerFrame);
  const durationSec = samples.length / SAMPLE_RATE;
  console.log(`Starting render: ${totalFrames} frames (${durationSec.toFixed(1)}s)`);

  const features = computeFeatures(samples, samplesPerFrame, totalFrames);

  /* ---------- ملفات التحكم الاختيارية (بدونها يعمل كل شيء تلقائياً) ---------- */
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
    await page.evaluate((f) => window.setAudioFeatures(f), features);
    if (timeline) await page.evaluate((tl) => window.setTimeline(tl), timeline);
    if (emotions) await page.evaluate((em) => window.setEmotions(em), emotions);

    /* ---------- الإطارات ---------- */
    let smoothVol = 0;
    for (let i = 0; i < totalFrames; i++) {
      const rawVol = features.vol[i];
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
