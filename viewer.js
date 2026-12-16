import * as pdfjsLib from './vendor/pdfjs/pdf.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdfjs/pdf.worker.mjs';

const statusEl = document.getElementById('status');
const pagesEl = document.getElementById('pages');
const params = new URLSearchParams(location.search);
const src = params.get('src');
const canvasRenderers = new WeakMap();
const renderedPages = new Set();
const MAX_CANVAS_PIXELS = 32 * 1024 * 1024;

const lazyCanvas = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    lazyCanvas.unobserve(entry.target);
    renderedPages.add(entry.target);
    canvasRenderers.get(entry.target)?.();
  }
}, { rootMargin: '1000px 0px' });

function renderCanvas(page, viewport, canvas) {
  const area = viewport.width * viewport.height;
  const dpr = Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PIXELS / area));
  canvas.renderTask?.cancel();
  const target = canvas.width ? document.createElement('canvas') : canvas;
  target.width = Math.floor(viewport.width * dpr);
  target.height = Math.floor(viewport.height * dpr);
  canvas.style.width = `${viewport.width}px`;
  canvas.style.height = `${viewport.height}px`;
  const task = page.render({
    canvasContext: target.getContext('2d'),
    viewport,
    transform: [dpr, 0, 0, dpr, 0, 0]
  });
  canvas.renderTask = task;
  return task.promise.then(() => {
    if (target === canvas) return;
    canvas.width = target.width;
    canvas.height = target.height;
    canvas.getContext('2d').drawImage(target, 0, 0);
  }, (error) => {
    if (error?.name !== 'RenderingCancelledException') throw error;
  }).finally(() => {
    if (canvas.renderTask === task) canvas.renderTask = null;
  });
}

// Browser zoom changes devicePixelRatio; re-render pages so the PDF stays sharp at the new zoom.
let renderedRatio = window.devicePixelRatio;
let rerenderTimer = 0;

function rerenderPages(delay) {
  clearTimeout(rerenderTimer);
  rerenderTimer = setTimeout(() => {
    renderedRatio = window.devicePixelRatio;
    for (const wrap of renderedPages) {
      renderedPages.delete(wrap);
      lazyCanvas.observe(wrap);
    }
  }, delay);
}

window.addEventListener('resize', () => {
  if (window.devicePixelRatio !== renderedRatio) rerenderPages(200);
});

const pageEntries = [];
const MIN_SCALE = 0.25;
const MAX_SCALE = 8;
let currentScale = 1;
let fitScale = 1;

function layoutEntry(entry) {
  const viewport = entry.page.getViewport({ scale: currentScale });
  entry.viewport = viewport;
  entry.wrap.style.width = `${viewport.width}px`;
  entry.wrap.style.height = `${viewport.height}px`;
  entry.canvas.style.width = `${viewport.width}px`;
  entry.canvas.style.height = `${viewport.height}px`;
  entry.textDiv.style.setProperty('--scale-factor', viewport.scale);
  entry.textDiv.style.setProperty('--total-scale-factor', viewport.scale);
  entry.textLayer?.update({ viewport });
}

function anchorPage(x, y) {
  let best = null;
  let bestDistance = Infinity;
  for (const entry of pageEntries) {
    const r = entry.wrap.getBoundingClientRect();
    const distance = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    if (distance < bestDistance) {
      best = { entry, fx: (x - r.left) / r.width, fy: (y - r.top) / r.height };
      bestDistance = distance;
    }
  }
  return best;
}

// Own zoom instead of Chrome's: page zoom and pinch-zoom would magnify the bitmap and desync the scrollbars.
function setScale(next, x = window.innerWidth / 2, y = window.innerHeight / 2) {
  next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
  if (!pageEntries.length || Math.abs(next - currentScale) < 1e-3) return;
  const anchor = anchorPage(x, y);
  currentScale = next;
  for (const entry of pageEntries) layoutEntry(entry);
  if (anchor) {
    const r = anchor.entry.wrap.getBoundingClientRect();
    window.scrollBy({ left: r.left + anchor.fx * r.width - x, top: r.top + anchor.fy * r.height - y, behavior: 'instant' });
  }
  document.querySelectorAll('.remarkable-halo').forEach((node) => node.remove());
  rerenderPages(150);
}

window.addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  setScale(currentScale * Math.exp(-e.deltaY * 0.002), e.clientX, e.clientY);
}, { passive: false });

window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
  if (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd') setScale(currentScale * 1.25);
  else if (e.key === '-' || e.code === 'NumpadSubtract') setScale(currentScale / 1.25);
  else if (e.key === '0' || e.code === 'Numpad0') setScale(fitScale);
  else return;
  e.preventDefault();
  e.stopPropagation();
}, true);

function askPassword(updatePassword, reason, task) {
  const incorrect = reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD;
  const password = prompt(incorrect ? 'Contraseña incorrecta. Inténtalo de nuevo:' : 'Este PDF requiere contraseña:');
  if (password) updatePassword(password);
  else task.destroy();
}

async function load() {
  if (!src) throw new Error('no se indicó ningún PDF');

  const task = pdfjsLib.getDocument({
    url: src,
    withCredentials: /^https?:/i.test(src),
    isEvalSupported: false,
    verbosity: pdfjsLib.VerbosityLevel.ERRORS
  });
  task.onPassword = (updatePassword, reason) => askPassword(updatePassword, reason, task);

  const pdf = await task.promise;
  const fileName = decodeURIComponent(new URL(src).pathname.split('/').pop() || '');
  document.title = fileName ? `Remarkable: ${fileName}` : 'Remarkable: PDF';

  const first = await pdf.getPage(1);
  const baseWidth = first.getViewport({ scale: 1 }).width;
  fitScale = Math.min(2, Math.max(0.5, (document.documentElement.clientWidth - 48) / baseWidth));
  currentScale = fitScale;

  for (let number = 1; number <= pdf.numPages; number++) {
    const page = number === 1 ? first : await pdf.getPage(number);

    const wrap = document.createElement('div');
    wrap.className = 'page';
    const canvas = document.createElement('canvas');
    const textDiv = document.createElement('div');
    textDiv.className = 'textLayer';
    wrap.append(canvas, textDiv);
    pagesEl.append(wrap);

    const entry = { page, wrap, canvas, textDiv, textLayer: null, viewport: null };
    layoutEntry(entry);
    pageEntries.push(entry);
    canvasRenderers.set(wrap, () => renderCanvas(page, entry.viewport, canvas));
    lazyCanvas.observe(wrap);

    const textLayer = new pdfjsLib.TextLayer({
      textContentSource: page.streamTextContent(),
      container: textDiv,
      viewport: entry.viewport
    });
    await textLayer.render();
    entry.textLayer = textLayer;
    // The user may have zoomed while this page's text was still rendering.
    textLayer.update({ viewport: entry.viewport });
    statusEl.textContent = `Preparando texto… ${number}/${pdf.numPages}`;
  }

  statusEl.remove();
  const command = params.get('cmd');
  if (command === 'open-bar' || command === 'halo') {
    window.dispatchEvent(new CustomEvent('remarkable:command', { detail: command }));
  }
}

load().catch((error) => {
  statusEl.textContent = `No se pudo abrir el PDF: ${error.message}`;
});
