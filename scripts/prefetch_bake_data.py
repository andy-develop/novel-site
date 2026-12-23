#!/usr/bin/env python3
"""Pre-download R2 novel data JSONs for offline bake-time SSR.

Uses the curl binary because node/python HTTP clients get Cloudflare-challenged
on data.lyriq.space. Python 3 standard library only.
"""

import argparse
import json
import os
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

BASE_URL = "https://data.lyriq.space"
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)
CURL_ARGS = [
    "-fsSL",
    "--compressed",
    "-A",
    UA,
    "--max-time",
    "60",
    "--retry",
    "2",
]


class Prefetcher:
    def __init__(self, out_dir: Path, limit):
        self.out = out_dir
        self.limit = limit
        self.lock = threading.Lock()
        self.claimed = 0
        self.total = 0
        self.skipped = 0
        self.downloaded = 0
        self.failed_urls = []
        self.completed = 0

    def _claim(self) -> bool:
        with self.lock:
            if self.limit is not None and self.claimed >= self.limit:
                return False
            self.claimed += 1
            return True

    def _record(self, status: str, url: str):
        with self.lock:
            self.total += 1
            if status == "downloaded":
                self.downloaded += 1
            elif status == "failed":
                self.failed_urls.append(url)
            else:
                # skipped existing or optional missing (e.g. characters 404)
                self.skipped += 1
            self.completed += 1
            if self.completed % 2000 == 0:
                print(
                    f"progress files={self.completed} downloaded={self.downloaded} "
                    f"skipped={self.skipped} failed={len(self.failed_urls)}",
                    flush=True,
                )

    def download(self, url: str, dest: Path, optional: bool = False) -> str:
        """Download url to dest atomically. Returns downloaded/skipped/failed/missing."""
        try:
            if dest.exists() and dest.stat().st_size > 0:
                self._record("skipped", url)
                return "skipped"
        except OSError:
            pass

        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(
            f".{dest.name}.{os.getpid()}.{threading.get_ident()}.tmp"
        )
        try:
            proc = subprocess.run(
                ["curl", *CURL_ARGS, "-o", str(tmp), "-w", "%{http_code}", url],
                capture_output=True,
                text=True,
                timeout=240,
            )
            rc = proc.returncode
            http_code = proc.stdout.strip()
        except Exception as exc:  # noqa: BLE001 - keep prefetch resilient
            rc = -1
            http_code = ""
            print(f"error {url}: {exc}", file=sys.stderr, flush=True)

        if rc == 0 and tmp.exists() and tmp.stat().st_size > 0:
            os.replace(tmp, dest)
            self._record("downloaded", url)
            return "downloaded"

        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass

        if http_code == "404":
            if optional:
                self._record("missing", url)
                return "missing"
            self._record("failed", url)
            return "failed"

        # A file may exist but be zero-length; treat as failure and remove it.
        if dest.exists() and dest.stat().st_size == 0:
            try:
                dest.unlink()
            except OSError:
                pass

        self._record("failed", url)
        return "failed"

    def fetch_json(self, url: str, dest: Path) -> bool:
        status = self.download(url, dest)
        return status in ("downloaded", "skipped")

    def process_book(self, book_id):
        # Catalog
        if not self._claim():
            return
        catalog_url = f"{BASE_URL}/catalog_{book_id}.json"
        catalog_path = self.out / f"catalog_{book_id}.json"
        if not self.fetch_json(catalog_url, catalog_path):
            return

        try:
            with open(catalog_path, "r", encoding="utf-8") as f:
                catalog = json.load(f)
        except Exception as exc:  # noqa: BLE001
            print(f"error parsing {catalog_path}: {exc}", file=sys.stderr, flush=True)
            return

        # Characters (404 is fine and not recorded as a failure)
        if not self._claim():
            return
        chars_url = f"{BASE_URL}/characters_{book_id}.json"
        chars_path = self.out / f"characters_{book_id}.json"
        self.download(chars_url, chars_path, optional=True)

        # Chapters
        chapters = catalog.get("chapters") if isinstance(catalog, dict) else None
        if not isinstance(chapters, list):
            return
        for ch in chapters:
            if not isinstance(ch, dict) or ch.get("chapter_id") is None:
                continue
            chapter_id = ch["chapter_id"]
            if not self._claim():
                return
            chapter_url = f"{BASE_URL}/{book_id}/{chapter_id}.json"
            chapter_path = self.out / str(book_id) / f"{chapter_id}.json"
            self.download(chapter_url, chapter_path)


def load_books(books_path: Path):
    with open(books_path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        for key in ("books", "items", "data"):
            value = data.get(key)
            if isinstance(value, list):
                return value
    return []


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Pre-download R2 novel data JSONs for offline baking."
    )
    parser.add_argument(
        "--out",
        default=str(Path.home() / "novel-bake-data"),
        help="Output directory (default ~/novel-bake-data)",
    )
    parser.add_argument(
        "--threads",
        type=int,
        default=16,
        help="Number of concurrent download threads (default 16)",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Stop after N files (for testing)",
    )
    args = parser.parse_args()

    out_dir = Path(args.out).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    prefetcher = Prefetcher(out_dir, args.limit)

    # Step 1: books.json
    if not prefetcher._claim():
        print(
            f"prefetch done total=0 skipped=0 downloaded=0 failed=0",
            flush=True,
        )
        return 0

    books_url = f"{BASE_URL}/books.json"
    books_path = out_dir / "books.json"
    if not prefetcher.fetch_json(books_url, books_path):
        print(f"error: failed to download {books_url}", file=sys.stderr, flush=True)
        (out_dir / "failed.txt").write_text(
            (books_url + "\n"), encoding="utf-8"
        )
        print(
            f"prefetch done total={prefetcher.total} skipped={prefetcher.skipped} "
            f"downloaded={prefetcher.downloaded} failed={len(prefetcher.failed_urls)}",
            flush=True,
        )
        return 1

    try:
        books = load_books(books_path)
    except Exception as exc:  # noqa: BLE001
        print(f"error parsing {books_path}: {exc}", file=sys.stderr, flush=True)
        return 1

    english_ids = []
    seen = set()
    for book in books:
        if not isinstance(book, dict):
            continue
        lang = str(book.get("lang", "")).lower()
        if lang not in ("english", "en"):
            continue
        book_id = book.get("id")
        if book_id is None:
            continue
        book_id_str = str(book_id)
        if book_id_str in seen:
            continue
        seen.add(book_id_str)
        english_ids.append(book_id)

    threads = max(1, args.threads)
    with ThreadPoolExecutor(max_workers=threads) as pool:
        list(pool.map(prefetcher.process_book, english_ids))

    failed_path = out_dir / "failed.txt"
    failed_path.write_text(
        "".join(url + "\n" for url in prefetcher.failed_urls), encoding="utf-8"
    )
    if prefetcher.failed_urls:
        print(f"failed ({len(prefetcher.failed_urls)}):", flush=True)
        for url in prefetcher.failed_urls:
            print(f"  {url}", flush=True)

    print(
        f"prefetch done total={prefetcher.total} skipped={prefetcher.skipped} "
        f"downloaded={prefetcher.downloaded} failed={len(prefetcher.failed_urls)}",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
