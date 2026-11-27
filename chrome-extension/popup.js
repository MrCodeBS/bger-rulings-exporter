/**
 * BGer Rulings Full-Text JSON Exporter — Popup UI Controller
 */

const modeEl = document.getElementById('mode');
const bgeDatesEl = document.getElementById('bge-dates');
const azaDatesEl = document.getElementById('aza-dates');
const fromYearEl = document.getElementById('fromYear');
const toYearEl = document.getElementById('toYear');
const fromDateEl = document.getElementById('fromDate');
const toDateEl = document.getElementById('toDate');
const queryWordsEl = document.getElementById('queryWords');
const maxItemsEl = document.getElementById('maxItems');
const concurrencyEl = document.getElementById('concurrency');
const includeHtmlEl = document.getElementById('includeHtml');

const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const exportJsonBtn = document.getElementById('exportJsonBtn');
const exportJsonlBtn = document.getElementById('exportJsonlBtn');
const clearBtn = document.getElementById('clearBtn');

const statusBadge = document.getElementById('statusBadge');
const progressBar = document.getElementById('progressBar');
const statDiscovered = document.getElementById('statDiscovered');
const statCached = document.getElementById('statCached');
const statFailed = document.getElementById('statFailed');
const statusMsg = document.getElementById('statusMsg');

function updateDateVisibility() {
  if (modeEl.value === 'bge') {
    bgeDatesEl.classList.remove('hidden');
    azaDatesEl.classList.add('hidden');
  } else {
    bgeDatesEl.classList.add('hidden');
    azaDatesEl.classList.remove('hidden');
  }
}

modeEl.addEventListener('change', () => {
  updateDateVisibility();
  pollState();
});

// Try to auto-detect filter values if active tab is search.bger.ch
async function syncFromActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url || !tab.url.includes('bger.ch')) return;
    const url = new URL(tab.url);
    if (url.pathname.includes('/aza/')) {
      modeEl.value = 'aza';
      if (url.searchParams.get('from_date')) fromDateEl.value = url.searchParams.get('from_date');
      if (url.searchParams.get('to_date')) toDateEl.value = url.searchParams.get('to_date');
      if (url.searchParams.get('query_words')) queryWordsEl.value = url.searchParams.get('query_words');
    } else if (url.pathname.includes('/clir/')) {
      modeEl.value = 'bge';
      if (url.searchParams.get('from_year')) fromYearEl.value = url.searchParams.get('from_year');
      if (url.searchParams.get('to_year')) toYearEl.value = url.searchParams.get('to_year');
      if (url.searchParams.get('query_words')) queryWordsEl.value = url.searchParams.get('query_words');
    }
    updateDateVisibility();
  } catch (_) {}
}

function renderState(state, dbCount) {
  const isRunning = state.status === 'discovering' || state.status === 'downloading';
  startBtn.disabled = isRunning;
  stopBtn.disabled = !isRunning;

  statusBadge.textContent = state.status.toUpperCase();
  statusBadge.className = 'badge';
  if (isRunning) statusBadge.classList.add('running');
  else if (state.status === 'completed') statusBadge.classList.add('completed');
  else if (state.status === 'error') statusBadge.classList.add('error');

  const savedCount = typeof dbCount === 'number' ? dbCount : state.cachedCount;
  statDiscovered.textContent = state.discoveredCount || 0;
  statCached.textContent = savedCount || 0;
  statFailed.textContent = state.failedCount || 0;
  statusMsg.textContent = state.message || '';

  let pct = 0;
  if (state.status === 'completed') {
    pct = 100;
  } else if (state.totalToDownload > 0) {
    pct = Math.min(100, Math.round((state.downloadedCount / state.totalToDownload) * 100));
  } else if (state.status === 'discovering') {
    pct = 15;
  }
  progressBar.style.width = `${pct}%`;

  exportJsonBtn.disabled = savedCount === 0;
  exportJsonlBtn.disabled = savedCount === 0;
}

function pollState() {
  chrome.runtime.sendMessage({ action: 'GET_STATE', mode: modeEl.value }, (resp) => {
    if (chrome.runtime.lastError || !resp) return;
    renderState(resp.state, resp.dbCount);
  });
}

startBtn.addEventListener('click', () => {
  const config = {
    mode: modeEl.value,
    fromYear: parseInt(fromYearEl.value, 10) || 2024,
    toYear: parseInt(toYearEl.value, 10) || 2026,
    fromDate: fromDateEl.value.trim() || '27.11.2024',
    toDate: toDateEl.value.trim() || '27.11.2026',
    queryWords: queryWordsEl.value.trim(),
    maxItems: parseInt(maxItemsEl.value, 10) || 0,
    concurrency: parseInt(concurrencyEl.value, 10) || 8,
    includeHtml: includeHtmlEl.checked
  };
  chrome.runtime.sendMessage({ action: 'START_JOB', config }, (resp) => {
    if (resp && resp.state) renderState(resp.state);
  });
});

stopBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'STOP_JOB' }, (resp) => {
    if (resp && resp.state) renderState(resp.state);
  });
});

clearBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'CLEAR_CACHE', mode: modeEl.value }, (resp) => {
    if (resp && resp.state) renderState(resp.state, 0);
  });
});

async function exportData(format) {
  statusMsg.textContent = `Preparing ${format.toUpperCase()} file for download...`;
  chrome.runtime.sendMessage({ action: 'GET_EXPORT_DATA', mode: modeEl.value }, (resp) => {
    if (!resp || !resp.ok) {
      statusMsg.textContent = `Export failed: ${(resp && resp.error) || 'Unknown error'}`;
      return;
    }
    const rulings = resp.rulings || [];
    const isBge = modeEl.value === 'bge';
    const baseName = isBge
      ? `bge_rulings_${fromYearEl.value}_${toYearEl.value}`
      : `aza_rulings_${fromDateEl.value.replace(/\./g, '-')}_${toDateEl.value.replace(/\./g, '-')}`;

    let blob;
    let filename;
    if (format === 'jsonl') {
      const lines = rulings.map(r => JSON.stringify(r)).join('\n') + '\n';
      blob = new Blob([lines], { type: 'application/x-ndjson;charset=utf-8' });
      filename = `${baseName}.jsonl`;
    } else {
      const payload = {
        source: 'https://www.bger.ch / https://search.bger.ch',
        collection: isBge ? 'Leitentscheide (BGE)' : 'Weitere Urteile ab 2000 (AZA)',
        filter: isBge
          ? { from_year: fromYearEl.value, to_year: toYearEl.value, query_words: queryWordsEl.value }
          : { from_date: fromDateEl.value, to_date: toDateEl.value, query_words: queryWordsEl.value },
        exported_at: new Date().toISOString(),
        total_rulings_exported: rulings.length,
        rulings
      };
      blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
      filename = `${baseName}.json`;
    }

    const url = URL.createObjectURL(blob);
    chrome.downloads.download({
      url,
      filename,
      saveAs: true
    }, () => {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      statusMsg.textContent = `Exported ${rulings.length} rulings to ${filename}.`;
    });
  });
}

exportJsonBtn.addEventListener('click', () => exportData('json'));
exportJsonlBtn.addEventListener('click', () => exportData('jsonl'));

// Initialize
syncFromActiveTab().then(() => {
  pollState();
  setInterval(pollState, 800);
});
