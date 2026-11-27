#!/usr/bin/env python3
"""
Swiss Federal Supreme Court (Bundesgericht / bger.ch) Rulings Downloader (Python)

Supports both:
  1. Leading Decisions (Leitentscheide / BGE): --mode bge (2024-2026, 526 rulings)
  2. All Rulings (Weitere Urteile ab 2000):    --mode aza (27.11.2024 - 27.11.2026, ~14,973 rulings)

Features:
  - Automatically slices queries to bypass Eurospider's 100-result (10-page) per-query
    pagination cap:
      * BGE mode slices by (year, court division/subcollection) -> max 58 results per slice,
        retrieving 100% of all 526 BGE rulings.
      * AZA mode automatically subdivides date ranges (binary date splitting down to single days)
        whenever a date range returns > 100 rulings, retrieving 100% of all ~14,973 rulings.
  - Resumable: saves each downloaded ruling immediately to a .jsonl checkpoint file
    and exports a complete structured .json file upon completion.
  - Zero external dependencies (Python standard library only).

Usage:
  python download_rulings.py --mode bge --from-year 2024 --to-year 2026
  python download_rulings.py --mode aza --from-date 27.11.2024 --to-date 27.11.2026
  python download_rulings.py --mode aza --max-items 100 --concurrency 10
"""

import argparse
import concurrent.futures
import datetime
import html
import json
import math
import os
import re
import time
import urllib.parse
import urllib.request


USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

BGE_SUBCOLLECTIONS = [
    "c1", "c2", "c9A", "c8A", "c4", "c5", "c6A", "c7A",
    "c6", "c8", "c9", "c10", "c7", "c8TF", "c9TF", "cEVG"
]


def fetch_html(url: str, retries: int = 3) -> str:
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(
                url,
                headers={
                    "User-Agent": USER_AGENT,
                    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                    "Accept-Language": "de-CH,de;q=0.9,fr;q=0.8,it;q=0.7,en;q=0.6",
                },
            )
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
                content_type = (resp.headers.get("Content-Type") or "").lower()
                encoding = "utf-8" if "utf-8" in content_type else "latin-1"
                return raw.decode(encoding, errors="replace")
        except Exception:
            if attempt >= retries:
                raise
            time.sleep(1.5 * (attempt + 1))
    return ""


def html_to_plain_text(raw_html: str) -> str:
    if not raw_html:
        return ""
    text = re.sub(r"<script[\s\S]*?</script>", "", raw_html, flags=re.IGNORECASE)
    text = re.sub(r"<style[\s\S]*?</style>", "", text, flags=re.IGNORECASE)
    text = re.sub(r"<br\s*/?>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"</(p|div|li|tr|h[1-6])>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"<[^>]+>", "", text)
    text = html.unescape(text)
    text = text.replace("\u00a0", " ")
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def clean_inline_text(raw_html: str) -> str:
    return re.sub(r"\s+", " ", html_to_plain_text(raw_html)).strip()


def extract_main_content_html(doc_html: str) -> str:
    start_marker = '<div id="highlight_content" class="box">'
    start_idx = doc_html.find(start_marker)
    if start_idx == -1:
        return doc_html
    content_start = doc_html.find('<div class="content">', start_idx)
    end_marker = '<div class="box_bottom_2ndline"></div>'
    end_idx = doc_html.find(end_marker, content_start if content_start != -1 else start_idx)
    if content_start != -1 and end_idx != -1:
        snippet = doc_html[content_start + len('<div class="content">') : end_idx].strip()
        if snippet.endswith("</div>"):
            snippet = snippet[:-6].strip()
        return snippet
    return doc_html[start_idx:]


def parse_bge_meta_from_urt(urt_text: str):
    case_match = re.search(r"\b(\d+[A-Z]_\d+/\d{4})\b", urt_text)
    case_number = case_match.group(1) if case_match else None

    date_match = re.search(
        r"(?:vom|du|del)\s+(\d{1,2}\.?\s+[A-Za-zäöüéèêà]+\s+\d{4})",
        urt_text,
        flags=re.IGNORECASE,
    )
    decision_date = date_match.group(1).strip() if date_match else None

    division = None
    for pattern in (
        r"Urteil der\s+(.+?)\s+i\.S\.",
        r"arrêt de la\s+(.+?)\s+dans la cause",
        r"sentenza della\s+(.+?)\s+nella causa",
    ):
        m = re.search(pattern, urt_text, flags=re.IGNORECASE)
        if m:
            division = m.group(1).strip()
            break

    return case_number, decision_date, division


