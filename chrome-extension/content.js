/**
 * BGer Rulings Full-Text JSON Exporter — On-Page Content Script
 *
 * Injects a floating action bar directly onto search.bger.ch / bger.ch pages
 * so the user can start a full-text JSON download or export cached rulings
 * with one click without even opening the toolbar popup.
 */

(function () {
  if (document.getElementById('bger-json-exporter-bar')) return;

  const isAza = location.pathname.includes('/aza/');
  const isClir = location.pathname.includes('/clir/');
  if (!isAza && !isClir && !location.hostname.includes('bger.ch')) return;

  const bar = document.createElement('div');
  bar.id = 'bger-json-exporter-bar';
  bar.style.cssText = [
    'position: fixed',
    'bottom: 16px',
    'right: 16px',
    'z-index: 999999',
    'background: #0f172a',
    'color: #ffffff',
    'padding: 10px 14px',
    'border-radius: 10px',
    'box-shadow: 0 10px 25px rgba(0,0,0,0.25)',
    'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    'font-size: 12px',
    'display: flex',
    'align-items: center',
    'gap: 10px',
    'border: 1px solid #334155'
  ].join(';');

  const badge = document.createElement('span');
  badge.textContent = '+ BGer JSON';
  badge.style.cssText = 'background:#d52b1e;color:#fff;font-weight:700;padding:3px 7px;border-radius:5px;font-size:11px;';

  const statusText = document.createElement('span');
  statusText.textContent = isAza ? 'AZA Mode (2 yrs)' : 'BGE Mode (2024–2026)';
  statusText.style.cssText = 'color:#cbd5e1;max-width:220px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';

  const startBtn = document.createElement('button');
  startBtn.textContent = 'Download All Full-Text';
  startBtn.style.cssText = 'background:#d52b1e;color:#fff;border:none;border-radius:6px;padding:6px 10px;font-weight:600;cursor:pointer;font-size:11px;';

  const exportBtn = document.createElement('button');
  exportBtn.textContent = 'Export .JSON';
  exportBtn.style.cssText = 'background:#334155;color:#fff;border:none;border-radius:6px;padding:6px 10px;font-weight:600;cursor:pointer;font-size:11px;';

  startBtn.addEventListener('click', () => {
    const params = new URLSearchParams(location.search);
    const mode = isAza ? 'aza' : 'bge';
    const fromYearInput = document.querySelector('select[name="from_year"]');
    const toYearInput = document.querySelector('select[name="to_year"]');
    const queryInput = document.querySelector('textarea[name="query_words"], input[name="query_words"]');

    const config = {
      mode,
      fromYear: parseInt((fromYearInput && fromYearInput.value) || params.get('from_year') || '2024', 10),
      toYear: parseInt((toYearInput && toYearInput.value) || params.get('to_year') || '2026', 10),
      fromDate: params.get('from_date') || '27.11.2024',
      toDate: params.get('to_date') || '27.11.2026',
      queryWords: ((queryInput && queryInput.value) || params.get('query_words') || '').trim(),
      concurrency: 8,
      maxItems: 0,
      includeHtml: true
    };

    chrome.runtime.sendMessage({ action: 'START_JOB', config });
  });

  exportBtn.addEventListener('click', () => {
    const mode = isAza ? 'aza' : 'bge';
    statusText.textContent = 'Building JSON...';
    chrome.runtime.sendMessage({ action: 'GET_EXPORT_DATA', mode }, (resp) => {
      if (!resp || !resp.ok || !resp.rulings || resp.rulings.length === 0) {
        statusText.textContent = 'No cached rulings yet — click Download first';
        return;
      }
      const payload = {
        source: 'https://www.bger.ch / https://search.bger.ch',
        collection: mode === 'bge' ? 'Leitentscheide (BGE)' : 'Weitere Urteile ab 2000 (AZA)',
        exported_at: new Date().toISOString(),
        total_rulings_exported: resp.rulings.length,
        rulings: resp.rulings
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = mode === 'bge' ? 'bge_rulings_fulltext.json' : 'aza_rulings_fulltext.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      statusText.textContent = `Exported ${resp.rulings.length} rulings!`;
    });
  });

  bar.appendChild(badge);
  bar.appendChild(statusText);
  bar.appendChild(startBtn);
  bar.appendChild(exportBtn);
  document.body.appendChild(bar);

  setInterval(() => {
    const mode = isAza ? 'aza' : 'bge';
    chrome.runtime.sendMessage({ action: 'GET_STATE', mode }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.state) return;
      const st = resp.state;
      if (st.status === 'discovering' || st.status === 'downloading') {
        statusText.textContent = st.message;
        startBtn.disabled = true;
        startBtn.style.opacity = '0.5';
      } else {
        startBtn.disabled = false;
        startBtn.style.opacity = '1';
        if (resp.dbCount > 0 && st.status === 'idle') {
          statusText.textContent = `${resp.dbCount} rulings ready in DB`;
        } else if (st.status === 'completed') {
          statusText.textContent = `Done (${resp.dbCount} saved)`;
        }
      }
    });
  }, 1200);
})();
