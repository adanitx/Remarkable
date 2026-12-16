(() => {
  'use strict';

  if (document.contentType === 'application/pdf') return;
  if (window.__remarkableLoaded) return;
  window.__remarkableLoaded = true;

  const DEFAULTS = {
    findShortcut: 'Ctrl+Shift+F',
    haloShortcut: 'Alt+H',
    haloAuto: true,
    haloDuration: 1800,
    haloColor: '#ff3b30',
    highlightLimit: 500,
    capturePadding: 150,
    darkMode: false,
    excelMode: true,
    excelWorkbook: false
  };

  const MATCH_HL = 'remarkable-match';
  const CURRENT_HL = 'remarkable-current';
  const SAVED_HL = 'remarkable-saved';
  const MAX_MATCHES = 5000;
  const IS_PDF_VIEWER = location.protocol === 'chrome-extension:' && /\/(viewer|sheet)\.html$/.test(location.pathname);
  const RESOLVE_DISTANCE = 600;
  const INLINE_TAGS = new Set([
    'SPAN', 'A', 'B', 'I', 'U', 'S', 'EM', 'STRONG', 'SMALL', 'SUB', 'SUP', 'MARK', 'CODE',
    'FONT', 'ABBR', 'CITE', 'DFN', 'KBD', 'Q', 'SAMP', 'TIME', 'VAR', 'BDI', 'BDO', 'DEL', 'INS', 'LABEL'
  ]);
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'IFRAME']);
  const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta']);
  const supportsHighlights = typeof CSS !== 'undefined' && !!CSS.highlights && typeof Highlight !== 'undefined';

  let settings = { ...DEFAULTS };
  const state = {
    host: null, root: null, input: null, count: null, panel: null,
    ranges: [], current: -1, saved: [], query: '', excel: false, delegate: false
  };
  let refreshTimer = 0;
  const savedMeta = new WeakMap();

  function comboFromEvent(e) {
    if (!e.key || MODIFIER_KEYS.has(e.key)) return '';
    const parts = [];
    if (e.ctrlKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey) parts.push('Meta');
    let key;
    if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
    else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
    else key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
    parts.push(key);
    return parts.join('+');
  }

  chrome.storage.sync.get(DEFAULTS).then((stored) => {
    settings = { ...DEFAULTS, ...stored };
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const [key, change] of Object.entries(changes)) {
      if (key in DEFAULTS) settings[key] = change.newValue ?? DEFAULTS[key];
    }
    state.host?.classList.toggle('dark', !!settings.darkMode);
    if (!settings.excelMode) state.delegate = false;
    updateScopeButton();
  });

  function scrollFieldTo(field, range) {
    const mirror = fieldMirrors.get(field);
    if (!mirror) return;
    const r = range.getBoundingClientRect();
    const f = field.getBoundingClientRect();
    if (r.top < f.top || r.bottom > f.bottom) field.scrollTop += r.top - f.top - (f.height - r.height) / 2;
    if (r.left < f.left || r.right > f.right) field.scrollLeft += r.left - f.left - (f.width - r.width) / 2;
    syncMirror(field, mirror);
  }

  function revealRange(range) {
    const node = range.startContainer.parentElement;
    const field = fieldOfMirror(node);
    const target = field ?? node;
    const horizontal = [];
    for (let el = field ? field.parentElement : node; el; el = el.parentElement) horizontal.push([el, el.scrollLeft]);
    const windowX = window.scrollX;
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    for (const [el, left] of horizontal) el.scrollLeft = left;
    window.scrollTo({ left: windowX, behavior: 'instant' });
    if (field) scrollFieldTo(field, range);
    let rect = range.getBoundingClientRect();
    if (IS_PDF_VIEWER) {
      // Viewers have a sticky toolbar and scrollbars: keep matches clear of both edges.
      const margin = 60;
      const width = document.documentElement.clientWidth;
      const height = document.documentElement.clientHeight;
      const dx = rect.left < margin || rect.right > width - margin ? rect.left + rect.width / 2 - width / 2 : 0;
      const dy = rect.top < margin || rect.bottom > height - margin ? rect.top + rect.height / 2 - height / 2 : 0;
      if (dx || dy) {
        window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
        rect = range.getBoundingClientRect();
      }
      return rect;
    }
    if (rect.top < 0 || rect.bottom > window.innerHeight) {
      window.scrollBy({ top: rect.top + rect.height / 2 - window.innerHeight / 2, behavior: 'instant' });
      rect = range.getBoundingClientRect();
    }
    return rect;
  }

  function createHalo(rect, pad) {
    const halo = document.createElement('div');
    halo.className = 'remarkable-halo';
    Object.assign(halo.style, {
      left: `${rect.left - pad}px`,
      top: `${rect.top - pad}px`,
      width: `${rect.width + pad * 2}px`,
      height: `${rect.height + pad * 2}px`
    });
    halo.style.setProperty('--remarkable-color', settings.haloColor);
    halo.style.setProperty('animation-duration', `${settings.haloDuration}ms`);
    document.documentElement.appendChild(halo);
    return halo;
  }

  function showHalos(ranges, primary) {
    const focus = primary ?? ranges[0];
    if (!focus) return;
    if (!isImagePage() && !state.excel) revealRange(focus);

    document.querySelectorAll('.remarkable-halo').forEach((node) => node.remove());

    const pad = 8;
    const halos = [];
    for (const range of ranges) {
      const rect = range.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
      halos.push(createHalo(rect, pad));
    }
    setTimeout(() => halos.forEach((halo) => halo.remove()), settings.haloDuration + 200);
  }

  function drawStaticHalos(ranges) {
    const halos = [];
    for (const range of ranges) {
      const rect = range.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
      const halo = createHalo(rect, 8);
      halo.classList.add('remarkable-halo-static');
      halos.push(halo);
    }
    return halos;
  }

  function showHalo(range) {
    showHalos([range], range);
  }

  function isLive(range) {
    return range.startContainer.isConnected && range.endContainer.isConnected;
  }

  function sameRange(a, b) {
    return a.startContainer === b.startContainer && a.startOffset === b.startOffset &&
      a.endContainer === b.endContainer && a.endOffset === b.endOffset;
  }

  function isIntact(range) {
    return isLive(range) && range.toString() === savedMeta.get(range)?.text;
  }

  function docPoint(range) {
    const rect = range.getBoundingClientRect();
    return { x: rect.left + window.scrollX, y: rect.top + window.scrollY };
  }

  function rememberSaved(range) {
    savedMeta.set(range, { text: range.toString(), ...docPoint(range) });
    return range;
  }

  function resolveSaved() {
    const broken = state.saved
      .map((range, index) => ({ range, index }))
      .filter(({ range }) => !isIntact(range));
    if (!broken.length) return;

    const candidatesByText = new Map();
    for (const { range } of broken) {
      const text = savedMeta.get(range)?.text;
      if (text && !candidatesByText.has(text)) candidatesByText.set(text, collectRanges(text));
    }

    for (const { range, index } of broken) {
      const meta = savedMeta.get(range);
      if (!meta) continue;
      const taken = state.saved.filter((other, i) => i !== index && isIntact(other));
      let best = null;
      let bestDistance = RESOLVE_DISTANCE;
      for (const candidate of candidatesByText.get(meta.text) ?? []) {
        if (taken.some((other) => sameRange(other, candidate))) continue;
        const point = docPoint(candidate);
        const distance = Math.hypot(point.x - meta.x, point.y - meta.y);
        if (distance <= bestDistance) {
          best = candidate;
          bestDistance = distance;
        }
      }
      if (best) state.saved[index] = rememberSaved(best.cloneRange());
    }
  }

  function snippet(range) {
    const text = (savedMeta.get(range)?.text ?? range.toString()).replace(/\s+/g, ' ').trim();
    return text.length > 60 ? `${text.slice(0, 60)}…` : text;
  }

  function remarkTargets() {
    resolveSaved();
    const current = currentRange();
    const ranges = state.saved.filter(isIntact);
    if (current && !ranges.some((range) => sameRange(range, current))) ranges.push(current);
    return { ranges, primary: current ?? ranges[0] };
  }

  function remarkAll() {
    const { ranges, primary } = remarkTargets();
    if (!ranges.length) return false;
    showHalos(ranges, primary);
    return true;
  }

  function savedIndexOf(range) {
    return state.saved.findIndex((saved) => sameRange(saved, range));
  }

  function updateSaveButton() {
    const btn = state.root?.querySelector('[data-act=save]');
    if (!btn) return;
    btn.hidden = isImagePage() || state.excel;
    const range = currentRange();
    const isSaved = !!range && savedIndexOf(range) >= 0;
    btn.textContent = isSaved ? '-' : '+';
    btn.title = isSaved ? 'Quitar de recordadas' : 'Recordar coincidencia actual';
  }

  function setSaved(wanted) {
    const range = currentRange();
    if (!range || isImagePage() || state.excel || !range.toString().trim()) return;
    const index = savedIndexOf(range);
    if (wanted && index < 0) state.saved.push(rememberSaved(range.cloneRange()));
    else if (!wanted && index >= 0) state.saved.splice(index, 1);
    else return;
    renderSaved();
  }

  function toggleSaved() {
    setSaved(savedIndexOf(currentRange()) < 0);
  }

  function gotoSaved(range) {
    if (!range) return;
    if (!isIntact(range)) {
      resolveSaved();
      if (!isIntact(range)) return;
    }
    const index = state.ranges.findIndex((match) => sameRange(match, range));
    if (index >= 0) {
      state.current = index;
      paintHighlights();
      updateCount();
    }
    showHalo(range);
  }

  function renderSaved() {
    if (!state.panel) return;
    resolveSaved();
    state.panel.replaceChildren();

    if (!state.saved.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'Sin coincidencias recordadas';
      state.panel.append(empty);
    } else {
      state.saved.forEach((range, index) => {
        const row = document.createElement('div');
        row.className = 'item';
        const label = document.createElement('span');
        label.className = 'label';
        label.dataset.go = String(index);
        label.textContent = snippet(range);
        const del = document.createElement('button');
        del.className = 'del';
        del.dataset.del = String(index);
        del.title = 'Quitar';
        del.textContent = '✕';
        row.append(label, del);
        state.panel.append(row);
      });
    }
    paintHighlights();
    updateSaveButton();
  }

  function onOutsideMouseDown(e) {
    if (state.panel && !state.panel.hidden && !e.composedPath().includes(state.host)) {
      state.panel.hidden = true;
    }
  }

  function queryPattern(query) {
    const source = query.trim().split(/\s+/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\s*');
    return new RegExp(source || query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  }

  function nodeAt(starts, index) {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= index) low = mid;
      else high = mid - 1;
    }
    return low;
  }

  function collectRanges(query) {
    const found = [];
    if (!query || !document.body) return [];

    const pattern = queryPattern(query);
    const visibility = new WeakMap();
    const isVisible = (el) => {
      if (!visibility.has(el)) visibility.set(el, !el.checkVisibility || el.checkVisibility());
      return visibility.get(el);
    };
    const blocks = new WeakMap();
    const blockOf = (el) => {
      let block = blocks.get(el);
      if (!block) {
        block = INLINE_TAGS.has(el.tagName) && el.parentElement ? blockOf(el.parentElement) : el;
        blocks.set(el, block);
      }
      return block;
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        return parent && !SKIP_TAGS.has(parent.tagName) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });

    const seenPlaces = new Set();
    const searchSegment = (nodes, starts, text) => {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text)) && found.length < MAX_MATCHES) {
        if (!match[0].length) {
          pattern.lastIndex++;
          continue;
        }
        const end = match.index + match[0].length;
        const first = nodeAt(starts, match.index);
        const last = nodeAt(starts, end - 1);
        const startNode = nodes[first];
        const endNode = nodes[last];
        if (!isVisible(startNode.parentElement) || !isVisible(endNode.parentElement)) continue;
        const range = document.createRange();
        range.setStart(startNode, match.index - starts[first]);
        range.setEnd(endNode, end - starts[last]);
        const rect = range.getBoundingClientRect();
        if (!rect.width && !rect.height) continue;
        const place = `${Math.round(rect.left)}|${Math.round(rect.top)}|${Math.round(rect.width)}|${Math.round(rect.height)}`;
        if (seenPlaces.has(place)) continue;
        seenPlaces.add(place);
        found.push({ range, anchor: startNode });
      }
    };

    let nodes = [];
    let starts = [];
    let text = '';
    let block = null;
    let pdfLayer = false;
    let node;
    while ((node = walker.nextNode()) && found.length < MAX_MATCHES) {
      const nodeBlock = blockOf(node.parentElement);
      if (nodeBlock !== block) {
        if (nodes.length) searchSegment(nodes, starts, text);
        nodes = [];
        starts = [];
        text = '';
        block = nodeBlock;
        pdfLayer = block.classList.contains('textLayer');
      }
      // pdf.js inserts whitespace-only spans for glyph gaps that are not real spaces in the text.
      if (pdfLayer && !node.nodeValue.trim()) continue;
      nodes.push(node);
      starts.push(text.length);
      text += node.nodeValue;
    }
    if (nodes.length && found.length < MAX_MATCHES) searchSegment(nodes, starts, text);
    collectFieldMatches(pattern, found, seenPlaces);
    found.sort((a, b) => {
      if (a.anchor === b.anchor) return 0;
      return a.anchor.compareDocumentPosition(b.anchor) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });
    return found.slice(0, MAX_MATCHES).map((item) => item.range);
  }

  const fieldMirrors = new Map();
  const TEXT_FIELD_TYPES = new Set(['text', 'search', 'email', 'url', 'tel']);
  const MIRROR_PROPS = [
    'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant', 'fontStretch',
    'letterSpacing', 'wordSpacing', 'lineHeight', 'textIndent', 'textTransform', 'textAlign',
    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'
  ];

  function isTextField(field) {
    return field.tagName === 'TEXTAREA' || (field.tagName === 'INPUT' && TEXT_FIELD_TYPES.has(field.type));
  }

  function fieldOfMirror(el) {
    for (const [field, mirror] of fieldMirrors) if (mirror === el) return field;
    return null;
  }

  // Campos de texto no tienen nodos de texto en el DOM, así que se mide su contenido con un espejo transparente encima.
  function syncMirror(field, mirror) {
    const cs = getComputedStyle(field);
    const rect = field.getBoundingClientRect();
    const isArea = field.tagName === 'TEXTAREA';
    for (const prop of MIRROR_PROPS) mirror.style[prop] = cs[prop];
    Object.assign(mirror.style, {
      position: 'absolute',
      left: `${rect.left + window.scrollX}px`,
      top: `${rect.top + window.scrollY}px`,
      width: `${field.clientWidth + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth)}px`,
      height: `${rect.height}px`,
      boxSizing: 'border-box',
      borderStyle: 'solid',
      borderWidth: cs.borderWidth,
      borderColor: 'transparent',
      background: 'transparent',
      color: 'transparent',
      overflow: 'hidden',
      whiteSpace: isArea ? 'pre-wrap' : 'pre',
      overflowWrap: isArea ? 'break-word' : 'normal',
      display: isArea ? 'block' : 'flex',
      alignItems: 'center',
      pointerEvents: 'none',
      userSelect: 'none',
      margin: '0',
      zIndex: '2147483000'
    });
    if (mirror.firstChild?.nodeValue !== field.value) mirror.textContent = field.value;
    mirror.scrollTop = field.scrollTop;
    mirror.scrollLeft = field.scrollLeft;
  }

  function collectFieldMatches(pattern, found, seenPlaces) {
    const used = new Set();
    for (const field of document.querySelectorAll('textarea, input')) {
      if (!isTextField(field) || !field.value || field.hidden) continue;
      if (!field.getClientRects().length || (field.checkVisibility && !field.checkVisibility())) continue;
      pattern.lastIndex = 0;
      if (!pattern.test(field.value)) continue;

      let mirror = fieldMirrors.get(field);
      if (!mirror) {
        mirror = document.createElement('div');
        mirror.className = 'remarkable-mirror';
        document.documentElement.appendChild(mirror);
        fieldMirrors.set(field, mirror);
      }
      used.add(field);
      syncMirror(field, mirror);

      const text = mirror.firstChild;
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text.nodeValue))) {
        const range = document.createRange();
        range.setStart(text, match.index);
        range.setEnd(text, match.index + match[0].length);
        const rect = range.getBoundingClientRect();
        if (!rect.width && !rect.height) continue;
        const place = `${Math.round(rect.left)}|${Math.round(rect.top)}|${Math.round(rect.width)}|${Math.round(rect.height)}`;
        if (seenPlaces.has(place)) continue;
        seenPlaces.add(place);
        found.push({ range, anchor: field });
      }
    }
    for (const [field, mirror] of fieldMirrors) {
      if (used.has(field)) continue;
      mirror.remove();
      fieldMirrors.delete(field);
    }
  }

  function imageElement() {
    if (viewer.img) return viewer.img;
    return document.contentType?.startsWith('image/') ? document.querySelector('body > img') : null;
  }

  function isImagePage() {
    return !!imageElement();
  }

  // Excel for the web draws cells on <canvas>: the bridge drives Excel's own "Find all" and halos its active cell.
  const EXCEL_HOST = /(^|\.)(officeapps(-df)?\.live\.com|cloud\.microsoft)$/i;
  const excel = { token: 0, nav: 0, layer: null, busyUntil: 0, at: -1 };
  const excelDirections = new WeakMap();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitFor(fn, timeout = 4000) {
    const start = Date.now();
    let value;
    while (!(value = fn()) && Date.now() - start < timeout) await sleep(60);
    return value;
  }

  function isExcelWeb() {
    return !!settings.excelMode && EXCEL_HOST.test(location.hostname) &&
      !!document.getElementById('FindAndSelect') && !!document.querySelector('[id$="ewaCtl_gridDiv"]');
  }

  function excelSelection() {
    return [...document.querySelectorAll('.ewr-selection-inner-border')].find((el) => el.checkVisibility()) ?? null;
  }

  function excelMatch(index) {
    return {
      excelIndex: index,
      startContainer: document.body,
      endContainer: document.body,
      startOffset: index,
      endOffset: index,
      toString: () => '',
      getBoundingClientRect: () => excelSelection()?.getBoundingClientRect() ?? new DOMRect()
    };
  }

  function excelDialog() {
    return document.getElementById('findTextId')?.closest('[role=dialog]') ?? null;
  }

  function hideExcelDialog() {
    const dialog = excelDialog();
    const layer = dialog?.closest('.ms-Layer') ?? dialog;
    if (!layer) return;
    excel.layer = layer;
    layer.style.setProperty('transform', 'translate(-20000px, 0)', 'important');
  }

  async function openExcelFind() {
    let input = document.getElementById('findTextId');
    if (!input) {
      document.getElementById('FindAndSelect')?.click();
      const item = await waitFor(() => {
        const menus = [...document.querySelectorAll('[role=menu]')].filter((menu) => menu.checkVisibility());
        return menus.at(-1)?.querySelector('[role=menuitem]');
      }, 3000);
      if (!item) throw new Error('No se encontró «Buscar y seleccionar» en la cinta de Excel.');
      item.click();
      input = await waitFor(() => document.getElementById('findTextId'), 4000);
      if (!input) throw new Error('Excel no abrió su cuadro de búsqueda.');
    }
    hideExcelDialog();
    return input;
  }

  const excelScopes = new WeakMap();

  // "Within" dropdown options are Selection, Sheet, Workbook: pick by position so it works in any language.
  async function setExcelScope(workbook) {
    const dialog = excelDialog();
    if (!dialog || excelScopes.get(dialog) === workbook) return;
    const dropdown = await excelOptionsDropdown('FindAndReplaceDialog-within');
    if (!dropdown) throw new Error('No se encontró la opción «Dentro de» de Excel.');
    if (!(await pickExcelOption(dropdown, (options) => (workbook ? options.at(-1) : options.at(-2))))) {
      throw new Error('No se pudo abrir la opción «Dentro de» de Excel.');
    }
    excelScopes.set(dialog, workbook);
  }

  function nameBox() {
    return document.getElementById('FormulaBar-NameBox-input');
  }

  function sameCell(a, b) {
    const clean = (value) => (value || '').replace(/\$/g, '').replace(/^.*!/, '').trim().toUpperCase();
    return !!a && clean(a) === clean(b);
  }

  async function excelOptionsDropdowns() {
    const list = () => {
      const dialog = excelDialog();
      return dialog ? [...dialog.querySelectorAll('[role=combobox]')].filter((box) => box.checkVisibility()) : [];
    };
    if (!list().length) document.getElementById('pageRangeAccordion')?.click();
    await waitFor(() => list().length, 2000);
    return list();
  }

  async function excelOptionsDropdown(id) {
    return (await excelOptionsDropdowns()).find((box) => box.id === id) ?? null;
  }

  async function openExcelOptions(dropdown) {
    dropdown.click();
    return waitFor(() => {
      const list = [...document.querySelectorAll(`[id^="${dropdown.id}-list"][role=option]`)];
      return list.length >= 2 ? list : null;
    }, 2000);
  }

  async function pickExcelOption(dropdown, pick) {
    const options = await openExcelOptions(dropdown);
    if (!options) return false;
    pick(options).click();
    await sleep(150);
    hideExcelDialog();
    return true;
  }

  // "Direction" is the two-option dropdown and defaults to Down in a fresh dialog:
  // remember that option so Up is simply the other one.
  async function setExcelDirection(up) {
    const dialog = excelDialog();
    if (!dialog) return;
    const known = excelDirections.get(dialog);
    if (known?.up === up) return;
    let dropdown = known ? document.getElementById(known.dropdownId) : null;
    let downId = known?.downId;
    if (!dropdown) {
      for (const box of await excelOptionsDropdowns()) {
        if (box.id === 'FindAndReplaceDialog-within') continue;
        const options = await openExcelOptions(box);
        if (!options) continue;
        const selected = options.find((option) => option.getAttribute('aria-selected') === 'true') ?? options[0];
        if (options.length === 2) {
          dropdown = box;
          downId = selected.id;
        }
        selected.click();
        await sleep(150);
        if (dropdown) break;
      }
      hideExcelDialog();
    }
    if (!dropdown || !downId) return;
    if (await pickExcelOption(dropdown, (options) => options.find((option) => (option.id === downId) !== up) ?? options[0])) {
      excelDirections.set(dialog, { up, downId, dropdownId: dropdown.id });
    }
  }

  async function excelStep(steps, up, nav) {
    await setExcelDirection(up);
    const next = document.getElementById('DialogActionButton');
    if (!next) return;
    for (let i = 0; i < steps && nav === excel.nav; i++) {
      const before = nameBox()?.value;
      next.click();
      await waitFor(() => nameBox()?.value !== before, 1000);
    }
  }

  async function excelSelect(row, index, nav) {
    const address = [...row.querySelectorAll('[role=gridcell]')][1]?.innerText.trim();
    row.click();
    if (!address || await waitFor(() => sameCell(nameBox()?.value, address), 1200)) {
      excel.at = index;
      return true;
    }
    // Some Excel modes highlight the result without moving the selection: walk there with "Find next",
    // which follows the same order as "Find all" (and clears its list, so it is rebuilt afterwards).
    const total = state.ranges.length;
    let steps = 1;
    let up = false;
    if (excel.at >= 0) {
      const down = (index - excel.at + total) % total;
      up = total - down < down;
      steps = up ? total - down : down;
    }
    await excelStep(steps, up, nav);
    let found = sameCell(nameBox()?.value, address);
    for (let i = 0; !found && i < 60 && nav === excel.nav; i++) {
      await excelStep(1, false, nav);
      found = sameCell(nameBox()?.value, address);
    }
    await setExcelDirection(false);
    if (!excelRows().length) {
      document.getElementById('DialogSecondaryActionButton')?.click();
      await waitFor(() => excelRows().length, 4000);
    }
    if (found) excel.at = index;
    return found && nav === excel.nav;
  }

  function excelRows() {
    const pane = document.getElementById('findAndReplaceScrollablePane');
    return pane ? [...pane.querySelectorAll('[data-automationid="DetailsRow"]')] : [];
  }

  function excelTotal() {
    const text = excelDialog()?.innerText ?? '';
    const match = text.match(/\((\d[\d.,\s\u00a0\u202f]*)\)/);
    return match ? Number(match[1].replace(/\D/g, '')) : excelRows().length;
  }

  async function excelFindAll(query) {
    excel.busyUntil = Date.now() + 10000;
    try {
      return await excelFindAllNow(query);
    } finally {
      excel.busyUntil = Date.now() + 1000;
    }
  }

  async function excelFindAllNow(query) {
    const input = await openExcelFind();
    await setExcelScope(!!settings.excelWorkbook);
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setValue.call(input, query);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const button = document.getElementById('DialogSecondaryActionButton');
    if (!button) throw new Error('No se encontró «Buscar todo» en Excel.');
    const previous = excelRows()[0];
    const before = excelDialog()?.innerText;
    button.click();
    const needle = query.toLowerCase();
    const literal = !/[*?~]/.test(query);
    let emptySince = 0;
    let empty = false;
    const fresh = () => {
      const first = excelRows()[0];
      if (!first) {
        // Excel clears the list before showing new results: only a lasting empty list with changed text means "no results".
        const changed = excelDialog()?.innerText !== before;
        const counted = /\(\d[\d.,\s\u00a0\u202f]*\)/.test(excelDialog()?.innerText ?? '');
        if (!changed || counted) {
          emptySince = 0;
          return false;
        }
        emptySince ||= Date.now();
        empty = Date.now() - emptySince > 900;
        return empty;
      }
      emptySince = 0;
      if (first === previous && !literal) return false;
      const value = first.querySelectorAll('[role=gridcell]')[2]?.innerText ?? first.innerText;
      return !literal || value.toLowerCase().includes(needle);
    };
    if (!(await waitFor(fresh, 8000)) || empty) return 0;
    // The same first row can survive from the previous query: let the count settle.
    await sleep(300);
    return excelTotal();
  }

  async function excelRow(index) {
    const selector = `[data-automationid="DetailsRow"][data-item-index="${index}"]`;
    if (!document.getElementById('findAndReplaceScrollablePane')) {
      document.getElementById('DialogSecondaryActionButton')?.click();
      await waitFor(() => excelRows().length, 4000);
    }
    const pane = document.getElementById('findAndReplaceScrollablePane');
    if (!pane) return null;
    const scroller = pane.querySelector('.ms-ScrollablePane--contentContainer') ??
      [pane, ...pane.querySelectorAll('*')].find((el) => el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY)) ??
      pane;
    for (let attempt = 0; attempt < 15; attempt++) {
      const row = pane.querySelector(selector);
      if (row) return row;
      const height = excelRows()[0]?.getBoundingClientRect().height || 34;
      scroller.scrollTop = Math.max(0, index * height - scroller.clientHeight / 2);
      await sleep(120);
    }
    return null;
  }

  async function excelGoTo(index) {
    const nav = ++excel.nav;
    const row = await excelRow(index);
    if (nav !== excel.nav || !row) return;
    excel.busyUntil = Date.now() + 60000;
    const selected = await excelSelect(row, index, nav);
    if (nav !== excel.nav) return;
    // Let Excel paint the selection border before measuring it.
    await sleep(150);
    if (nav !== excel.nav) return;
    hideExcelDialog();
    document.querySelectorAll('.remarkable-halo').forEach((node) => node.remove());
    if (selected) showHalo(state.ranges[index]);
    excel.busyUntil = Date.now() + 500;
    state.input?.focus();
  }

  async function runExcelSearch(query) {
    const token = ++excel.token;
    excel.nav++;
    excel.at = -1;
    state.ranges = [];
    state.current = -1;
    if (state.count) state.count.textContent = query ? '…' : '';
    if (!query) return;
    // Wait for a pause in typing: each "Find all" is a round trip to Excel.
    await sleep(300);
    if (token !== excel.token) return;
    let total;
    try {
      total = await excelFindAll(query);
    } catch (error) {
      console.warn('Remarkable: no se pudo usar la búsqueda de Excel', error);
      if (token === excel.token && state.count) state.count.textContent = 'Excel';
      return;
    }
    if (token !== excel.token) return;
    state.ranges = Array.from({ length: total }, (_, index) => excelMatch(index));
    state.input?.focus();
    goTo(0);
  }

  function closeExcelFind() {
    excel.token++;
    excel.nav++;
    const dialog = excelDialog();
    if (excel.layer) excel.layer.style.removeProperty('transform');
    excel.layer = null;
    if (!dialog) return;
    const close = dialog.querySelector('.ms-Dialog-button--close') ??
      [...dialog.querySelectorAll('button')].find((button) => /cerrar|close|fermer|schlie|chiudi|fechar/i.test(button.getAttribute('aria-label') || ''));
    if (close) close.click();
    else dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
  }

  function updateScopeButton() {
    const button = state.root?.querySelector('[data-act=scope]');
    if (!button) return;
    button.hidden = !state.excel;
    const workbook = !!settings.excelWorkbook;
    button.textContent = workbook ? 'Libro' : 'Hoja';
    button.classList.toggle('on', workbook);
    button.title = workbook
      ? 'Buscando en todo el libro. Clic para buscar solo en la hoja activa.'
      : 'Buscando en la hoja activa. Clic para buscar en todas las hojas del libro.';
  }

  function toggleExcelScope() {
    settings.excelWorkbook = !settings.excelWorkbook;
    chrome.storage.sync.set({ excelWorkbook: settings.excelWorkbook }).catch(() => {});
    updateScopeButton();
    if (state.query) runSearch(state.query);
    state.input?.focus();
  }

  let excelAnnounced = false;
  // Excel moves focus into its (hidden) find dialog while it works: keep typing in Remarkable's bar.
  // Hide focus on the bar from Excel's focus trap (window capture runs before its listeners), so they do not fight.
  const shieldFocus = (e) => {
    if (state.excel && state.host && e.target === state.host) e.stopImmediatePropagation();
  };
  window.addEventListener('focus', shieldFocus, true);
  window.addEventListener('focusin', shieldFocus, true);
  let refocusQueued = false;
  document.addEventListener('focusin', (e) => {
    if (!state.excel || !state.input || state.host?.contains(e.target)) return;
    if (!(excel.layer?.contains(e.target) || excel.busyUntil > Date.now()) || refocusQueued) return;
    refocusQueued = true;
    setTimeout(() => {
      refocusQueued = false;
      state.input?.focus({ preventScroll: true });
    }, 0);
  }, true);
  function announceExcelFrame() {
    if (excelAnnounced || window === window.top || !isExcelWeb()) return;
    excelAnnounced = true;
    chrome.runtime.sendMessage({ type: 'remarkable:excel-frame' }).catch(() => {});
  }
  if (EXCEL_HOST.test(location.hostname) && window !== window.top) {
    // Excel builds its UI long after document_idle.
    let tries = 0;
    const timer = setInterval(() => {
      announceExcelFrame();
      if (excelAnnounced || ++tries > 60) clearInterval(timer);
    }, 2000);
  }

  const imageText = { words: null, pending: null };

  const viewer = { el: null, img: null, scale: 1, drag: null };
  const MIN_ZOOM = 0.05;
  const MAX_ZOOM = 8;

  function fitScale(img) {
    return Math.min(1, window.innerWidth / img.naturalWidth, window.innerHeight / img.naturalHeight);
  }

  function layoutImage() {
    const img = imageElement();
    const { el, scale } = viewer;
    const height = img.naturalHeight * scale;
    Object.assign(img.style, {
      width: `${img.naturalWidth * scale}px`,
      height: `${height}px`,
      margin: `${Math.max(0, (el.clientHeight - height) / 2)}px auto 0`
    });
  }

  function setZoom(next, cx, cy) {
    const img = imageElement();
    const prev = viewer.scale;
    next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
    if (next === prev) return;
    const before = img.getBoundingClientRect();
    const naturalX = (cx - before.left) / prev;
    const naturalY = (cy - before.top) / prev;
    viewer.scale = next;
    layoutImage();
    const after = img.getBoundingClientRect();
    viewer.el.scrollLeft += after.left + naturalX * next - cx;
    viewer.el.scrollTop += after.top + naturalY * next - cy;
    document.querySelectorAll('.remarkable-halo').forEach((node) => node.remove());
  }

  function revealImageWord(word) {
    const img = imageElement();
    if (!viewer.el || !word) return;
    const centerX = img.offsetLeft + ((word.x0 + word.x1) / 2) * viewer.scale;
    const centerY = img.offsetTop + ((word.y0 + word.y1) / 2) * viewer.scale;
    viewer.el.scrollLeft = centerX - viewer.el.clientWidth / 2;
    viewer.el.scrollTop = centerY - viewer.el.clientHeight / 2;
  }

  function setupImageViewer() {
    const img = imageElement();
    if (!img || viewer.el) return;
    const el = document.createElement('div');
    el.id = 'remarkable-viewer';
    Object.assign(el.style, {
      position: 'fixed', inset: '0', overflow: 'auto', background: '#1e1e1e',
      zIndex: '2147483000', cursor: 'grab'
    });
    img.removeAttribute('class');
    img.removeAttribute('style');
    Object.assign(img.style, { display: 'block', maxWidth: 'none', maxHeight: 'none' });
    el.appendChild(img);
    document.body.appendChild(el);
    viewer.el = el;
    viewer.img = img;
    viewer.scale = fitScale(img);
    layoutImage();

    el.addEventListener('wheel', (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      setZoom(viewer.scale * Math.exp(-e.deltaY * 0.002), e.clientX, e.clientY);
    }, { passive: false });

    el.addEventListener('pointerdown', (e) => {
      viewer.drag = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop, moved: false };
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      const drag = viewer.drag;
      if (!drag) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      el.scrollLeft = drag.left - dx;
      el.scrollTop = drag.top - dy;
    });
    el.addEventListener('pointerup', () => {
      viewer.drag = null;
    });
    el.addEventListener('click', (e) => {
      if (viewer.drag?.moved) e.stopPropagation();
    }, true);

    window.addEventListener('keydown', (e) => {
      if (e.composedPath().some((node) => node.id === 'remarkable-host')) return;
      const center = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
      if (e.key === '+' || e.key === '=') setZoom(viewer.scale * 1.25, center.x, center.y);
      else if (e.key === '-') setZoom(viewer.scale / 1.25, center.x, center.y);
      else if (e.key === '0') {
        viewer.scale = fitScale(img);
        layoutImage();
        el.scrollLeft = 0;
        el.scrollTop = 0;
      } else return;
      e.preventDefault();
    });
  }

  async function readImageText(img) {
    const scale = Math.max(1, Math.min(4, 6400 / Math.max(img.naturalWidth, img.naturalHeight)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const reply = await chrome.runtime.sendMessage({ type: 'remarkable:ocr', dataUrl: canvas.toDataURL('image/png') });
    if (!reply || reply.error) throw new Error(reply?.error || 'El OCR no respondió.');
    return reply.words.map(({ text, bbox }) => ({
      text,
      x0: bbox.x0 / scale,
      y0: bbox.y0 / scale,
      x1: bbox.x1 / scale,
      y1: bbox.y1 / scale
    }));
  }

  function imageWords() {
    if (imageText.words) return Promise.resolve(imageText.words);
    imageText.pending ??= readImageText(imageElement())
      .then((words) => {
        imageText.words = words;
        return words;
      })
      .finally(() => {
        imageText.pending = null;
      });
    return imageText.pending;
  }

  function imageMatch(img, word, index) {
    return {
      word,
      startContainer: img,
      endContainer: img,
      startOffset: index,
      endOffset: index,
      getBoundingClientRect() {
        const box = img.getBoundingClientRect();
        const kx = box.width / img.naturalWidth;
        const ky = box.height / img.naturalHeight;
        return new DOMRect(box.left + word.x0 * kx, box.top + word.y0 * ky, (word.x1 - word.x0) * kx, (word.y1 - word.y0) * ky);
      }
    };
  }

  function editDistance(a, b) {
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const row = [i];
      for (let j = 1; j <= b.length; j++) {
        row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      prev = row;
    }
    return prev[b.length];
  }

  function imageWordMatches(text, needle) {
    if (text.includes(needle)) return true;
    const tolerance = needle.length >= 8 ? 2 : needle.length >= 5 ? 1 : 0;
    return tolerance > 0 && editDistance(needle, text) <= tolerance;
  }

  function collectImageMatches(words, query) {
    const needle = query.toLowerCase();
    if (!needle) return [];
    const img = imageElement();
    return words
      .filter((word) => imageWordMatches(word.text.toLowerCase(), needle))
      .sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0)
      .map((word, index) => imageMatch(img, word, index));
  }

  async function runImageSearch(query) {
    state.ranges = [];
    state.current = -1;
    if (state.count) state.count.textContent = query ? '…' : '';
    if (!query) {
      goTo(0);
      return;
    }
    let words;
    try {
      words = await imageWords();
    } catch (error) {
      console.warn('Remarkable: no se pudo leer el texto de la imagen', error);
      if (state.query === query && state.count) state.count.textContent = 'OCR';
      return;
    }
    if (state.query !== query) return;
    state.ranges = collectImageMatches(words, query);
    goTo(0);
  }

  function overLimit() {
    return !state.excel && state.ranges.length > settings.highlightLimit;
  }

  function paintHighlights() {
    if (!supportsHighlights || isImagePage() || state.excel) return;
    if (overLimit()) CSS.highlights.delete(MATCH_HL);
    else if (state.ranges.length) CSS.highlights.set(MATCH_HL, new Highlight(...state.ranges));
    else CSS.highlights.delete(MATCH_HL);

    const current = state.ranges[state.current];
    if (current) CSS.highlights.set(CURRENT_HL, new Highlight(current));
    else CSS.highlights.delete(CURRENT_HL);

    const saved = state.host ? state.saved.filter(isIntact) : [];
    if (saved.length) CSS.highlights.set(SAVED_HL, new Highlight(...saved));
    else CSS.highlights.delete(SAVED_HL);
  }

  function updateCount() {
    updateSaveButton();
    if (!state.count) return;
    if (!state.ranges.length) {
      state.count.textContent = state.input?.value ? '0/0' : '';
      return;
    }
    state.count.textContent = overLimit()
      ? `+${settings.highlightLimit}`
      : `${state.current + 1}/${state.ranges.length}`;
  }

  function goTo(index) {
    if (state.ranges.some((range) => !isLive(range))) refreshRanges();
    if (!state.ranges.length) {
      updateCount();
      return;
    }
    state.current = (index + state.ranges.length) % state.ranges.length;
    paintHighlights();
    updateCount();
    const range = state.ranges[state.current];
    if (state.excel) {
      excelGoTo(state.current);
      return;
    }
    if (isImagePage()) revealImageWord(range.word);
    if (isImagePage() || (settings.haloAuto && !overLimit())) showHalo(range);
    else revealRange(range);
  }

  function runSearch(query) {
    state.query = query;
    if (state.excel) {
      runExcelSearch(query);
      return;
    }
    if (isImagePage()) {
      runImageSearch(query);
      return;
    }
    state.ranges = collectRanges(query);
    state.current = -1;
    startWatching();
    paintHighlights();
    goTo(0);
  }

  function refreshRanges() {
    if (!state.query || !state.host || isImagePage() || state.excel) return;
    const previous = state.current;
    state.ranges = collectRanges(state.query);
    resolveSaved();
    state.current = previous < 0 || !state.ranges.length ? -1 : Math.min(previous, state.ranges.length - 1);
    paintHighlights();
    updateCount();
    updateSaveButton();
  }

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refreshRanges, 150);
  }

  const bodyObserver = new MutationObserver((mutations) => {
    if (mutations.every((m) => state.host?.contains(m.target))) return;
    scheduleRefresh();
  });

  function startWatching() {
    if (!document.body) return;
    bodyObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function stopWatching() {
    bodyObserver.disconnect();
    clearTimeout(refreshTimer);
  }

  document.addEventListener('scroll', (e) => {
    const mirror = fieldMirrors.get(e.target);
    if (mirror) syncMirror(e.target, mirror);
    if (state.query) scheduleRefresh();
  }, { capture: true, passive: true });

  document.addEventListener('input', (e) => {
    if (state.query && state.host && !state.host.contains(e.target)) scheduleRefresh();
  }, true);

  function currentRange() {
    if (state.current >= 0 && state.ranges[state.current]) return state.ranges[state.current];
    const selection = window.getSelection();
    if (selection && selection.rangeCount && !selection.isCollapsed) {
      return selection.getRangeAt(0).cloneRange();
    }
    return null;
  }

  function closeBar() {
    if (state.excel) closeExcelFind();
    state.excel = false;
    state.host?.remove();
    state.host = null;
    state.root = null;
    state.input = null;
    state.count = null;
    state.panel = null;
    state.ranges = [];
    state.current = -1;
    state.query = '';
    stopWatching();
    fieldMirrors.forEach((mirror) => mirror.remove());
    fieldMirrors.clear();
    document.removeEventListener('mousedown', onOutsideMouseDown, true);
    if (supportsHighlights) {
      CSS.highlights.delete(MATCH_HL);
      CSS.highlights.delete(CURRENT_HL);
      CSS.highlights.delete(SAVED_HL);
    }
  }

  const CAPTURE_GAP = 16;
  const CAPTURE_BADGE_RADIUS = 14;
  const CAPTURE_STRATEGIES = [
    {
      id: 'continuous',
      label: 'Franja continua',
      help: 'Una sola captura desde la coincidencia más alta hasta la más baja de la página, incluyendo lo que haya entre ellas.'
    },
    {
      id: 'clusters',
      label: 'Grupos cercanos',
      help: 'Separa las coincidencias guardadas en grupos: si hay más de media pantalla entre dos, empieza un grupo nuevo. Cada grupo se captura por separado.'
    },
    {
      id: 'individual',
      label: 'Recorte por coincidencia',
      help: 'Un recorte pequeño alrededor de cada coincidencia guardada, colocados en filas dentro de la misma imagen.'
    }
  ];

  function waitFrame() {
    return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 120)));
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('No se pudo leer la captura'));
      img.src = src;
    });
  }

  function cropFromCapture(img, rect, pad) {
    const k = img.naturalWidth / window.innerWidth;
    const left = Math.max(0, rect.left - pad);
    const top = Math.max(0, rect.top - pad);
    const right = Math.min(window.innerWidth, rect.right + pad);
    const bottom = Math.min(window.innerHeight, rect.bottom + pad);
    const width = right - left;
    const height = bottom - top;
    if (width <= 0 || height <= 0) return null;

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * k);
    canvas.height = Math.round(height * k);
    canvas.getContext('2d').drawImage(
      img, left * k, top * k, width * k, height * k, 0, 0, canvas.width, canvas.height
    );
    return { canvas, w: canvas.width, h: canvas.height, k };
  }

  function composeCaptures(crops) {
    const k = crops[0].k;
    const gap = CAPTURE_GAP * k;
    const maxWidth = window.innerWidth * k;
    const placed = [];
    let x = 0;
    let y = 0;
    let rowHeight = 0;
    let totalWidth = 0;

    for (const crop of crops) {
      if (x > 0 && x + crop.w > maxWidth) {
        y += rowHeight + gap;
        x = 0;
        rowHeight = 0;
      }
      placed.push({ ...crop, x, y });
      x += crop.w + gap;
      rowHeight = Math.max(rowHeight, crop.h);
      totalWidth = Math.max(totalWidth, x - gap);
    }

    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(totalWidth);
    canvas.height = Math.ceil(y + rowHeight);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    placed.forEach((item, index) => {
      ctx.drawImage(item.canvas, item.x, item.y);
      ctx.strokeStyle = '#c4c7c5';
      ctx.lineWidth = Math.max(1, k);
      ctx.strokeRect(item.x, item.y, item.w, item.h);

      const r = CAPTURE_BADGE_RADIUS * k;
      const cx = item.x + r + 4 * k;
      const cy = item.y + r + 4 * k;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = '#1a73e8';
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = `bold ${Math.round(14 * k)}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(index + 1), cx, cy);
    });

    return canvas;
  }

  function scrollContainerOf(range) {
    let el = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    while (el && el !== document.body) {
      const overflow = getComputedStyle(el).overflowY;
      if (el.scrollHeight > el.clientHeight && /auto|scroll|overlay/.test(overflow)) return el;
      el = el.parentElement;
    }
    return window;
  }

  function getScroll(ref) {
    return ref === window ? window.scrollY : ref.scrollTop;
  }

  function setScroll(ref, y) {
    if (ref === window) window.scrollTo(window.scrollX, y);
    else ref.scrollTop = y;
  }

  function unionRect(ranges) {
    const rects = ranges.map((range) => range.getBoundingClientRect());
    return {
      left: Math.min(...rects.map((r) => r.left)),
      top: Math.min(...rects.map((r) => r.top)),
      right: Math.max(...rects.map((r) => r.right)),
      bottom: Math.max(...rects.map((r) => r.bottom))
    };
  }

  function pageGroupKey(range) {
    const el = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    return el?.closest('[data-page-number]') ?? null;
  }

  function groupByPage(ranges) {
    const groups = new Map();
    for (const range of ranges) {
      const key = pageGroupKey(range);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(range);
    }
    return [...groups.values()];
  }

  function stackCrops(parts) {
    if (!parts.length) return null;
    const k = parts[0].k;
    const w = Math.max(...parts.map((p) => p.w));
    const h = parts.reduce((sum, p) => sum + p.h, 0);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    let y = 0;
    for (const part of parts) {
      ctx.drawImage(part.canvas, 0, y);
      y += part.h;
    }
    return { canvas, w, h, k };
  }

  async function captureGroup(ranges, pad, marks) {
    const ref = scrollContainerOf(ranges[0]);
    const vh = window.innerHeight;
    const start = unionRect(ranges);
    const absTop = start.top + getScroll(ref) - pad;
    const absBottom = start.bottom + getScroll(ref) + pad;
    const total = absBottom - absTop;

    const strips = [];
    if (total <= vh) {
      strips.push([absTop - (vh - total) / 2, absBottom + (vh - total) / 2]);
    } else {
      for (let s = absTop; s < absBottom; s += vh) strips.push([s, Math.min(s + vh, absBottom)]);
    }

    const parts = [];
    for (const [from, to] of strips) {
      setScroll(ref, from);
      await waitFrame();
      const actual = getScroll(ref);
      const box = unionRect(ranges);
      const rect = {
        left: Math.max(0, box.left - pad),
        right: Math.min(window.innerWidth, box.right + pad),
        top: from - actual,
        bottom: to - actual
      };

      const halos = drawStaticHalos(marks);
      await waitFrame();
      const response = await chrome.runtime.sendMessage({ type: 'remarkable:capture-tab' });
      halos.forEach((halo) => halo.remove());
      if (!response?.dataUrl) throw new Error(response?.error || 'Captura no disponible');
      const img = await loadImage(response.dataUrl);
      const crop = cropFromCapture(img, rect, 0);
      if (crop) parts.push(crop);
    }
    return stackCrops(parts);
  }

  function splitByDistance(ranges, maxGap) {
    const sorted = [...ranges].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    const segments = [];
    let current = [];
    let lastBottom = 0;
    for (const range of sorted) {
      const rect = range.getBoundingClientRect();
      if (current.length && rect.top - lastBottom > maxGap) {
        segments.push(current);
        current = [];
      }
      current.push(range);
      lastBottom = current.length === 1 ? rect.bottom : Math.max(lastBottom, rect.bottom);
    }
    if (current.length) segments.push(current);
    return segments;
  }

  function planSegments(group, strategy) {
    if (strategy === 'individual') return group.map((range) => [range]);
    if (strategy === 'clusters') return splitByDistance(group, window.innerHeight / 2);
    return [group];
  }

  function askCaptureOptions(spread) {
    return new Promise((resolve) => {
      const dialog = document.createElement('div');
      dialog.className = 'dialog';
      const strategies = spread ? `
          <div class="dlg-sub">Coincidencias muy separadas en una misma página</div>
          ${CAPTURE_STRATEGIES.map((s, index) => `
            <label class="opt">
              <input type="radio" name="strategy" value="${s.id}"${index === 0 ? ' checked' : ''}>
              <span>${s.label}</span>
              <span class="help" title="${s.help}">?</span>
            </label>`).join('')}` : '';
      dialog.innerHTML = `
        <div class="dlg">
          <div class="dlg-title">Opciones de captura</div>
          <label class="opt">
            <input type="checkbox" name="highlight" checked>
            <span>Remarcar las coincidencias recordadas en la captura</span>
          </label>
          ${strategies}
          <div class="dlg-actions">
            <button type="button" data-ans="cancel">Cancelar</button>
            <button type="button" data-ans="ok" class="primary">Capturar</button>
          </div>
        </div>`;

      const finish = (value) => {
        dialog.remove();
        resolve(value);
      };
      dialog.addEventListener('click', (e) => {
        const ans = e.target.closest('[data-ans]')?.dataset.ans;
        if (ans === 'ok') {
          finish({
            highlight: dialog.querySelector('input[name=highlight]').checked,
            strategy: dialog.querySelector('input[name=strategy]:checked')?.value || 'continuous'
          });
        } else if (ans === 'cancel') finish(null);
      });
      state.root.append(dialog);
    });
  }

  async function captureSaved() {
    resolveSaved();
    const targets = state.saved.filter(isIntact);
    if (!targets.length || !state.host) return;

    const host = state.host;
    const pad = settings.capturePadding;
    const groups = groupByPage(targets);
    const spread = groups.some((group) => {
      const box = unionRect(group);
      return box.bottom - box.top + pad * 2 > window.innerHeight;
    });
    const options = await askCaptureOptions(spread);
    if (!options) return;
    const strategy = options.strategy;

    const savedScrolls = new Map();
    const crops = [];
    host.style.visibility = 'hidden';
    document.querySelectorAll('.remarkable-halo').forEach((node) => node.remove());
    if (supportsHighlights) {
      CSS.highlights.delete(MATCH_HL);
      CSS.highlights.delete(CURRENT_HL);
      if (!options.highlight) CSS.highlights.delete(SAVED_HL);
    }
    try {
      for (const group of groups) {
        for (const segment of planSegments(group, strategy)) {
          const ref = scrollContainerOf(segment[0]);
          if (!savedScrolls.has(ref)) savedScrolls.set(ref, getScroll(ref));
          const crop = await captureGroup(segment, pad, options.highlight ? state.saved.filter(isIntact) : []);
          if (crop) crops.push(crop);
        }
      }
      for (const [ref, y] of savedScrolls) setScroll(ref, y);
      if (!crops.length) return;

      const dataUrl = composeCaptures(crops).toDataURL('image/png');
      const result = await chrome.runtime.sendMessage({ type: 'remarkable:open-capture', dataUrl });
      if (result?.error) throw new Error(result.error);
    } catch (error) {
      console.warn('[Remarkable] Error al capturar:', error);
    } finally {
      document.querySelectorAll('.remarkable-halo-static').forEach((node) => node.remove());
      host.style.visibility = '';
      paintHighlights();
    }
  }

  const BAR_STYLE = `
    .bar {
      display: flex; align-items: center; gap: 4px;
      padding: 6px 8px; background: #fff; color: #202124;
      border: 1px solid #c4c7c5; border-radius: 8px;
      box-shadow: 0 2px 10px rgba(0,0,0,.25);
      font: 13px system-ui, sans-serif;
    }
    input {
      width: 220px; padding: 4px 6px; font: inherit;
      border: 1px solid #8ab4f8; border-radius: 4px; outline: none;
    }
    .count { min-width: 48px; text-align: center; color: #5f6368; }
    button {
      width: 26px; height: 26px; border: none; border-radius: 4px;
      background: transparent; cursor: pointer; font-size: 13px; color: #202124;
    }
    button:hover { background: #e8eaed; }
    .wrap { position: relative; }
    .saved { width: auto; padding: 0 6px; display: flex; align-items: center; gap: 2px; }
    .scope { width: auto; padding: 0 6px; font-weight: 600; }
    .scope.on { background: #d3e3fd; color: #0b57d0; }
    .panel {
      position: absolute; top: calc(100% + 6px); right: 0;
      min-width: 260px; max-width: 360px; max-height: 320px; overflow-y: auto;
      padding: 4px; background: #fff; color: #202124;
      border: 1px solid #c4c7c5; border-radius: 8px;
      box-shadow: 0 2px 10px rgba(0,0,0,.25); font: 13px system-ui, sans-serif;
    }
    .panel[hidden] { display: none; }
    .item { display: flex; align-items: center; gap: 4px; padding: 2px 4px; border-radius: 4px; }
    .item:hover { background: #f1f3f4; }
    .label {
      flex: 1; min-width: 0; padding: 4px; cursor: pointer;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .empty { padding: 6px; color: #5f6368; }
    .dialog {
      position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
      background: rgba(32,33,36,.35);
    }
    .dlg {
      min-width: 340px; max-width: 420px; padding: 12px 14px;
      background: #fff; color: #202124; border-radius: 8px;
      box-shadow: 0 4px 16px rgba(0,0,0,.3); font: 13px system-ui, sans-serif;
    }
    .dlg-title { font-weight: 600; margin-bottom: 8px; }
    .dlg-sub { margin: 12px 0 4px; font-size: 13px; color: #5f6368; }
    .opt {
      display: flex; align-items: center; gap: 8px; padding: 6px; border-radius: 4px; cursor: pointer;
    }
    .opt:hover { background: #f1f3f4; }
    .help {
      margin-left: auto; width: 18px; height: 18px; border: 1px solid #5f6368; border-radius: 50%;
      color: #5f6368; display: inline-flex; align-items: center; justify-content: center;
      font-size: 11px; cursor: help;
    }
    .dlg-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; }
    .dlg-actions button { width: auto; padding: 4px 12px; border: 1px solid #c4c7c5; }
    .dlg-actions .primary { background: #1a73e8; color: #fff; border-color: #1a73e8; }
    .dlg-actions .primary { background: #1a73e8; color: #fff; border-color: #1a73e8; }
    :host(.dark) .bar, :host(.dark) .panel, :host(.dark) .dlg { background: #2d2e31; color: #e8eaed; border-color: #5f6368; }
    :host(.dark) input { background: #3c4043; color: #e8eaed; border-color: #8ab4f8; }
    :host(.dark) button { color: #e8eaed; }
    :host(.dark) button:hover, :host(.dark) .item:hover, :host(.dark) .opt:hover { background: #3c4043; }
    :host(.dark) .count, :host(.dark) .empty, :host(.dark) .dlg-sub, :host(.dark) .help { color: #9aa0a6; }
    :host(.dark) .dialog { background: rgba(0,0,0,.5); }
    :host(.dark) .dlg-actions button { border-color: #5f6368; }
  `;

  function openBar() {
    if (state.delegate) {
      chrome.runtime.sendMessage({ type: 'remarkable:delegate', command: 'open-bar' }).catch(() => {});
      return;
    }
    if (state.host) {
      state.input.focus();
      state.input.select();
      return;
    }

    const host = document.createElement('div');
    host.id = 'remarkable-host';
    Object.assign(host.style, {
      position: 'fixed', top: '12px', right: '12px', zIndex: '2147483647'
    });
    host.classList.toggle('dark', !!settings.darkMode);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>${BAR_STYLE}</style>
      <div class="wrap">
        <div class="bar">
          <input type="text" placeholder="Buscar en la página" spellcheck="false">
          <span class="count"></span>
          <button data-act="prev" title="Anterior (Shift+Enter / ↑)">▲</button>
          <button data-act="next" title="Siguiente (Enter / ↓)">▼</button>
          <button data-act="halo" title="Remarcar recordadas y actual (${settings.haloShortcut})">◎</button>
          <button data-act="scope" class="scope" hidden></button>
          <button data-act="save" title="Recordar coincidencia actual">+</button>
          <button data-act="saved" class="saved" title="Coincidencias recordadas">★</button>
          <button data-act="capture" title="Capturar coincidencias recordadas">📷</button>
          <button data-act="close" title="Cerrar (Esc)">✕</button>
        </div>
        <div class="panel" hidden></div>
      </div>`;

    const input = root.querySelector('input');
    state.host = host;
    state.excel = isExcelWeb();
    state.root = root;
    state.input = input;
    state.count = root.querySelector('.count');
    state.panel = root.querySelector('.panel');
    updateScopeButton();

    input.addEventListener('input', () => runSearch(input.value));
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        goTo(e.shiftKey ? state.current - 1 : state.current + 1);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        goTo(state.current + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        goTo(state.current - 1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setSaved(true);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setSaved(false);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (!state.panel.hidden) state.panel.hidden = true;
        else closeBar();
      }
    });

    root.querySelector('.bar').addEventListener('click', (e) => {
      const act = e.target.closest('button')?.dataset.act;
      if (act === 'next') goTo(state.current + 1);
      else if (act === 'prev') goTo(state.current - 1);
      else if (act === 'halo') remarkAll();
      else if (act === 'scope') toggleExcelScope();
      else if (act === 'save') toggleSaved();
      else if (act === 'capture') captureSaved();
      else if (act === 'saved') {
        state.panel.hidden = !state.panel.hidden;
        renderSaved();
      } else if (act === 'close') closeBar();
    });

    state.panel.addEventListener('click', (e) => {
      const del = e.target.closest('[data-del]');
      const go = e.target.closest('[data-go]');
      if (del) {
        state.saved.splice(Number(del.dataset.del), 1);
        renderSaved();
      } else if (go) {
        gotoSaved(state.saved[Number(go.dataset.go)]);
      }
    });

    const selected = window.getSelection()?.toString().trim();
    if (selected && selected.length <= 200 && !selected.includes('\n')) input.value = selected;

    document.documentElement.appendChild(host);
    document.addEventListener('mousedown', onOutsideMouseDown, true);
    renderSaved();
    input.focus();
    input.select();
    if (input.value) runSearch(input.value);
  }

  function handleCommand(type) {
    if (type === 'remarkable:excel-delegate') {
      state.delegate = true;
    } else if (type === 'remarkable:excel-undelegate') {
      state.delegate = false;
    } else if (type === 'open-bar') {
      openBar();
    } else if (type === 'halo') {
      if (state.delegate) chrome.runtime.sendMessage({ type: 'remarkable:delegate', command: 'halo' }).catch(() => {});
      else remarkAll();
    }
  }

  const warmImageText = () => {
    if (!isImagePage()) return;
    setupImageViewer();
    imageWords().catch(() => {});
  };
  if (document.readyState === 'complete') warmImageText();
  else window.addEventListener('load', warmImageText, { once: true });

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type) handleCommand(message.type);
  });

  window.addEventListener('remarkable:command', (e) => handleCommand(e.detail));

  window.addEventListener('keydown', (e) => {
    const combo = comboFromEvent(e);
    if (!combo) return;

    if (combo === settings.findShortcut) {
      e.preventDefault();
      e.stopPropagation();
      openBar();
    } else if (combo === settings.haloShortcut) {
      if (state.delegate) {
        e.preventDefault();
        e.stopPropagation();
        handleCommand('halo');
        return;
      }
      if (!remarkTargets().ranges.length) return;
      e.preventDefault();
      e.stopPropagation();
      remarkAll();
    }
  }, true);
})();
