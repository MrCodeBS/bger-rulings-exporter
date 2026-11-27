/**
 * BGer Rulings Full-Text JSON Exporter — Background Service Worker (Manifest V3)
 *
 * - Runs completely in the background even when the popup is closed.
 * - Bypasses Eurospider's 100-result pagination limit:
 *     * BGE mode slices across (year, court division/subcollection)
 *     * AZA mode recursively subdivides date windows down to single days
 * - Persists every downloaded ruling in IndexedDB ("bger_exporter_db") so downloads
 *   can be paused, resumed, or exported at any time without losing progress.
 * - Properly decodes ISO-8859-1 (windows-1252 / latin1) responses from search.bger.ch.
 */

const BGE_SUBCOLLECTIONS = [
  'c1', 'c2', 'c9A', 'c8A', 'c4', 'c5', 'c6A', 'c7A',
  'c6', 'c8', 'c9', 'c10', 'c7', 'c8TF', 'c9TF', 'cEVG'
];

const DB_NAME = 'bger_exporter_db';
const DB_VERSION = 1;
const STORE_NAME = 'rulings';

let jobState = {
  status: 'idle', // 'idle' | 'discovering' | 'downloading' | 'paused' | 'completed' | 'error'
  mode: 'bge',    // 'bge' | 'aza'
  fromYear: 2024,
  toYear: 2026,
  fromDate: '27.11.2024',
  toDate: '27.11.2026',
  queryWords: '',
  includeHtml: true,
  concurrency: 8,
  maxItems: 0, // 0 = all
  discoveredCount: 0,
  downloadedCount: 0,
  cachedCount: 0,
  failedCount: 0,
  totalToDownload: 0,
  message: 'Ready to start.',
  startedAt: null,
  updatedAt: null
};

let stopRequested = false;

// --- IndexedDB Helpers ---
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'doc_id' });
        store.createIndex('type', 'type', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbPutRuling(ruling) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(ruling);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

async function dbGetAllByType(type) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = type ? store.index('type').getAll(type) : store.getAll();
    req.onsuccess = () => { db.close(); resolve(req.result || []); };
    req.onerror = () => { db.close(); reject(req.error); };
  });
}

async function dbGetExistingKeys(type) {
  const items = await dbGetAllByType(type);
  const map = new Map();
  for (const it of items) {
    if (it && it.doc_id && it.full_text) {
      map.set(it.doc_id, true);
    }
  }
  return map;
}

async function dbClear(type) {
  const db = await openDb();
  if (!type) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }
  const items = await dbGetAllByType(type);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    for (const it of items) store.delete(it.doc_id);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

