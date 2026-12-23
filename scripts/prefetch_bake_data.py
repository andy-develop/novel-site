#!/usr/bin/env python3
"""Pre-fetch R2 novel data JSONs for offline bake-time SSR.

Fetches through the temporary writer worker in bulk (up to 25 keys per request).
Python 3 standard library only.
"""

import argparse
import json
import os
import sys
import time
import threading
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


class Progress:
    def __init__(self):
        self.lock = threading.Lock()
        self.skipped = 0
        self.downloaded = 0
        self.failed = []
        self.completed = 0
        self._next_milestone = 2000

    def add(self, status: str, count: int = 1, key: str = ""):
        if count <= 0:
            return
        with self.lock:
            if status == "downloaded":
                self.downloaded += count
            elif status == "failed":
                if key:
                    self.failed.append(key)
                else:
                    self.failed.extend([""] * count)
            else:
                self.skipped += count
            self.completed += count
            if self.completed >= self._next_milestone:
                print(
                    f"progress files={self.completed} downloaded={self.downloaded} "
                    f"skipped={self.skipped} failed={len(self.failed)}",
                    flush=True,
                )
                while self._next_milestone <= self.completed:
                    self._next_milestone += 2000

    @property
    def total(self) -> int:
        return self.completed


class Client:
    def __init__(self, proxy: str, key: str):
        self.proxy = proxy.rstrip("/")
        self.key = key

    UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"

    def _request(self, req: urllib.request.Request, timeout: int = 120) -> bytes:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read()

    def raw_get(self, key: str) -> bytes:
        url = f"{self.proxy}/?raw={urllib.parse.quote(key, safe='')}"
        req = urllib.request.Request(
            url, headers={"x-publish-key": self.key, "User-Agent": self.UA}, method="GET"
        )
        return self._request(req)

    def bulk_get(self, keys: list) -> dict:
        url = f"{self.proxy}/?bulk=1"
        body = json.dumps({"keys": keys}).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=body,
            headers={
                "x-publish-key": self.key,
                "User-Agent": self.UA,
                "content-type": "application/json",
            },
            method="POST",
        )
        data = json.loads(self._request(req).decode("utf-8"))
        items = data.get("items")
        if not isinstance(items, dict):
            raise ValueError("bulk response missing items")
        return items


