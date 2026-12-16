const statusEl = document.getElementById('status');
const sheetsEl = document.getElementById('sheets');
const indexEl = document.getElementById('index');
const fileNameEl = document.getElementById('file-name');
const params = new URLSearchParams(location.search);
const MAX_CELLS = 2_000_000;

function setStatus(text) {
  statusEl.hidden = !text;
  statusEl.textContent = text || '';
}

function usedRange(sheet) {
  let maxRow = -1;
  let maxCol = -1;
  let minRow = Infinity;
  let minCol = Infinity;
  for (const key of Object.keys(sheet)) {
    if (key[0] === '!') continue;
    const cell = sheet[key];
    if (cell == null || (cell.v == null && cell.w == null) || cell.v === '') continue;
    const { r, c } = XLSX.utils.decode_cell(key);
    if (r > maxRow) maxRow = r;
    if (c > maxCol) maxCol = c;
    if (r < minRow) minRow = r;
    if (c < minCol) minCol = c;
  }
  if (maxRow < 0) return null;
  // Keep from A1 so row numbers and column letters match the original workbook.
  return { s: { r: 0, c: 0 }, e: { r: maxRow, c: maxCol } };
}

function cellText(cell) {
  if (!cell) return '';
  try {
    return XLSX.utils.format_cell(cell);
  } catch {
    return cell.w ?? String(cell.v ?? '');
  }
}

function mergeMap(sheet, range) {
  const starts = new Map();
  const covered = new Set();
  for (const merge of sheet['!merges'] || []) {
    if (merge.s.r > range.e.r || merge.s.c > range.e.c) continue;
    const rows = Math.min(merge.e.r, range.e.r) - merge.s.r + 1;
    const cols = Math.min(merge.e.c, range.e.c) - merge.s.c + 1;
    starts.set(`${merge.s.r}:${merge.s.c}`, { rows, cols });
    for (let r = merge.s.r; r < merge.s.r + rows; r++) {
      for (let c = merge.s.c; c < merge.s.c + cols; c++) {
        if (r !== merge.s.r || c !== merge.s.c) covered.add(`${r}:${c}`);
      }
    }
  }
  return { starts, covered };
}

function renderSheet(name, sheet, hidden, budget) {
  const section = document.createElement('section');
  section.className = 'sheet';
  section.id = `sheet-${indexEl.children.length}`;
  const title = document.createElement('h2');
  title.textContent = name;
  if (hidden) {
    const tag = document.createElement('span');
    tag.className = 'hidden-tag';
    tag.textContent = ' (oculta en el libro)';
    title.append(tag);
  }
  section.append(title);

  const range = usedRange(sheet);
  if (!range) {
    const empty = document.createElement('div');
    empty.className = 'empty-sheet';
    empty.textContent = 'Hoja vacía';
    section.append(empty);
    return { section, cells: 0 };
  }

  let lastRow = range.e.r;
  const cols = range.e.c + 1;
  if ((lastRow + 1) * cols > budget) lastRow = Math.max(0, Math.floor(budget / cols) - 1);
  const { starts, covered } = mergeMap(sheet, { s: range.s, e: { r: lastRow, c: range.e.c } });

  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  head.append(document.createElement('th'));
  for (let c = 0; c < cols; c++) {
    const th = document.createElement('th');
    th.textContent = XLSX.utils.encode_col(c);
    head.append(th);
  }
  const body = table.createTBody();
  for (let r = 0; r <= lastRow; r++) {
    const row = body.insertRow();
    const rowHead = document.createElement('th');
    rowHead.textContent = String(r + 1);
    row.append(rowHead);
    for (let c = 0; c < cols; c++) {
      const key = `${r}:${c}`;
      if (covered.has(key)) continue;
      const td = row.insertCell();
      const cell = sheet[XLSX.utils.encode_cell({ r, c })];
      const text = cellText(cell);
      if (text) {
        td.textContent = text;
        td.title = `${XLSX.utils.encode_cell({ r, c })}: ${text}`;
        if (cell.t === 'n') td.className = 'num';
        else if (text.includes('\n')) td.className = 'wrap';
      }
      const merge = starts.get(key);
      if (merge) {
        td.rowSpan = merge.rows;
        td.colSpan = merge.cols;
      }
    }
  }
  section.append(table);
  if (lastRow < range.e.r) {
    const note = document.createElement('div');
    note.className = 'empty-sheet';
    note.textContent = `Se muestran ${lastRow + 1} de ${range.e.r + 1} filas: el libro supera el límite de celdas del visor.`;
    section.append(note);
  }
  return { section, cells: (lastRow + 1) * cols };
}

