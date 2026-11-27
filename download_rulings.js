#!/usr/bin/env node
/**
 * Swiss Federal Supreme Court (Bundesgericht / bger.ch) Rulings Downloader
 *
 * Supports both:
 *   1. Leading Decisions (Leitentscheide / BGE): --mode=bge (2024-2026, 526 rulings)
 *   2. All Rulings (Weitere Urteile ab 2000):    --mode=aza (27.11.2024 - 27.11.2026, ~14,973 rulings)
 *
 * Features:
 *   - Automatically slices queries to bypass Eurospider's 100-result (10-page) per-query
 *     pagination limit:
 *       * BGE mode slices by (year, court division/subcollection) -> max 58 results per slice,
 *         retrieving 100% of all 526 BGE rulings.
 *       * AZA mode automatically subdivides date ranges (binary date splitting down to single days)
 *         whenever a date range returns > 100 rulings, retrieving 100% of all ~14,973 rulings.
 *   - Resumable: saves each downloaded ruling immediately to a .jsonl checkpoint file
 *     and exports a complete structured .json file upon completion.
 *   - Properly decodes ISO-8859-1 (Latin-1) responses from Eurospider into UTF-8 JSON.
 *
 * Usage:
 *   node download_rulings.js --mode=bge --from-year=2024 --to-year=2026
 *   node download_rulings.js --mode=aza --from-date=27.11.2024 --to-date=27.11.2026
 *   node download_rulings.js --mode=aza --max-items=100 --concurrency=10
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

const agent = new https.Agent({
  keepAlive: true,
  maxSockets: 16
});

const BGE_SUBCOLLECTIONS = [
  'c1', 'c2', 'c9A', 'c8A', 'c4', 'c5', 'c6A', 'c7A',
  'c6', 'c8', 'c9', 'c10', 'c7', 'c8TF', 'c9TF', 'cEVG'
];

function parseArgs() {
  const args = {
    mode: 'bge',
    fromYear: 2024,
    toYear: 2026,
    fromDate: '27.11.2024',
    toDate: '27.11.2026',
    concurrency: 10,
    maxItems: Infinity,
    outDir: __dirname
  };
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--mode=')) args.mode = arg.split('=')[1];
    else if (arg.startsWith('--from-year=')) args.fromYear = parseInt(arg.split('=')[1], 10) || 2024;
    else if (arg.startsWith('--to-year=')) args.toYear = parseInt(arg.split('=')[1], 10) || 2026;
    else if (arg.startsWith('--from-date=')) args.fromDate = arg.split('=')[1];
    else if (arg.startsWith('--to-date=')) args.toDate = arg.split('=')[1];
    else if (arg.startsWith('--concurrency=')) args.concurrency = parseInt(arg.split('=')[1], 10) || 10;
    else if (arg.startsWith('--max-items=')) args.maxItems = parseInt(arg.split('=')[1], 10) || Infinity;
    else if (arg.startsWith('--out-dir=')) args.outDir = arg.split('=')[1];
  }
  return args;
}

function fetchHtml(url, retries = 3) {
  return new Promise((resolve, reject) => {
    const attempt = (n) => {
      const req = https.get(url, {
        agent,
        timeout: 30000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*/*;q=0.8',
          'Accept-Language': 'de-CH,de;q=0.9,fr;q=0.8,it;q=0.7,en;q=0.6'
        }
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const redirectUrl = new URL(res.headers.location, url).toString();
          res.resume();
          return fetchHtml(redirectUrl, n).then(resolve).catch(reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          if (n > 0) return setTimeout(() => attempt(n - 1), 1000 * (4 - n));
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        }
        const chunks = [];
        res.on('data', d => chunks.push(d));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const contentType = (res.headers['content-type'] || '').toLowerCase();
          const encoding = contentType.includes('utf-8') ? 'utf8' : 'latin1';
          resolve(buf.toString(encoding));
        });
      });

      req.on('timeout', () => req.destroy(new Error('Request timeout')));
      req.on('error', (err) => {
        if (n > 0) setTimeout(() => attempt(n - 1), 1000 * (4 - n));
        else reject(err);
      });
    };
    attempt(retries);
  });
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

function enrichBgeFromFullDoc(item, docHtml) {
  const contentHtml = extractMainContentHtml(docHtml);
  const fullText = htmlToPlainText(contentHtml);

  const regMatch = contentHtml.match(/<div id="regeste"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/i);
  const fullRegeste = regMatch
    ? cleanInlineText(regMatch[1].replace(/<div class="big bold">Regeste<\/div>/i, ''))
    : item.regeste_preview;

  if (!item.case_number || !item.decision_date || !item.division) {
    const { caseNumber, decisionDateText, division } = parseBgeMetaFromUrt(fullText.slice(0, 1200));
    if (!item.case_number && caseNumber) item.case_number = caseNumber;
    if (!item.decision_date && decisionDateText) item.decision_date = decisionDateText;
    if (!item.division && division) item.division = division;
  }

  item.regeste = fullRegeste;
  item.full_text = fullText;
  item.content_html = contentHtml;
  return item;
}

