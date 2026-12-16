const TESS_DIR = 'vendor/tesseract/';
let workerPromise = null;

function getWorker() {
  workerPromise ??= Tesseract.createWorker(['spa', 'eng'], Tesseract.OEM.LSTM_ONLY, {
    workerPath: chrome.runtime.getURL(`${TESS_DIR}worker.min.js`),
    corePath: chrome.runtime.getURL(`${TESS_DIR}core/`),
    langPath: chrome.runtime.getURL(`${TESS_DIR}lang/`),
    gzip: true,
    cacheMethod: 'none',
    workerBlobURL: false
  }).then(async (worker) => {
    await worker.setParameters({ tessedit_pageseg_mode: '11', user_defined_dpi: '300' });
    return worker;
  }).catch((error) => {
    workerPromise = null;
    throw error;
  });
  return workerPromise;
}

// Red and blue channels separate white text from orange and pink boxes better than plain grayscale.
const PASSES = ['gray', 'r', 'b'];
const CHANNEL_INDEX = { r: 0, b: 2 };

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('No se pudo decodificar la imagen.'));
    img.src = dataUrl;
  });
}

function luminance(px, i) {
  return 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
}

function preprocess(img, mode) {
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0);
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const px = image.data;
  const channel = CHANNEL_INDEX[mode];
  for (let i = 0; i < px.length; i += 4) {
    const v = channel === undefined ? luminance(px, i) : px[i + channel];
    px[i] = px[i + 1] = px[i + 2] = v;
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

function overlaps(a, b) {
  const ix = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const iy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  if (ix <= 0 || iy <= 0) return false;
  const area = (r) => (r.x1 - r.x0) * (r.y1 - r.y0);
  return (ix * iy) / Math.min(area(a), area(b)) > 0.5;
}

function iou(a, b) {
  const ix = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const iy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  if (ix <= 0 || iy <= 0) return 0;
  const area = (r) => (r.x1 - r.x0) * (r.y1 - r.y0);
  const inter = ix * iy;
  return inter / (area(a) + area(b) - inter);
}

async function recognize(dataUrl) {
  const worker = await getWorker();
  const img = await loadImage(dataUrl);
  const words = [];
  for (const mode of PASSES) {
    const { data } = await worker.recognize(preprocess(img, mode), {}, { blocks: true });
    for (const block of data.blocks ?? []) {
      for (const paragraph of block.paragraphs) {
        for (const line of paragraph.lines) {
          for (const word of line.words) {
            const text = word.text.trim();
            if (!text) continue;
            const known = words.some((w) => iou(w.bbox, word.bbox) > 0.6 || (w.text.toLowerCase() === text.toLowerCase() && overlaps(w.bbox, word.bbox)));
            if (!known) words.push({ text, bbox: word.bbox });
          }
        }
      }
    }
  }
  return words;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'remarkable:ocr-run') return false;
  recognize(message.dataUrl).then(
    (words) => sendResponse({ words }),
    (error) => sendResponse({ error: error.message || String(error) })
  );
  return true;
});