// --- Network & HTML Parsing Helpers ---
async function fetchHtml(url, retries = 3) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const resp = await fetch(url, {
        credentials: 'omit',
        headers: {
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = await resp.arrayBuffer();
      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      const encoding = ct.includes('utf-8') ? 'utf-8' : 'windows-1252';
      return new TextDecoder(encoding).decode(buf);
    } catch (err) {
      if (attempt >= retries) throw err;
      await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  return '';
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  const named = {
    '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'",
    '&auml;': 'ä', '&Auml;': 'Ä', '&ouml;': 'ö', '&Ouml;': 'Ö', '&uuml;': 'ü', '&Uuml;': 'Ü',
    '&szlig;': 'ß', '&eacute;': 'é', '&Eacute;': 'É', '&egrave;': 'è', '&Egrave;': 'È',
    '&ecirc;': 'ê', '&Ecirc;': 'Ê', '&agrave;': 'à', '&Agrave;': 'À', '&acirc;': 'â',
    '&Acirc;': 'Â', '&icirc;': 'î', '&Icirc;': 'Î', '&iuml;': 'ï', '&Iuml;': 'Ï',
    '&ocirc;': 'ô', '&Ocirc;': 'Ô', '&ugrave;': 'ù', '&Ugrave;': 'Ù', '&ucirc;': 'û',
    '&Ucirc;': 'Û', '&ccedil;': 'ç', '&Ccedil;': 'Ç', '&ndash;': '–', '&mdash;': '—',
    '&laquo;': '«', '&raquo;': '»', '&sect;': '§', '&deg;': '°'
  };
  return str
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&[a-zA-Z]+;/g, (m) => named[m] !== undefined ? named[m] : m);
}

function htmlToPlainText(html) {
  if (!html) return '';
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  text = decodeHtmlEntities(text);
  return text
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cleanInlineText(html) {
  return htmlToPlainText(html).replace(/\s+/g, ' ').trim();
}

function extractMainContentHtml(docHtml) {
  const startMarker = '<div id="highlight_content" class="box">';
  const startIdx = docHtml.indexOf(startMarker);
  if (startIdx === -1) return docHtml;
  const contentStart = docHtml.indexOf('<div class="content">', startIdx);
  const endMarker = '<div class="box_bottom_2ndline"></div>';
  const endIdx = docHtml.indexOf(endMarker, contentStart !== -1 ? contentStart : startIdx);
  if (contentStart !== -1 && endIdx !== -1) {
    let slice = docHtml.slice(contentStart + '<div class="content">'.length, endIdx).trim();
    if (slice.endsWith('</div>')) slice = slice.slice(0, -6).trim();
    return slice;
  }
  return docHtml.slice(startIdx);
}

function parseBgeMetaFromUrt(urtText) {
  const caseMatch = urtText.match(/\b(\d+[A-Z]_\d+\/\d{4})\b/);
  const caseNumber = caseMatch ? caseMatch[1] : null;

  let dateStr = null;
  const dateMatch = urtText.match(/(?:vom|du|del)\s+(\d{1,2}\.?\s+[A-Za-zäöüéèêà]+\s+\d{4})/i);
  if (dateMatch) dateStr = dateMatch[1].trim();

  let division = null;
  const divMatchDe = urtText.match(/Urteil der\s+(.+?)\s+i\.S\./i);
  const divMatchFr = urtText.match(/arrêt de la\s+(.+?)\s+dans la cause/i);
  const divMatchIt = urtText.match(/sentenza della\s+(.+?)\s+nella causa/i);
  if (divMatchDe) division = divMatchDe[1].trim();
  else if (divMatchFr) division = divMatchFr[1].trim();
  else if (divMatchIt) division = divMatchIt[1].trim();

  return { caseNumber, decisionDateText: dateStr, division };
}

function parseBgeSearchPage(html, pageNum, sliceMeta = {}) {
  let totalCount = 0;
  const countMatch = html.match(/(\d+)\s+Leitentscheid/);
  if (countMatch) totalCount = parseInt(countMatch[1], 10);

  const items = [];
  const olMatch = html.match(/<div class="ranklist_content">\s*<ol[^>]*>([\s\S]*?)<\/ol>\s*<\/div>/);
  if (!olMatch) return { totalCount, items };

  const listHtml = olMatch[1];
  const liRegex = /<li>([\s\S]*?)<\/li>/g;
  let liMatch;
  while ((liMatch = liRegex.exec(listHtml)) !== null) {
    const liBody = liMatch[1];
    const titleMatch = liBody.match(/<span class="rank_title">[\s\S]*?<a href="([^"]+)"[^>]*>([^<]+)<\/a>\s*<\/span>/);
    if (!titleMatch) continue;
    const rawHref = decodeHtmlEntities(titleMatch[1]);
    const bgeRef = cleanInlineText(titleMatch[2]);

    const docIdMatch = rawHref.match(/highlight_docid=([^&]+)/);
    const docId = docIdMatch ? decodeURIComponent(docIdMatch[1]) : bgeRef;

    const urtMatch = liBody.match(/<div class="urt[^"]*">([\s\S]*?)<\/div>/);
    const urtText = urtMatch ? cleanInlineText(urtMatch[1]) : '';

    const regMatch = liBody.match(/<div class="regeste[^"]*">([\s\S]*?)<\/div>/);
    let regestePreview = regMatch ? cleanInlineText(regMatch[1]) : '';
    regestePreview = regestePreview.replace(/^Regeste\s*\[\s*D\s*,\s*F\s*,\s*I\s*\]\s*/i, '').trim();

    const { caseNumber, decisionDateText, division } = parseBgeMetaFromUrt(urtText);
    const printUrl = `https://search.bger.ch/ext/eurospider/live/de/php/clir/http/index.php?lang=de&type=show_document&highlight_docid=${encodeURIComponent(docId)}&print=yes`;

    items.push({
      type: 'BGE',
      doc_id: docId,
      bge_reference: `BGE ${bgeRef}`,
      year: sliceMeta.year || null,
      subcollection: sliceMeta.sub || null,
      case_number: caseNumber,
      decision_date: decisionDateText,
      division: division,
      header_summary: urtText,
      regeste_preview: regestePreview,
      url: rawHref,
      print_url: printUrl,
      search_page: pageNum
    });
  }

  return { totalCount, items };
}

function parseAzaSearchPage(html, pageNum) {
  let totalCount = 0;
  const countMatch = html.match(/(\d+)\s+Urteil/);
  if (countMatch) totalCount = parseInt(countMatch[1], 10);

  const items = [];
  const olMatch = html.match(/<div class="ranklist_content">\s*<ol[^>]*>([\s\S]*?)<\/ol>\s*<\/div>/);
  if (!olMatch) return { totalCount, items };

  const listHtml = olMatch[1];
  const liRegex = /<li>([\s\S]*?)<\/li>/g;
  let liMatch;
  while ((liMatch = liRegex.exec(listHtml)) !== null) {
    const liBody = liMatch[1];
    const titleMatch = liBody.match(/<span class="rank_title">[\s\S]*?<a href="([^"]+)"[^>]*>([^<]+)<\/a>\s*<\/span>/);
    if (!titleMatch) continue;
    const rawHref = decodeHtmlEntities(titleMatch[1]);
    const titleText = cleanInlineText(titleMatch[2]);

    const docIdMatch = rawHref.match(/highlight_docid=([^&]+)/);
    const docId = docIdMatch ? decodeURIComponent(docIdMatch[1]) : titleText;

    const parts = titleText.split(/\s+/);
    const decisionDate = parts[0] || null;
    const caseNumber = parts.slice(1).join(' ') || null;

    const courtMatch = liBody.match(/<div class="court[^"]*">([\s\S]*?)<\/div>/);
    const subjectMatch = liBody.match(/<div class="subject[^"]*">([\s\S]*?)<\/div>/);
    const objectMatch = liBody.match(/<div class="object[^"]*">([\s\S]*?)<\/div>/);

    const division = courtMatch ? cleanInlineText(courtMatch[1]) : null;
    const subject = subjectMatch ? cleanInlineText(subjectMatch[1]) : null;
    const objectText = objectMatch ? cleanInlineText(objectMatch[1]) : null;

    const printUrl = `https://search.bger.ch/ext/eurospider/live/de/php/aza/http/index.php?lang=de&type=show_document&highlight_docid=${encodeURIComponent(docId)}&print=yes`;

    items.push({
      type: 'AZA',
      doc_id: docId,
      case_number: caseNumber,
      decision_date: decisionDate,
      division: division,
      subject: subject,
      object: objectText,
      url: rawHref,
      print_url: printUrl,
      search_page: pageNum
    });
  }

  return { totalCount, items };
}