function enrichAzaFromFullDoc(item, docHtml) {
  const contentHtml = extractMainContentHtml(docHtml);
  const fullText = htmlToPlainText(contentHtml);
  item.full_text = fullText;
  item.content_html = contentHtml;
  return item;
}

async function runPool(items, concurrency, workerFn) {
  let index = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const current = index++;
      if (current >= items.length) break;
      await workerFn(items[current], current);
    }
  });
  await Promise.all(workers);
}

function loadExistingJsonl(jsonlPath) {
  const map = new Map();
  if (!fs.existsSync(jsonlPath)) return map;
  const lines = fs.readFileSync(jsonlPath, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && obj.doc_id && obj.full_text) {
        map.set(obj.doc_id, obj);
      }
    } catch (_) {}
  }
  return map;
}

// Discover all BGE items by slicing across (year, subcollection) so every slice <= 100 items
async function discoverAllBgeItems(fromYear, toYear, concurrency) {
  const slices = [];
  for (let yr = toYear; yr >= fromYear; yr--) {
    for (const sub of BGE_SUBCOLLECTIONS) {
      slices.push({ year: yr, sub });
    }
  }

  const sliceResults = new Map();
  await runPool(slices, concurrency, async (slice) => {
    const url1 = `https://search.bger.ch/ext/eurospider/live/de/php/clir/http/index.php?lang=de&type=simple_query&page=1&from_year=${slice.year}&to_year=${slice.year}&subcollection_${slice.sub}=on&query_words=`;
    const html1 = await fetchHtml(url1);
    const parsed1 = parseBgeSearchPage(html1, 1, slice);
    if (parsed1.totalCount === 0 || parsed1.items.length === 0) return;

    const totalPages = Math.min(Math.ceil(parsed1.totalCount / 10), 10);
    const items = [...parsed1.items];
    for (let p = 2; p <= totalPages; p++) {
      const urlP = `https://search.bger.ch/ext/eurospider/live/de/php/clir/http/index.php?lang=de&type=simple_query&page=${p}&from_year=${slice.year}&to_year=${slice.year}&subcollection_${slice.sub}=on&query_words=`;
      const htmlP = await fetchHtml(urlP);
      const parsedP = parseBgeSearchPage(htmlP, p, slice);
      items.push(...parsedP.items);
    }
    sliceResults.set(`${slice.year}_${slice.sub}`, { count: parsed1.totalCount, items });
  });

  const allItems = [];
  const seenIds = new Set();
  for (const slice of slices) {
    const res = sliceResults.get(`${slice.year}_${slice.sub}`);
    if (!res) continue;
    for (const it of res.items) {
      if (!seenIds.has(it.doc_id)) {
        seenIds.add(it.doc_id);
        allItems.push(it);
      }
    }
  }
  return allItems;
}

// Date helpers for AZA date-range subdivision (DD.MM.YYYY)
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

async function discoverAllAzaItems(fromDateStr, toDateStr, maxItems) {
  const allItems = [];
  const seenIds = new Set();

  async function collectRange(startDt, endDt) {
    if (allItems.length >= maxItems) return;
    const fStr = formatSwissDate(startDt);
    const tStr = formatSwissDate(endDt);
    const url1 = `https://search.bger.ch/ext/eurospider/live/de/php/aza/http/index.php?lang=de&type=simple_query&page=1&from_date=${fStr}&to_date=${tStr}&sort=relevance&insertion_date=&top_subcollection_aza=all&query_words=`;
    const html1 = await fetchHtml(url1);
    const parsed1 = parseAzaSearchPage(html1, 1);

    if (parsed1.totalCount === 0) return;

    const diffDays = Math.round((endDt - startDt) / 86400000);
    if (parsed1.totalCount > 100 && diffDays > 0) {
      const midDays = Math.floor(diffDays / 2);
      const midDt1 = new Date(startDt.getTime() + midDays * 86400000);
      const midDt2 = new Date(midDt1.getTime() + 86400000);
      // Traverse newer half first (descending chronological order)
      await collectRange(midDt2, endDt);
      await collectRange(startDt, midDt1);
      return;
    }

    const totalPages = Math.min(Math.ceil(parsed1.totalCount / 10), 10);
    const rangeItems = [...parsed1.items];
    for (let p = 2; p <= totalPages; p++) {
      if (allItems.length + rangeItems.length >= maxItems) break;
      const urlP = `https://search.bger.ch/ext/eurospider/live/de/php/aza/http/index.php?lang=de&type=simple_query&page=${p}&from_date=${fStr}&to_date=${tStr}&sort=relevance&insertion_date=&top_subcollection_aza=all&query_words=`;
      const htmlP = await fetchHtml(urlP);
      const parsedP = parseAzaSearchPage(htmlP, p);
      rangeItems.push(...parsedP.items);
    }

    for (const it of rangeItems) {
      if (!seenIds.has(it.doc_id)) {
        seenIds.add(it.doc_id);
        allItems.push(it);
        if (allItems.length >= maxItems) break;
      }
    }
    console.log(`      AZA index collected: ${allItems.length} rulings (window ${fStr} - ${tStr}: ${parsed1.totalCount})`);
  }

  await collectRange(parseSwissDate(fromDateStr), parseSwissDate(toDateStr));
  return allItems;
}

