const PDF_PATH = /\.pdf$/i;
const SHEET_PATH = /\.(xlsx|xlsm|xlsb|xls|ods|csv|tsv)$/i;
const VIEWER_PAGE = 'viewer.html';
const SHEET_PAGE = 'sheet.html';
const CAPTURE_PAGE = 'capture.html';
const SETTINGS_VERSION = 3;

chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    chrome.runtime.openOptionsPage();
  }
});

async function migrateSettings() {
  const stored = await chrome.storage.sync.get({
    settingsVersion: 1,
    findShortcut: 'Alt+G'
  });
  if (stored.settingsVersion >= SETTINGS_VERSION) return;
  const replaceBrokenCombo = (value) => (value === 'Alt+F' ? 'Alt+G' : value);
  const moveOldDefault = (value) => (value === 'Alt+G' ? 'Ctrl+Shift+F' : value);
  await chrome.storage.sync.set({
    settingsVersion: SETTINGS_VERSION,
    findShortcut: moveOldDefault(replaceBrokenCombo(stored.findShortcut))
  });
}
migrateSettings().catch(() => {});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'remarkable:capture-tab') {
    captureTab(sender.tab?.windowId).then(
      (dataUrl) => sendResponse({ dataUrl }),
      (error) => sendResponse({ error: error.message })
    );
    return true;
  }
  if (message?.type === 'remarkable:open-capture') {
    openCapture(message.dataUrl).then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ error: error.message })
    );
    return true;
  }
  if (message?.type === 'remarkable:ocr') {
    recognizeImage(message.dataUrl).then(
      (words) => sendResponse({ words }),
      (error) => sendResponse({ error: error.message })
    );
    return true;
  }
  if (message?.type === 'remarkable:excel-frame' && sender.tab) {
    const tabId = sender.tab.id;
    chrome.storage.session.set({ [`excelFrame:${tabId}`]: sender.frameId })
      .then(() => chrome.tabs.sendMessage(tabId, { type: 'remarkable:excel-delegate' }, { frameId: 0 }))
      .catch(() => {});
    return false;
  }
  if (message?.type === 'remarkable:delegate' && sender.tab) {
    sendToPage(sender.tab.id, message.command);
    return false;
  }
  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(`excelFrame:${tabId}`).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading' && info.url) chrome.storage.session.remove(`excelFrame:${tabId}`).catch(() => {});
});

let offscreenSetup = null;

function ensureOffscreen() {
  offscreenSetup ??= chrome.runtime
    .getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })
    .then((contexts) => (contexts.length ? null : chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['WORKERS'],
      justification: 'Reconocer texto de imágenes con Tesseract.js dentro de la extensión.'
    })))
    .finally(() => {
      offscreenSetup = null;
    });
  return offscreenSetup;
}

async function recognizeImage(dataUrl) {
  await ensureOffscreen();
  const reply = await chrome.runtime.sendMessage({ type: 'remarkable:ocr-run', dataUrl });
  if (!reply || reply.error) throw new Error(reply?.error || 'El OCR no respondió.');
  return reply.words;
}

let lastCaptureAt = 0;
const CAPTURE_INTERVAL_MS = 600;

async function captureTab(windowId) {
  if (!(await chrome.permissions.contains({ origins: ['<all_urls>'] }))) {
    await chrome.runtime.openOptionsPage();
    throw new Error('Falta el permiso de acceso a sitios web; concédelo en la configuración de Remarkable.');
  }
  const wait = lastCaptureAt + CAPTURE_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastCaptureAt = Date.now();
  return chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
}

async function openCapture(dataUrl) {
  const key = `capture-${Date.now()}`;
  await chrome.storage.local.set({ [key]: dataUrl });
  await chrome.tabs.create({ url: `${chrome.runtime.getURL(CAPTURE_PAGE)}?key=${encodeURIComponent(key)}` });
}

function fileAccessAllowed() {
  if (!chrome.extension?.isAllowedFileSchemeAccess) return Promise.resolve(true);
  return new Promise((resolve) => chrome.extension.isAllowedFileSchemeAccess(resolve));
}

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return;
  const url = tab.url || '';

  if (url.startsWith('file:') && !(await fileAccessAllowed())) {
    await chrome.runtime.openOptionsPage();
    return;
  }

  const type = command === 'show-halo' ? 'halo' : 'open-bar';
  const viewerBase = chrome.runtime.getURL(VIEWER_PAGE);
  const sheetBase = chrome.runtime.getURL(SHEET_PAGE);

  if (url.startsWith(viewerBase) || url.startsWith(sheetBase)) {
    chrome.runtime.sendMessage({ type }).catch(() => {});
    return;
  }

  if (url && SHEET_PATH.test(new URL(url).pathname)) {
    const { excelMode } = await chrome.storage.sync.get({ excelMode: true });
    if (excelMode) {
      await chrome.tabs.create({
        url: `${sheetBase}?src=${encodeURIComponent(url)}&cmd=${type}`,
        index: tab.index + 1,
        openerTabId: tab.id
      });
      return;
    }
  }

  if (url && PDF_PATH.test(new URL(url).pathname)) {
    const src = encodeURIComponent(url);
    await chrome.tabs.create({
      url: `${viewerBase}?src=${src}&cmd=${type}`,
      index: tab.index + 1,
      openerTabId: tab.id
    });
    return;
  }

  await sendToPage(tab.id, type);
});

async function sendToPage(tabId, type) {
  const message = { type };
  const key = `excelFrame:${tabId}`;
  const { [key]: excelFrame } = await chrome.storage.session.get(key);
  if (excelFrame != null) {
    try {
      await chrome.tabs.sendMessage(tabId, message, { frameId: excelFrame });
      return;
    } catch {
      await chrome.storage.session.remove(key);
    }
  }
  // No live Excel frame: make sure the top frame handles the command itself.
  chrome.tabs.sendMessage(tabId, { type: 'remarkable:excel-undelegate' }, { frameId: 0 }).catch(() => {});
  try {
    await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
    return;
  } catch {
    // La página se abrió antes de conceder el permiso: se inyecta con activeTab.
  }
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ['remarkable.css'] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
  } catch {
    // Las páginas restringidas de Chrome no admiten scripts: no hay nada que mostrar.
  }
}