function enrichItem(item, docHtml, isBge, includeHtml) {
  const contentHtml = extractMainContentHtml(docHtml);
  const fullText = htmlToPlainText(contentHtml);

  if (isBge) {
    const regMatch = contentHtml.match(/<div id="regeste"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/i);
    item.regeste = regMatch
      ? cleanInlineText(regMatch[1].replace(/<div class="big bold">Regeste<\/div>/i, ''))
      : item.regeste_preview;

    if (!item.case_number || !item.decision_date || !item.division) {
      const { caseNumber, decisionDateText, division } = parseBgeMetaFromUrt(fullText.slice(0, 1200));
      if (!item.case_number && caseNumber) item.case_number = caseNumber;
      if (!item.decision_date && decisionDateText) item.decision_date = decisionDateText;
      if (!item.division && division) item.division = division;
    }
  }

  item.full_text = fullText;
  if (includeHtml) {
    item.content_html = contentHtml;
  }
  return item;
}

async function runPool(items, concurrency, workerFn) {
  let index = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (!stopRequested) {
      const current = index++;
      if (current >= items.length) break;
      await workerFn(items[current], current);
    }
  });
  await Promise.all(workers);
}

function parseSwissDate(dStr) {
  const [d, m, y] = dStr.split('.').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function formatSwissDate(dt) {
  const d = String(dt.getUTCDate()).padStart(2, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const y = dt.getUTCFullYear();
  return `${d}.${m}.${y}`;
}

async function discoverBgeItems(fromYear, toYear, queryWords, concurrency, maxItems) {
  const slices = [];
  for (let yr = toYear; yr >= fromYear; yr--) {
    for (const sub of BGE_SUBCOLLECTIONS) {
      slices.push({ year: yr, sub });
    }
  }

  const qEnc = encodeURIComponent(queryWords || '');
  const sliceResults = new Map();

  await runPool(slices, concurrency, async (slice) => {
    if (stopRequested) return;
    const url1 = `https://search.bger.ch/ext/eurospider/live/de/php/clir/http/index.php?lang=de&type=simple_query&page=1&from_year=${slice.year}&to_year=${slice.year}&subcollection_${slice.sub}=on&query_words=${qEnc}`;
    const html1 = await fetchHtml(url1);
    const parsed1 = parseBgeSearchPage(html1, 1, slice);
    if (parsed1.totalCount === 0 || parsed1.items.length === 0) return;

    const totalPages = Math.min(Math.ceil(parsed1.totalCount / 10), 10);
    const items = [...parsed1.items];
    for (let p = 2; p <= totalPages; p++) {
      if (stopRequested) break;
      const urlP = `https://search.bger.ch/ext/eurospider/live/de/php/clir/http/index.php?lang=de&type=simple_query&page=${p}&from_year=${slice.year}&to_year=${slice.year}&subcollection_${slice.sub}=on&query_words=${qEnc}`;
      const htmlP = await fetchHtml(urlP);
      const parsedP = parseBgeSearchPage(htmlP, p, slice);
      items.push(...parsedP.items);
    }
    sliceResults.set(`${slice.year}_${slice.sub}`, items);

    let countSoFar = 0;
    for (const arr of sliceResults.values()) countSoFar += arr.length;
    jobState.discoveredCount = countSoFar;
    jobState.message = `Discovering BGE index (${countSoFar} found)...`;
  });

  const allItems = [];
  const seenIds = new Set();
  for (const slice of slices) {
    const items = sliceResults.get(`${slice.year}_${slice.sub}`) || [];
    for (const it of items) {
      if (!seenIds.has(it.doc_id)) {
        seenIds.add(it.doc_id);
        allItems.push(it);
        if (maxItems > 0 && allItems.length >= maxItems) return allItems;
      }
    }
  }
  return allItems;
}

async function discoverAzaItems(fromDateStr, toDateStr, queryWords, maxItems) {
  const allItems = [];
  const seenIds = new Set();
  const qEnc = encodeURIComponent(queryWords || '');

  async function collectRange(startDt, endDt) {
    if (stopRequested) return;
    if (maxItems > 0 && allItems.length >= maxItems) return;

    const fStr = formatSwissDate(startDt);
    const tStr = formatSwissDate(endDt);
    const url1 = `https://search.bger.ch/ext/eurospider/live/de/php/aza/http/index.php?lang=de&type=simple_query&page=1&from_date=${fStr}&to_date=${tStr}&sort=relevance&insertion_date=&top_subcollection_aza=all&query_words=${qEnc}`;
    const html1 = await fetchHtml(url1);
    const parsed1 = parseAzaSearchPage(html1, 1);

    if (parsed1.totalCount === 0) return;

    const diffDays = Math.round((endDt - startDt) / 86400000);
    if (parsed1.totalCount > 100 && diffDays > 0) {
      const midDays = Math.floor(diffDays / 2);
      const midDt1 = new Date(startDt.getTime() + midDays * 86400000);
      const midDt2 = new Date(midDt1.getTime() + 86400000);
      await collectRange(midDt2, endDt);
      await collectRange(startDt, midDt1);
      return;
    }

    const totalPages = Math.min(Math.ceil(parsed1.totalCount / 10), 10);
    const rangeItems = [...parsed1.items];
    for (let p = 2; p <= totalPages; p++) {
      if (stopRequested) break;
      if (maxItems > 0 && allItems.length + rangeItems.length >= maxItems) break;
      const urlP = `https://search.bger.ch/ext/eurospider/live/de/php/aza/http/index.php?lang=de&type=simple_query&page=${p}&from_date=${fStr}&to_date=${tStr}&sort=relevance&insertion_date=&top_subcollection_aza=all&query_words=${qEnc}`;
      const htmlP = await fetchHtml(urlP);
      const parsedP = parseAzaSearchPage(htmlP, p);
      rangeItems.push(...parsedP.items);
    }

    for (const it of rangeItems) {
      if (!seenIds.has(it.doc_id)) {
        seenIds.add(it.doc_id);
        allItems.push(it);
        if (maxItems > 0 && allItems.length >= maxItems) break;
      }
    }
    jobState.discoveredCount = allItems.length;
    jobState.message = `Discovering AZA index: ${allItems.length} rulings (${fStr} – ${tStr})...`;
  }

  await collectRange(parseSwissDate(fromDateStr), parseSwissDate(toDateStr));
  return allItems;
}

async function startJob(config) {
  if (jobState.status === 'discovering' || jobState.status === 'downloading') {
    return;
  }
  stopRequested = false;
  const isBge = config.mode === 'bge';
  const dbType = isBge ? 'BGE' : 'AZA';

  Object.assign(jobState, {
    status: 'discovering',
    mode: config.mode,
    fromYear: parseInt(config.fromYear, 10) || 2024,
    toYear: parseInt(config.toYear, 10) || 2026,
    fromDate: config.fromDate || '27.11.2024',
    toDate: config.toDate || '27.11.2026',
    queryWords: config.queryWords || '',
    includeHtml: config.includeHtml !== false,
    concurrency: parseInt(config.concurrency, 10) || 8,
    maxItems: parseInt(config.maxItems, 10) || 0,
    discoveredCount: 0,
    downloadedCount: 0,
    cachedCount: 0,
    failedCount: 0,
    totalToDownload: 0,
    message: 'Starting search index discovery...',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });

  try {
    const existingKeys = await dbGetExistingKeys(dbType);
    jobState.cachedCount = existingKeys.size;

    const allItems = isBge
      ? await discoverBgeItems(jobState.fromYear, jobState.toYear, jobState.queryWords, jobState.concurrency, jobState.maxItems)
      : await discoverAzaItems(jobState.fromDate, jobState.toDate, jobState.queryWords, jobState.maxItems);

    if (stopRequested) {
      jobState.status = 'paused';
      jobState.message = `Paused during index discovery (${allItems.length} discovered).`;
      return;
    }

    jobState.discoveredCount = allItems.length;
    const toDownload = allItems.filter(it => !existingKeys.has(it.doc_id));
    jobState.totalToDownload = toDownload.length;
    jobState.status = 'downloading';
    jobState.message = `Downloading full text for ${toDownload.length} rulings (${existingKeys.size} cached)...`;

    await runPool(toDownload, jobState.concurrency, async (item) => {
      if (stopRequested) return;
      try {
        const docHtml = await fetchHtml(item.print_url);
        const enriched = enrichItem(item, docHtml, isBge, jobState.includeHtml);
        await dbPutRuling(enriched);
        jobState.downloadedCount++;
        jobState.cachedCount++;
      } catch (err) {
        jobState.failedCount++;
        console.error('Failed to fetch ruling:', item.doc_id, err);
      }
      jobState.updatedAt = new Date().toISOString();
      jobState.message = `Downloaded ${jobState.downloadedCount}/${jobState.totalToDownload} (Total saved: ${jobState.cachedCount})`;
    });

    if (stopRequested) {
      jobState.status = 'paused';
      jobState.message = `Paused. ${jobState.cachedCount} rulings saved in database (ready to resume or export).`;
    } else {
      jobState.status = 'completed';
      jobState.message = `Completed! ${jobState.cachedCount} rulings saved with full text. Ready to export JSON.`;
    }
  } catch (err) {
    jobState.status = 'error';
    jobState.message = `Error: ${err.message}`;
  }
}

// --- Message Listener ---
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'GET_STATE') {
    const dbType = (msg.mode || jobState.mode) === 'bge' ? 'BGE' : 'AZA';
    dbGetExistingKeys(dbType).then((map) => {
      sendResponse({ state: jobState, dbCount: map.size });
    }).catch(() => {
      sendResponse({ state: jobState, dbCount: jobState.cachedCount });
    });
    return true;
  }

  if (msg.action === 'START_JOB') {
    startJob(msg.config);
    sendResponse({ ok: true, state: jobState });
    return false;
  }

  if (msg.action === 'STOP_JOB') {
    stopRequested = true;
    jobState.message = 'Stopping after current active requests finish...';
    sendResponse({ ok: true, state: jobState });
    return false;
  }

  if (msg.action === 'CLEAR_CACHE') {
    const dbType = msg.mode === 'bge' ? 'BGE' : (msg.mode === 'aza' ? 'AZA' : null);
    dbClear(dbType).then(() => {
      jobState.cachedCount = 0;
      jobState.downloadedCount = 0;
      jobState.message = `Cleared cached ${dbType || 'all'} rulings.`;
      sendResponse({ ok: true, state: jobState });
    });
    return true;
  }

  if (msg.action === 'GET_EXPORT_DATA') {
    const dbType = msg.mode === 'bge' ? 'BGE' : 'AZA';
    dbGetAllByType(dbType).then((rulings) => {
      sendResponse({ ok: true, rulings, state: jobState });
    }).catch((err) => {
      sendResponse({ ok: false, error: err.message });
    });
    return true;
  }
});