def atomic_write(path: Path, data: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(
        f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp"
    )
    try:
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
    except Exception:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        raise


def exists_nonempty(path: Path) -> bool:
    try:
        return path.exists() and path.stat().st_size > 0
    except OSError:
        return False


def download_keys(
    client: Client,
    keys: list,
    dest_for_key,
    out_dir: Path,
    bulk_size: int,
    concurrency: int,
    progress: Progress,
    optional_missing: bool = False,
):
    """Bulk-download keys, skipping files that already exist and are non-empty."""
    needed = []
    for key in keys:
        dest = dest_for_key(key)
        if exists_nonempty(dest):
            progress.add("skipped", 1)
        else:
            needed.append(key)

    if not needed:
        return

    chunks = [needed[i : i + bulk_size] for i in range(0, len(needed), bulk_size)]

    def handle_chunk(chunk):
        items = None
        last_exc = None
        for attempt in range(3):
            try:
                items = client.bulk_get(chunk)
                break
            except Exception as exc:  # noqa: BLE001 - keep prefetch resilient
                last_exc = exc
                if attempt < 2:
                    time.sleep(1.5 * (attempt + 1))
        if items is None:
            print(f"error bulk {chunk[0]}..: {last_exc}", file=sys.stderr, flush=True)
            for key in chunk:
                progress.add("failed", 1, key)
            return

        for key in chunk:
            value = items.get(key)
            if value is None:
                if optional_missing:
                    progress.add("skipped", 1)
                else:
                    progress.add("failed", 1, key)
                continue
            if not isinstance(value, str):
                progress.add("failed", 1, key)
                continue
            dest = dest_for_key(key)
            try:
                atomic_write(dest, value.encode("utf-8"))
            except Exception as exc:  # noqa: BLE001
                print(f"error writing {dest}: {exc}", file=sys.stderr, flush=True)
                progress.add("failed", 1, key)
                continue
            progress.add("downloaded", 1)

    workers = max(1, concurrency)
    if workers == 1 or len(chunks) == 1:
        for chunk in chunks:
            handle_chunk(chunk)
    else:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            list(pool.map(handle_chunk, chunks))


def load_books(path: Path):
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        for key in ("books", "items", "data"):
            value = data.get(key)
            if isinstance(value, list):
                return value
    return []


def resolve_key(key: str, out_dir: Path) -> Path:
    return out_dir / key


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Pre-fetch R2 novel data JSONs for offline baking."
    )
    parser.add_argument("--proxy", required=True, help="Writer worker base URL")
    parser.add_argument("--key", required=True, help="Publish key")
    parser.add_argument(
        "--out",
        default=str(Path.home() / "novel-bake-data"),
        help="Output directory (default ~/novel-bake-data)",
    )
    parser.add_argument(
        "--bulk",
        type=int,
        default=8,
        help="Keys per bulk request (default 8, max 25)",
    )
    parser.add_argument(
        "--concurrency",
        type=int,
        default=5,
        help="Concurrent bulk requests (default 5)",
    )
    args = parser.parse_args()

    bulk_size = max(1, min(25, args.bulk))
    concurrency = max(1, args.concurrency)
    out_dir = Path(args.out).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    client = Client(args.proxy, args.key)
    progress = Progress()

    # books.json
    books_path = out_dir / "books.json"
    try:
        books_bytes = client.raw_get("books.json")
        atomic_write(books_path, books_bytes)
        progress.add("downloaded", 1)
    except Exception as exc:  # noqa: BLE001
        print(f"error fetching books.json: {exc}", file=sys.stderr, flush=True)
        progress.add("failed", 1, "books.json")
        (out_dir / "failed.txt").write_text("books.json\n", encoding="utf-8")
        print(
            f"prefetch done total={progress.total} skipped={progress.skipped} "
            f"downloaded={progress.downloaded} failed={len(progress.failed)}",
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
        english_ids.append(book_id_str)

    # Phase 1: catalogs
    catalog_keys = [f"catalog_{bid}.json" for bid in english_ids]
    download_keys(
        client,
        catalog_keys,
        lambda k: resolve_key(k, out_dir),
        out_dir,
        bulk_size,
        concurrency,
        progress,
    )

    # Phase 2: chapters from catalogs (including catalogs present from an earlier run)
    chapter_keys = []
    seen_chapters = set()
    for bid in english_ids:
        catalog_path = out_dir / f"catalog_{bid}.json"
        if not exists_nonempty(catalog_path):
            continue
        try:
            with open(catalog_path, "r", encoding="utf-8") as f:
                catalog = json.load(f)
        except Exception as exc:  # noqa: BLE001
            print(f"error parsing {catalog_path}: {exc}", file=sys.stderr, flush=True)
            continue
        chapters = catalog.get("chapters") if isinstance(catalog, dict) else None
        if not isinstance(chapters, list):
            continue
        for ch in chapters:
            if not isinstance(ch, dict) or ch.get("chapter_id") is None:
                continue
            key = f"{bid}/{ch['chapter_id']}.json"
            if key in seen_chapters:
                continue
            seen_chapters.add(key)
            chapter_keys.append(key)

    download_keys(
        client,
        chapter_keys,
        lambda k: resolve_key(k, out_dir),
        out_dir,
        bulk_size,
        concurrency,
        progress,
    )

    # Phase 3: characters (missing is normal, not a failure)
    character_keys = [f"characters_{bid}.json" for bid in english_ids]
    download_keys(
        client,
        character_keys,
        lambda k: resolve_key(k, out_dir),
        out_dir,
        bulk_size,
        concurrency,
        progress,
        optional_missing=True,
    )

    # Retry passes for keys that failed transiently (worker 503 / partial reads).
    for _pass in range(2):
        missing = [
            k for k in dict.fromkeys(progress.failed)
            if k and not exists_nonempty(resolve_key(k, out_dir))
        ]
        if not missing:
            break
        print(f"retry pass {_pass + 1}: {len(missing)} keys", flush=True)
        time.sleep(3)
        retry_progress = Progress()
        download_keys(
            client,
            missing,
            lambda k: resolve_key(k, out_dir),
            out_dir,
            bulk_size,
            concurrency,
            retry_progress,
        )
        progress.downloaded += retry_progress.downloaded

    failed_keys = [
        k for k in dict.fromkeys(progress.failed)
        if k and not exists_nonempty(resolve_key(k, out_dir))
    ]
    failed_path = out_dir / "failed.txt"
    failed_path.write_text(
        "".join(k + "\n" for k in failed_keys), encoding="utf-8"
    )
    if failed_keys:
        print(f"failed ({len(failed_keys)}):", flush=True)
        for k in failed_keys:
            print(f"  {k}", flush=True)

    total = progress.total
    failed_count = len(failed_keys)
    print(
        f"prefetch done total={total} skipped={progress.skipped} "
        f"downloaded={progress.downloaded} failed={failed_count}",
        flush=True,
    )
    if failed_count > 0 and total > 0 and failed_count / total > 0.01:
        return 1
    if failed_count > 0 and total == 0:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