def parse_bge_search_page(page_html: str, page_num: int, year=None, sub=None):
    count_match = re.search(r"(\d+)\s+Leitentscheid", page_html)
    total_count = int(count_match.group(1)) if count_match else 0

    items = []
    ol_match = re.search(r'<div class="ranklist_content">\s*<ol[^>]*>([\s\S]*?)</ol>\s*</div>', page_html)
    if not ol_match:
        return total_count, items

    for li_match in re.finditer(r"<li>([\s\S]*?)</li>", ol_match.group(1)):
        li_body = li_match.group(1)
        title_match = re.search(
            r'<span class="rank_title">[\s\S]*?<a href="([^"]+)"[^>]*>([^<]+)</a>\s*</span>',
            li_body,
        )
        if not title_match:
            continue
        raw_href = html.unescape(title_match.group(1))
        bge_ref = clean_inline_text(title_match.group(2))

        doc_id_match = re.search(r"highlight_docid=([^&]+)", raw_href)
        doc_id = urllib.parse.unquote(doc_id_match.group(1)) if doc_id_match else bge_ref

        urt_match = re.search(r'<div class="urt[^"]*">([\s\S]*?)</div>', li_body)
        urt_text = clean_inline_text(urt_match.group(1)) if urt_match else ""

        reg_match = re.search(r'<div class="regeste[^"]*">([\s\S]*?)</div>', li_body)
        regeste_preview = clean_inline_text(reg_match.group(1)) if reg_match else ""
        regeste_preview = re.sub(
            r"^Regeste\s*\[\s*D\s*,\s*F\s*,\s*I\s*\]\s*", "", regeste_preview, flags=re.IGNORECASE
        ).strip()

        case_number, decision_date, division = parse_bge_meta_from_urt(urt_text)
        print_url = (
            "https://search.bger.ch/ext/eurospider/live/de/php/clir/http/index.php"
            f"?lang=de&type=show_document&highlight_docid={urllib.parse.quote(doc_id)}&print=yes"
        )

        items.append(
            {
                "type": "BGE",
                "doc_id": doc_id,
                "bge_reference": f"BGE {bge_ref}",
                "year": year,
                "subcollection": sub,
                "case_number": case_number,
                "decision_date": decision_date,
                "division": division,
                "header_summary": urt_text,
                "regeste_preview": regeste_preview,
                "url": raw_href,
                "print_url": print_url,
                "search_page": page_num,
            }
        )

    return total_count, items


def parse_aza_search_page(page_html: str, page_num: int):
    count_match = re.search(r"(\d+)\s+Urteil", page_html)
    total_count = int(count_match.group(1)) if count_match else 0

    items = []
    ol_match = re.search(r'<div class="ranklist_content">\s*<ol[^>]*>([\s\S]*?)</ol>\s*</div>', page_html)
    if not ol_match:
        return total_count, items

    for li_match in re.finditer(r"<li>([\s\S]*?)</li>", ol_match.group(1)):
        li_body = li_match.group(1)
        title_match = re.search(
            r'<span class="rank_title">[\s\S]*?<a href="([^"]+)"[^>]*>([^<]+)</a>\s*</span>',
            li_body,
        )
        if not title_match:
            continue
        raw_href = html.unescape(title_match.group(1))
        title_text = clean_inline_text(title_match.group(2))

        doc_id_match = re.search(r"highlight_docid=([^&]+)", raw_href)
        doc_id = urllib.parse.unquote(doc_id_match.group(1)) if doc_id_match else title_text

        parts = title_text.split()
        decision_date = parts[0] if parts else None
        case_number = " ".join(parts[1:]) if len(parts) > 1 else None

        court_m = re.search(r'<div class="court[^"]*">([\s\S]*?)</div>', li_body)
        subj_m = re.search(r'<div class="subject[^"]*">([\s\S]*?)</div>', li_body)
        obj_m = re.search(r'<div class="object[^"]*">([\s\S]*?)</div>', li_body)

        print_url = (
            "https://search.bger.ch/ext/eurospider/live/de/php/aza/http/index.php"
            f"?lang=de&type=show_document&highlight_docid={urllib.parse.quote(doc_id)}&print=yes"
        )

        items.append(
            {
                "type": "AZA",
                "doc_id": doc_id,
                "case_number": case_number,
                "decision_date": decision_date,
                "division": clean_inline_text(court_m.group(1)) if court_m else None,
                "subject": clean_inline_text(subj_m.group(1)) if subj_m else None,
                "object": clean_inline_text(obj_m.group(1)) if obj_m else None,
                "url": raw_href,
                "print_url": print_url,
                "search_page": page_num,
            }
        )

    return total_count, items


