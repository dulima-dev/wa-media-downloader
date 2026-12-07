// Service worker: rewrites WhatsApp download paths into <folder>/<YYYY-MM-DD>/<name>
// and remembers what was already saved so each run only downloads new media.

const DOWNLOAD_TIMEOUT_MS = 10000;

// In-memory handshake between the content script and the download listener.
let armed = false;
let pendingResult = null; // result that arrived before waitDownload was called
let waiter = null; // { resolve, timer }
const keyByDownloadId = new Map(); // downloadId -> { chat, key }

const getRun = async () => (await chrome.storage.session.get('run')).run || null;
const setProgress = (progress) => chrome.storage.session.set({ progress });

function sanitizeFolder(folder) {
  const clean = String(folder || 'DogDaycare')
    .split(/[\\/]+/)
    .map((p) => p.trim().replace(/[<>:"|?*\x00-\x1f]/g, ''))
    .filter((p) => p && p !== '.' && p !== '..')
    .join('/');
  return clean || 'DogDaycare';
}

function deliver(result) {
  // A late download from an attempt that already timed out: the file is still
  // saved (and recorded), but don't credit it to whatever item is shown now.
  if (!armed) return;
  armed = false;
  if (waiter) {
    clearTimeout(waiter.timer);
    waiter.resolve(result);
    waiter = null;
  } else {
    pendingResult = result;
  }
}

function isWhatsApp(item) {
  return [item.url, item.finalUrl, item.referrer].some((u) => (u || '').includes('web.whatsapp.com'));
}

const seenKey = (chat) => `seen:${chat}`;

async function handleDownload(item, suggest) {
  const run = await getRun();
  if (!run || !run.active) return suggest();

  const name = item.filename.split(/[\\/]/).pop();
  const date = (name.match(/(\d{4}-\d{2}-\d{2})/) || [])[1] || 'unknown-date';
  const size = item.totalBytes > 0 ? item.totalBytes : item.fileSize > 0 ? item.fileSize : 0;
  const key = `${name}|${size}`;

  const store = await chrome.storage.local.get(seenKey(run.chat));
  const seen = store[seenKey(run.chat)] || [];

  if (seen.includes(key)) {
    suggest();
    try {
      await chrome.downloads.cancel(item.id);
      await chrome.downloads.erase({ id: item.id });
    } catch (_) {}
    deliver('duplicate');
    return;
  }

  seen.push(key);
  await chrome.storage.local.set({ [seenKey(run.chat)]: seen });
  keyByDownloadId.set(item.id, { chat: run.chat, key });
  suggest({ filename: `${run.folder}/${date}/${name}`, conflictAction: 'uniquify' });
  deliver('new');
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (!isWhatsApp(item)) return; // not ours: let Chrome decide
  handleDownload(item, suggest).catch((e) => {
    console.error(e);
    try { suggest(); } catch (_) {}
  });
  return true; // we call suggest asynchronously
});

// If a download fails, forget it so the next run retries it.
chrome.downloads.onChanged.addListener(async (delta) => {
  const entry = keyByDownloadId.get(delta.id);
  if (!entry || !delta.state) return;
  if (delta.state.current === 'complete') keyByDownloadId.delete(delta.id);
  if (delta.state.current === 'interrupted') {
    keyByDownloadId.delete(delta.id);
    const k = seenKey(entry.chat);
    const seen = (await chrome.storage.local.get(k))[k] || [];
    await chrome.storage.local.set({ [k]: seen.filter((x) => x !== entry.key) });
  }
});

const WA_URL = 'https://web.whatsapp.com/';
const TAB_LOAD_TIMEOUT_MS = 30000;

function waitForTabComplete(tabId) {
  return new Promise((resolve, reject) => {
    const done = (fn, arg) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      fn(arg);
    };
    const onUpdated = (id, info) => { if (id === tabId && info.status === 'complete') done(resolve); };
    const onRemoved = (id) => { if (id === tabId) done(reject, new Error('The WhatsApp Web tab was closed')); };
    const timer = setTimeout(() => done(reject, new Error('WhatsApp Web took too long to load')), TAB_LOAD_TIMEOUT_MS);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    // It may have finished loading before the listeners were attached.
    chrome.tabs.get(tabId).then((t) => { if (t.status === 'complete') done(resolve); }, () => {});
  });
}

// Bring the WhatsApp Web tab to the front, opening it if there is none,
// and wait until the page has loaded.
async function focusWaTab() {
  let [tab] = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
  if (tab) {
    tab = await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    tab = await chrome.tabs.create({ url: WA_URL, active: true });
  }
  if (tab.status !== 'complete' || tab.discarded) await waitForTabComplete(tab.id);
  return tab;
}

// chrome.action.openPopup needs Chrome 127+ and a browser window to anchor to.
// It fails if Chrome is minimised or has no window; the badge still flags the run.
async function reopenPopup(tabId) {
  if (!chrome.action.openPopup) return;
  try {
    const windowId = tabId ? (await chrome.tabs.get(tabId)).windowId : undefined;
    await chrome.action.openPopup(windowId ? { windowId } : {});
  } catch (e) {
    console.warn('Could not reopen the popup:', e.message);
  }
}

async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'ping' });
  } catch (_) {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['selectors.js', 'content.js'] });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg.type) {
      case 'startRun': {
        const folder = sanitizeFolder(msg.folder);
        await setProgress({ status: 'Opening WhatsApp Web…', done: false });
        let tab;
        try {
          tab = await focusWaTab();
        } catch (e) {
          await setProgress({ status: 'Error: ' + e.message, done: true });
          throw e;
        }
        await chrome.storage.session.set({ run: { active: true, chat: msg.chat, folder, tabId: tab.id } });
        await setProgress({ downloaded: 0, skipped: 0, status: 'Starting…', done: false });
        await ensureContentScript(tab.id);
        const res = await chrome.tabs.sendMessage(tab.id, { type: 'start', chat: msg.chat, retry: msg.retry !== false });
        sendResponse(res);
        break;
      }
      case 'focusWa': {
        await focusWaTab();
        sendResponse({ ok: true });
        break;
      }
      case 'stopRun': {
        const run = await getRun();
        if (run?.tabId) await chrome.tabs.sendMessage(run.tabId, { type: 'stop' }).catch(() => {});
        sendResponse({ ok: true });
        break;
      }
      case 'continueRun': {
        const run = await getRun();
        if (run?.tabId) await chrome.tabs.sendMessage(run.tabId, { type: 'continue' }).catch(() => {});
        sendResponse({ ok: true });
        break;
      }
      case 'listChats': {
        await ensureContentScript(msg.tabId);
        sendResponse(await chrome.tabs.sendMessage(msg.tabId, { type: 'listChats' }));
        break;
      }
      case 'resetHistory': {
        await chrome.storage.local.remove(seenKey(msg.chat));
        sendResponse({ ok: true });
        break;
      }
      case 'armDownload': {
        armed = true;
        pendingResult = null;
        sendResponse({ ok: true });
        break;
      }
      case 'waitDownload': {
        if (pendingResult) {
          const r = pendingResult;
          pendingResult = null;
          sendResponse({ result: r });
          break;
        }
        await new Promise((resolve) => {
          waiter = {
            resolve: (result) => { sendResponse({ result }); resolve(); },
            timer: setTimeout(() => { waiter = null; armed = false; sendResponse({ result: 'timeout' }); resolve(); }, DOWNLOAD_TIMEOUT_MS)
          };
        });
        break;
      }
      case 'progress': {
        const { type, ...progress } = msg;
        await setProgress(progress);
        // Flag the toolbar icon while the run waits for a stop/continue answer.
        await chrome.action.setBadgeText({ text: progress.awaitingDecision ? '?' : '' });
        if (progress.awaitingDecision) await chrome.action.setBadgeBackgroundColor({ color: '#f0a020' });
        const run = await getRun();
        if (progress.done && run) await chrome.storage.session.set({ run: { ...run, active: false } });
        // Bring the popup back when the run finishes or needs an answer.
        if (progress.done || progress.awaitingDecision) await reopenPopup(run?.tabId);
        sendResponse({ ok: true });
        break;
      }
      default:
        sendResponse({ ok: false });
    }
  })().catch((e) => {
    console.error(e);
    try { sendResponse({ ok: false, error: e.message }); } catch (_) {}
  });
  return true;
});