function render(workbook, fileName) {
  sheetsEl.replaceChildren();
  indexEl.replaceChildren();
  fileNameEl.textContent = fileName || 'Hoja de cálculo';
  fileNameEl.title = fileName || '';
  document.title = fileName ? `Remarkable: ${fileName}` : 'Remarkable: hoja de cálculo';

  const meta = workbook.Workbook?.Sheets || [];
  let budget = MAX_CELLS;
  workbook.SheetNames.forEach((name, i) => {
    const hidden = !!meta[i]?.Hidden;
    const { section, cells } = renderSheet(name, workbook.Sheets[name], hidden, budget);
    budget = Math.max(0, budget - cells);
    sheetsEl.append(section);
    const link = document.createElement('button');
    link.type = 'button';
    // Name via CSS content so the sheet index does not count as search matches.
    link.dataset.name = name;
    link.title = `Ir a la hoja «${name}»`;
    link.addEventListener('click', () => section.scrollIntoView({ block: 'start', inline: 'start' }));
    indexEl.append(link);
  });
  setStatus('');
  sheetsEl.style.zoom = '';
}

function readWorkbook(data, fileName) {
  setStatus('Leyendo hoja de cálculo…');
  // Defer so the status is painted before parsing large files.
  setTimeout(() => {
    try {
      const workbook = XLSX.read(data, { type: 'array', cellDates: true, dense: false });
      render(workbook, fileName);
      const command = params.get('cmd');
      if (command === 'open-bar' || command === 'halo') {
        window.dispatchEvent(new CustomEvent('remarkable:command', { detail: command }));
      }
    } catch (error) {
      setStatus(`No se pudo leer la hoja de cálculo: ${error.message}`);
    }
  }, 30);
}

function openFile(file) {
  if (!file) return;
  file.arrayBuffer().then((data) => readWorkbook(data, file.name), (error) => setStatus(`No se pudo abrir el archivo: ${error.message}`));
}

document.getElementById('file-input').addEventListener('change', (e) => openFile(e.target.files[0]));

window.addEventListener('dragover', (e) => {
  e.preventDefault();
  statusEl.classList.add('drop');
});
window.addEventListener('dragleave', () => statusEl.classList.remove('drop'));
window.addEventListener('drop', (e) => {
  e.preventDefault();
  statusEl.classList.remove('drop');
  openFile(e.dataTransfer.files[0]);
});

async function loadFromUrl(src) {
  setStatus('Descargando hoja de cálculo…');
  const name = decodeURIComponent(new URL(src).pathname.split('/').pop() || '');
  try {
    const response = await fetch(src, { credentials: /^https?:/i.test(src) ? 'include' : 'omit' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    readWorkbook(await response.arrayBuffer(), name);
  } catch (error) {
    setStatus(`No se pudo descargar «${name || src}» (${error.message}). Ábrelo con «Abrir archivo…» o arrástralo aquí.`);
  }
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 5;

function currentZoom() {
  return Number(sheetsEl.style.zoom) || 1;
}

// Own zoom (CSS zoom relayouts the table) so scrollbars always match what is visible.
function setZoom(next, x = window.innerWidth / 2, y = window.innerHeight / 2) {
  next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
  if (!sheetsEl.childElementCount || Math.abs(next - currentZoom()) < 1e-3) return;
  const before = sheetsEl.getBoundingClientRect();
  const fx = (x - before.left) / before.width;
  const fy = (y - before.top) / before.height;
  sheetsEl.style.zoom = String(next);
  const after = sheetsEl.getBoundingClientRect();
  window.scrollBy({ left: after.left + fx * after.width - x, top: after.top + fy * after.height - y, behavior: 'instant' });
  document.querySelectorAll('.remarkable-halo').forEach((node) => node.remove());
}

window.addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  setZoom(currentZoom() * Math.exp(-e.deltaY * 0.002), e.clientX, e.clientY);
}, { passive: false });

window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
  if (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd') setZoom(currentZoom() * 1.25);
  else if (e.key === '-' || e.code === 'NumpadSubtract') setZoom(currentZoom() / 1.25);
  else if (e.key === '0' || e.code === 'Numpad0') setZoom(1);
  else return;
  e.preventDefault();
  e.stopPropagation();
}, true);

const src = params.get('src');
if (src) loadFromUrl(src);