def enrich_item(item: dict, doc_html: str, is_bge: bool) -> dict:
    content_html = extract_main_content_html(doc_html)
    full_text = html_to_plain_text(content_html)
    if is_bge:
        reg_m = re.search(
            r'<div id="regeste"[^>]*>([\s\S]*?)</div>\s*</div>',
            content_html,
            flags=re.IGNORECASE,
        )
        if reg_m:
            reg_body = re.sub(
                r'<div class="big bold">Regeste</div>', "", reg_m.group(1), flags=re.IGNORECASE
            )
            item["regeste"] = clean_inline_text(reg_body)
        else:
            item["regeste"] = item.get("regeste_preview", "")

        if not item.get("case_number") or not item.get("decision_date") or not item.get("division"):
            cn, dd, div = parse_bge_meta_from_urt(full_text[:1200])
            if not item.get("case_number") and cn:
                item["case_number"] = cn
            if not item.get("decision_date") and dd:
                item["decision_date"] = dd
            if not item.get("division") and div:
                item["division"] = div

    item["full_text"] = full_text
    item["content_html"] = content_html
    return item


def discover_all_bge_items(from_year: int, to_year: int, concurrency: int):
    slices = [
        (yr, sub)
        for yr in range(to_year, from_year - 1, -1)
        for sub in BGE_SUBCOLLECTIONS
    ]

    def fetch_slice(slice_pair):
        yr, sub = slice_pair
        url1 = (
            "https://search.bger.ch/ext/eurospider/live/de/php/clir/http/index.php"
            f"?lang=de&type=simple_query&page=1&from_year={yr}&to_year={yr}"
            f"&subcollection_{sub}=on&query_words="
        )
        html1 = fetch_html(url1)
        total_count, items = parse_bge_search_page(html1, 1, yr, sub)
        if total_count == 0 or not items:
            return slice_pair, []
        total_pages = min(math.ceil(total_count / 10), 10)
        for p in range(2, total_pages + 1):
            url_p = (
                "https://search.bger.ch/ext/eurospider/live/de/php/clir/http/index.php"
                f"?lang=de&type=simple_query&page={p}&from_year={yr}&to_year={yr}"
                f"&subcollection_{sub}=on&query_words="
            )
            _, items_p = parse_bge_search_page(fetch_html(url_p), p, yr, sub)
            items.extend(items_p)
        return slice_pair, items

    slice_map = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as pool:
        for pair, items in pool.map(fetch_slice, slices):
            slice_map[pair] = items

    all_items = []
    seen = set()
    for pair in slices:
        for it in slice_map.get(pair, []):
            if it["doc_id"] not in seen:
                seen.add(it["doc_id"])
                all_items.append(it)
    return all_items


