const $ = (id) => document.getElementById(id);
const WA_URL = 'https://web.whatsapp.com/';

async function findWaTab() {
  const [tab] = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
  return tab || null;
}

// A plain message in the status card (no counters).
function showMessage(text) {
  $('statusCard').hidden = false;
  $('statusCard').classList.remove('asking');
  $('status').textContent = text;
  $('statusCard').querySelector('.stats').hidden = true;
}

function renderProgress(p) {
  if (!p) return;
  const asking = !!(p.awaitingDecision && !p.done);
  $('statusCard').hidden = false;
  $('statusCard').classList.toggle('asking', asking);
  $('status').textContent = p.status;
  const hasCounts = p.downloaded != null;
  $('statusCard').querySelector('.stats').hidden = !hasCounts;
  $('statNew').textContent = p.downloaded || 0;
  $('statSaved').textContent = p.alreadySaved || 0;
  $('statFailed').textContent = p.skipped || 0;
  $('start').disabled = !p.done;
  $('stop').disabled = !!p.done;
  $('decision').hidden = !asking;
}

async function loadChats() {
  const tab = await findWaTab();
  if (!tab) return;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'listChats', tabId: tab.id });
    $('chatList').innerHTML = '';
    for (const name of res?.chats || []) {
      const opt = document.createElement('option');
      opt.value = name;
      $('chatList').appendChild(opt);
    }
  } catch (_) { /* WhatsApp still loading */ }
}

async function init() {
  $('version').textContent = 'v' + chrome.runtime.getManifest().version;
  const { chat = '', folder = 'DogDaycare', retry = true } = await chrome.storage.local.get(['chat', 'folder', 'retry']);
  $('chat').value = chat;
  $('retry').checked = retry;
  $('folder').value = folder;
  $('folderPreview').textContent = folder;

  const { progress, run } = await chrome.storage.session.get(['progress', 'run']);
  if (run?.active) renderProgress(progress);
  else if (progress?.done) renderProgress({ ...progress, status: `Last run: ${progress.status}` });

  loadChats();
}

$('openWa').addEventListener('click', async () => {
  const tab = await findWaTab();
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: WA_URL });
  }
});

$('folder').addEventListener('input', () => {
  $('folderPreview').textContent = $('folder').value.trim() || 'DogDaycare';
});

$('start').addEventListener('click', async () => {
  const chat = $('chat').value.trim();
  const folder = $('folder').value.trim() || 'DogDaycare';
  if (!chat) { showMessage('Pick a chat first.'); return; }
  const tab = await findWaTab();
  if (!tab) { showMessage('Open WhatsApp Web first.'); return; }

  const retry = $('retry').checked;
  await chrome.storage.local.set({ chat, folder, retry });
  renderProgress({ status: 'Starting…', done: false });
  const res = await chrome.runtime.sendMessage({ type: 'startRun', chat, folder, retry, tabId: tab.id });
  if (res && res.ok === false) {
    showMessage(res.error ? 'Error: ' + res.error : 'A run is already in progress.');
    $('start').disabled = false;
    $('stop').disabled = true;
  }
});

$('stop').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'stopRun' }));
$('decisionStop').addEventListener('click', () => {
  $('decision').hidden = true;
  chrome.runtime.sendMessage({ type: 'stopRun' });
});
$('decisionContinue').addEventListener('click', () => {
  $('decision').hidden = true;
  chrome.runtime.sendMessage({ type: 'continueRun' });
});

$('reset').addEventListener('click', async () => {
  const chat = $('chat').value.trim();
  if (!chat) return;
  await chrome.runtime.sendMessage({ type: 'resetHistory', chat });
  showMessage(`History cleared for "${chat}". Next run downloads everything.`);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.progress) renderProgress(changes.progress.newValue);
});

init();
