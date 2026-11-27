# Swiss Federal Supreme Court (Bundesgericht) Rulings Dataset, CLI & Chrome Extension

This directory contains:
1. **Chrome Extension** (`./chrome-extension/`): A Manifest V3 Chrome Extension that downloads all BGE or AZA rulings with full text in the background (stored in IndexedDB so you can pause/resume anytime) and exports them to `.json` or `.jsonl`.
2. **Pre-Downloaded Full-Text BGE Dataset** (`./bge_rulings_2024_2026.json`, **34.81 MB**): All **526 Leading Decisions (`Leitentscheide / BGE`)** from 2024–2026 with full text and HTML.
3. **Standalone CLI Downloaders** (`./download_rulings.py` and `./download_rulings.js`).

---

## 1. Installing & Using the Chrome Extension

### Installation
1. Open Google Chrome (or Edge / Brave) and go to `chrome://extensions/`.
2. Enable **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked** (top-left).
4. Select the folder:
   `C:\Users\TAASIBH2\.gemini\antigravity\scratch\bger-rulings\chrome-extension`

### Features & How to Use
- **Toolbar Popup**: Click the Swiss cross extension icon (`BGer Rulings JSON Exporter`) in your browser toolbar:
  - Choose between **`Leitentscheide (BGE)`** (~526 decisions for 2024–2026) or **`Weitere Urteile ab 2000 (AZA)`** (~14,973 rulings for 27.11.2024–27.11.2026).
  - Auto-syncs date ranges and search keywords when you open it while viewing a `search.bger.ch` tab.
  - Automatically bypasses Eurospider's 100-result pagination cap (by slicing across divisions/years for BGE and recursively splitting date ranges for AZA).
  - Runs in a background service worker and saves each ruling to IndexedDB (`bger_exporter_db`), so you can close the popup, pause, resume, or click **Export .JSON** / **Export .JSONL** at any point.
- **Floating On-Page Bar**: When browsing `https://search.bger.ch/...` or `https://www.bger.ch/...`, a floating bar appears in the bottom-right corner (`+ BGer JSON`) letting you trigger **Download All Full-Text** and **Export .JSON** directly on the page.

---

## 2. Standalone CLI Scripts (Python & Node.js)

### Python (`download_rulings.py`)
```powershell
# Download all ~14,973 AZA rulings (resumable)
python download_rulings.py --mode aza --from-date 27.11.2024 --to-date 27.11.2026 --concurrency 10

# Or test with a smaller batch first (e.g. first 100 rulings)
python download_rulings.py --mode aza --from-date 27.11.2024 --to-date 27.11.2026 --max-items 100
```

### Node.js (`download_rulings.js`)
```powershell
# Download all ~14,973 AZA rulings (resumable)
node download_rulings.js --mode=aza --from-date=27.11.2024 --to-date=27.11.2026 --concurrency=10

# Or test with a smaller batch first (e.g. first 100 rulings)
node download_rulings.js --mode=aza --from-date=27.11.2024 --to-date=27.11.2026 --max-items=100
```