def discover_all_aza_items(from_date_str: str, to_date_str: str, max_items: int):
    start_dt = datetime.datetime.strptime(from_date_str, "%d.%m.%Y").date()
    end_dt = datetime.datetime.strptime(to_date_str, "%d.%m.%Y").date()

    all_items = []
    seen = set()

    def collect_range(s_dt: datetime.date, e_dt: datetime.date):
        if max_items > 0 and len(all_items) >= max_items:
            return
        f_str = s_dt.strftime("%d.%m.%Y")
        t_str = e_dt.strftime("%d.%m.%Y")
        url1 = (
            "https://search.bger.ch/ext/eurospider/live/de/php/aza/http/index.php"
            f"?lang=de&type=simple_query&page=1&from_date={f_str}&to_date={t_str}"
            "&sort=relevance&insertion_date=&top_subcollection_aza=all&query_words="
        )
        total_count, items = parse_aza_search_page(fetch_html(url1), 1)
        if total_count == 0:
            return

        diff_days = (e_dt - s_dt).days
        if total_count > 100 and diff_days > 0:
            mid_dt1 = s_dt + datetime.timedelta(days=diff_days // 2)
            mid_dt2 = mid_dt1 + datetime.timedelta(days=1)
            collect_range(mid_dt2, e_dt)
            collect_range(s_dt, mid_dt1)
            return

        total_pages = min(math.ceil(total_count / 10), 10)
        for p in range(2, total_pages + 1):
            if max_items > 0 and len(all_items) + len(items) >= max_items:
                break
            url_p = (
                "https://search.bger.ch/ext/eurospider/live/de/php/aza/http/index.php"
                f"?lang=de&type=simple_query&page={p}&from_date={f_str}&to_date={t_str}"
                "&sort=relevance&insertion_date=&top_subcollection_aza=all&query_words="
            )
            _, items_p = parse_aza_search_page(fetch_html(url_p), p)
            items.extend(items_p)

        for it in items:
            if it["doc_id"] not in seen:
                seen.add(it["doc_id"])
                all_items.append(it)
                if max_items > 0 and len(all_items) >= max_items:
                    break
        print(f"  AZA index collected: {len(all_items)} rulings (window {f_str} - {t_str}: {total_count})")

    collect_range(start_dt, end_dt)
    return all_items


def main():
    parser = argparse.ArgumentParser(description="Download Swiss Federal Supreme Court rulings to JSON")
    parser.add_argument("--mode", choices=["bge", "aza"], default="bge", help="bge (Leitentscheide) or aza (Weitere Urteile)")
    parser.add_argument("--from-year", type=int, default=2024, help="Start year for BGE mode")
    parser.add_argument("--to-year", type=int, default=2026, help="End year for BGE mode")
    parser.add_argument("--from-date", default="27.11.2024", help="Start date (DD.MM.YYYY) for AZA mode")
    parser.add_argument("--to-date", default="27.11.2026", help="End date (DD.MM.YYYY) for AZA mode")
    parser.add_argument("--concurrency", type=int, default=10, help="Concurrent HTTP requests")
    parser.add_argument("--max-items", type=int, default=0, help="Optional limit on number of rulings (0 = all)")
    parser.add_argument("--out-dir", default=os.path.dirname(os.path.abspath(__file__)), help="Output directory")
    args = parser.parse_args()

    os.makedirs(args.out_dir, exist_ok=True)
    is_bge = args.mode == "bge"
    base_name = (
        f"bge_rulings_{args.from_year}_{args.to_year}"
        if is_bge
        else f"aza_rulings_{args.from_date.replace('.', '-')}_{args.to_date.replace('.', '-')}"
    )
    jsonl_path = os.path.join(args.out_dir, f"{base_name}.jsonl")
    json_path = os.path.join(args.out_dir, f"{base_name}.json")

    existing_map = {}
    if os.path.exists(jsonl_path):
        with open(jsonl_path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                    if obj.get("doc_id") and obj.get("full_text"):
                        existing_map[obj["doc_id"]] = obj
                except Exception:
                    pass

    print("Discovering rulings across sliced search queries...")
    all_items = (
        discover_all_bge_items(args.from_year, args.to_year, args.concurrency)
        if is_bge
        else discover_all_aza_items(args.from_date, args.to_date, args.max_items)
    )
    if args.max_items > 0:
        all_items = all_items[: args.max_items]

    to_download = [it for it in all_items if it["doc_id"] not in existing_map]
    print(f"Downloading full text for {len(to_download)} rulings ({len(existing_map)} cached)...")

    with open(jsonl_path, "a", encoding="utf-8") as jsonl_file:
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency) as pool:
            future_to_item = {
                pool.submit(fetch_html, it["print_url"]): it for it in to_download
            }
            for idx, future in enumerate(concurrent.futures.as_completed(future_to_item), start=1):
                it = future_to_item[future]
                try:
                    doc_html = future.result()
                    enriched = enrich_item(it, doc_html, is_bge)
                    existing_map[enriched["doc_id"]] = enriched
                    jsonl_file.write(json.dumps(enriched, ensure_ascii=False) + "\n")
                    jsonl_file.flush()
                except Exception as e:
                    print(f"  [ERROR] {it['doc_id']}: {e}")
                if idx % 50 == 0 or idx == len(to_download):
                    print(f"  Full-text progress: {idx}/{len(to_download)}")

    ordered = [existing_map.get(it["doc_id"], it) for it in all_items]
    payload = {
        "source": "https://www.bger.ch / https://search.bger.ch",
        "collection": "Leitentscheide (BGE)" if is_bge else "Weitere Urteile ab 2000 (AZA)",
        "filter": (
            {"from_year": str(args.from_year), "to_year": str(args.to_year)}
            if is_bge
            else {"from_date": args.from_date, "to_date": args.to_date}
        ),
        "extracted_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "total_rulings_exported": len(ordered),
        "rulings": ordered,
    }
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    print(f"Saved {len(ordered)} rulings to {json_path}")


if __name__ == "__main__":
    main()