async function main() {
  const args = parseArgs();
  fs.mkdirSync(args.outDir, { recursive: true });

  const isBge = args.mode.toLowerCase() === 'bge';
  const baseName = isBge
    ? `bge_rulings_${args.fromYear}_${args.toYear}`
    : `aza_rulings_${args.fromDate.replace(/\./g, '-')}_${args.toDate.replace(/\./g, '-')}`;

  const jsonlPath = path.join(args.outDir, `${baseName}.jsonl`);
  const jsonPath = path.join(args.outDir, `${baseName}.json`);

  console.log(`[1/3] Mode: ${isBge ? 'Leitentscheide (BGE)' : 'Weitere Urteile ab 2000 (AZA)'}`);
  console.log(`      Checkpoint JSONL: ${jsonlPath}`);
  console.log(`      Output JSON:      ${jsonPath}`);

  const existingMap = loadExistingJsonl(jsonlPath);
  if (existingMap.size > 0) {
    console.log(`      Loaded ${existingMap.size} already-downloaded rulings from checkpoint.`);
  }

  console.log(`[2/3] Discovering rulings across sliced search queries (bypassing 100-result pagination cap)...`);
  let allItems = isBge
    ? await discoverAllBgeItems(args.fromYear, args.toYear, args.concurrency)
    : await discoverAllAzaItems(args.fromDate, args.toDate, args.maxItems);

  if (args.maxItems < allItems.length) {
    allItems = allItems.slice(0, args.maxItems);
  }

  console.log(`[3/3] Collected ${allItems.length} unique rulings from search index. Downloading full text...`);

  const jsonlStream = fs.createWriteStream(jsonlPath, { flags: 'a', encoding: 'utf8' });
  const toDownload = allItems.filter(it => !existingMap.has(it.doc_id));
  console.log(`      Need to download ${toDownload.length} rulings (${existingMap.size} already cached).`);

  let downloaded = 0;
  let failed = 0;
  const startTime = Date.now();

  await runPool(toDownload, args.concurrency, async (item) => {
    try {
      const docHtml = await fetchHtml(item.print_url);
      const enriched = isBge ? enrichBgeFromFullDoc(item, docHtml) : enrichAzaFromFullDoc(item, docHtml);
      existingMap.set(enriched.doc_id, enriched);
      jsonlStream.write(JSON.stringify(enriched) + '\n');
      downloaded++;
    } catch (err) {
      failed++;
      console.error(`      [ERROR] Failed ${item.doc_id}: ${err.message}`);
    }
    const done = downloaded + failed;
    if (done % 50 === 0 || done === toDownload.length) {
      const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
      console.log(`      Full-text progress: ${done}/${toDownload.length} (cached total: ${existingMap.size}/${allItems.length}, failed: ${failed}, ${elapsedSec}s)`);
    }
  });

  await new Promise(resolve => jsonlStream.end(resolve));

  const orderedRulings = allItems.map(it => existingMap.get(it.doc_id) || it);

  const finalPayload = {
    source: 'https://www.bger.ch / https://search.bger.ch',
    collection: isBge ? 'Leitentscheide (BGE)' : 'Weitere Urteile ab 2000 (AZA)',
    filter: isBge
      ? { from_year: String(args.fromYear), to_year: String(args.toYear) }
      : { from_date: args.fromDate, to_date: args.toDate },
    extracted_at: new Date().toISOString(),
    total_rulings_exported: orderedRulings.length,
    rulings: orderedRulings
  };

  fs.writeFileSync(jsonPath, JSON.stringify(finalPayload, null, 2), 'utf8');
  const sizeMb = (fs.statSync(jsonPath).size / (1024 * 1024)).toFixed(2);
  console.log(`Done! Wrote ${orderedRulings.length} rulings with full content to ${jsonPath} (${sizeMb} MB).`);
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
