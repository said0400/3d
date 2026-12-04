const puppeteer = require('puppeteer');
const fs = require('fs');
const { execSync } = require('child_process');
const path = require('path');
const http = require('http');

(async () => {
  const fps = 30;
  const deltaSec = 1 / fps;
  if (!fs.existsSync('frames')) fs.mkdirSync('frames');

  // البحث التلقائي عن أي ملف صوتي يبدأ بـ voice. بأي صيغة
  const supportedExts = ['.mp3', '.wav', '.m4a', '.ogg', '.aac', '.flac', '.opus'];
  const files = fs.readdirSync(__dirname);
  const audioFile = files.find(f => 
    f.toLowerCase().startsWith('voice.') && 
    supportedExts.includes(path.extname(f).toLowerCase())
  );

  if (!audioFile) throw new Error('No voice.* audio file found');
  console.log(`Found audio file: ${audioFile}`);

  execSync(`ffmpeg -y -i "${audioFile}" -ac 1 -ar 16000 -f s16le audio.raw`);
  const rawBuffer = fs.readFileSync('audio.raw');
  const samples = new Int16Array(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.length / 2);

  const samplesPerFrame = Math.floor(16000 / fps);
  const totalFrames = Math.floor(samples.length / samplesPerFrame);
  console.log(`Starting render for ${totalFrames} frames...`);

  const mimeTypes = {
    '.html': 'text/html',
    '.js': 'application/javascript',
    '.glb': 'model/gltf-binary',
    '.fbx': 'application/octet-stream'
  };

  const server = http.createServer((req, res) => {
    const cleanUrl = req.url.split('?')[0];
    const filePath = path.join(__dirname, cleanUrl === '/' ? 'index.html' : cleanUrl);
    if (fs.existsSync(filePath)) {
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    } else {
      res.writeHead(404);
      res.end();
    }
  }).listen(8080);

  const browser = await puppeteer.launch({
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--enable-unsafe-swiftshader'
    ]
  });
  const page = await browser.newPage();
  
  page.on('console', msg => console.log('BROWSER:', msg.text()));
  page.on('pageerror', err => console.error('PAGE ERROR:', err));

  await page.setViewport({ width: 1080, height: 1920 });
  await page.goto('http://localhost:8080', { waitUntil: 'domcontentloaded' });

  await page.waitForFunction('window.isModelReady === true', { timeout: 120000 });

  let smoothVol = 0;
  for (let i = 0; i < totalFrames; i++) {
    let sum = 0;
    const start = i * samplesPerFrame;
    for (let j = 0; j < samplesPerFrame; j++) {
      sum += Math.abs(samples[start + j]);
    }
    const rawVol = Math.min((sum / samplesPerFrame) / 7500, 1.0);
    smoothVol = smoothVol * 0.55 + rawVol * 0.45;

    const base64Data = await page.evaluate(
      (t, dt, v) => window.renderFrame(t, dt, v),
      i * deltaSec,
      deltaSec,
      smoothVol
    );
    const frameName = `frames/frame_${String(i).padStart(5, '0')}.png`;
    fs.writeFileSync(frameName, base64Data, 'base64');

    if (i % 300 === 0) {
      console.log(`Progress: ${i} / ${totalFrames} frames rendered`);
    }
  }

  await browser.close();
  server.close();
  console.log('All frames rendered successfully!');
})();
