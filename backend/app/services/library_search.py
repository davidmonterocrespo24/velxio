"""The library search of the editor, without holding up the server.

`arduino-cli lib search` reads its whole index for every search, about two
seconds of a core, and a word that is in nearly every library ("l", "arduino")
matches thousands of them: 80 MB of JSON, because each library comes with the
details of all its releases. Read, checked and written again on the event loop,
one such answer kept every other request waiting for ten seconds, and a class
that typed "lcd" together kept the whole server waiting for minutes.

So a search here

* runs in a pool of its own, AT_ONCE at a time: not on the event loop, and not
  in the threads the rest of the server shares;
* leaves out what nobody reads: the details of the old releases, and what is
  past LIMIT, with the libraries that have the words in their name first;
* is made once for everybody who asks for the same words, and kept for KEEP_S;
* answers with the bytes to send.
"""

from __future__ import annotations

import asyncio
import json
import re
import subprocess
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor

AT_ONCE = 3
LIMIT = 500
KEEP = 64
KEEP_S = 600
TIMEOUT_S = 60

_OPTION = "--omit-releases-details"


def _numbers(version: str) -> tuple[int, ...] | None:
    """1.10.2 as (1, 10, 2); None for one with anything else in it (1.0.0-beta, latest)."""
    if not re.fullmatch(r"\d+(\.\d+)*", version, re.ASCII):
        return None
    return tuple(int(part) for part in version.split("."))


def _light(library: dict) -> dict:
    """A library as the page and the assistant read it: its newest release whole, the others by their number."""
    releases = library.get("releases") or {}  # empty when arduino-cli left them out
    versions = library.get("available_versions") or list(releases)
    newest = library.get("latest") or {}
    released = [v for v in versions if _numbers(v)]
    # A release people can count on before a beta with a higher number.
    version = max(released, key=_numbers) if released else newest.get("version") or (versions[-1] if versions else "")
    return {
        "name": library.get("name"),
        "latest": {**(releases.get(version) or newest), "version": version},
        "available_versions": versions,
        "releases": {v: {"version": v} for v in versions},
    }


def _shown(libraries: list[dict], query: str) -> list[dict]:
    """All of them in arduino-cli's order (an exact name, then by name); past LIMIT, those named like the words first."""
    if len(libraries) <= LIMIT:
        return libraries
    words = query.lower().split()

    def elsewhere(library: dict) -> bool:
        name = (library.get("name") or "").lower()
        return not all(word in name for word in words)

    return sorted(libraries, key=elsewhere)[:LIMIT]


class LibrarySearch:
    """The searches of one arduino-cli. `explain` turns what it prints when it fails into a sentence for a person."""

    def __init__(self, cli_path: str, explain: Callable[[str], str]) -> None:
        self._cli_path = cli_path
        self._explain = explain
        self._pool = ThreadPoolExecutor(AT_ONCE, thread_name_prefix="library-search")
        self._lock = threading.Lock()
        self._running: dict[str, Future] = {}
        self._kept: OrderedDict[str, tuple[float, dict]] = OrderedDict()

    async def find(self, query: str) -> dict:
        """{"success": True, "body": the answer as JSON bytes} or {"success": False, "error", "raw_error"}."""
        key = " ".join(query.lower().split())
        with self._lock:
            kept = self._kept.get(key)
            if kept and time.monotonic() - kept[0] < KEEP_S:
                self._kept.move_to_end(key)
                return kept[1]
            running = self._running.get(key)
            if running is None:
                running = self._running[key] = self._pool.submit(self._search, key, query)
        # Shielded: somebody who leaves does not end the search the others wait for.
        return await asyncio.shield(asyncio.wrap_future(running))

    # ── in a thread of the pool ──────────────────────────────────────────

    def _search(self, key: str, query: str) -> dict:
        found = 0
        try:
            answer, found = self._ask(query)
        except subprocess.TimeoutExpired:
            answer = {"success": False, "error": "The library search took too long. Try again in a moment.", "raw_error": ""}
        except Exception as e:  # noqa: BLE001 - whoever waits gets an answer, whatever went wrong
            answer = {"success": False, "error": str(e), "raw_error": str(e)}
        with self._lock:
            self._running.pop(key, None)
            if found:  # not a failure, nor "nothing" from an index that is still being downloaded
                self._kept[key] = (time.monotonic(), answer)
                self._kept.move_to_end(key)
                while len(self._kept) > KEEP:
                    self._kept.popitem(last=False)
        return answer

    def _run(self, query: str, *options: str) -> subprocess.CompletedProcess:
        # "--" ends arduino-cli's options: a query that starts with "-" is searched for, never read as an option.
        return subprocess.run(
            [self._cli_path, "lib", "search", "--format", "json", *options, "--", query],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=TIMEOUT_S,
        )

    def _ask(self, query: str) -> tuple[dict, int]:
        done = self._run(query, _OPTION)
        if done.returncode != 0 and _OPTION.strip("-") in done.stderr:
            done = self._run(query)  # an arduino-cli from before that option
        try:
            if done.returncode != 0:
                raise ValueError("arduino-cli failed")
            libraries = json.loads(done.stdout).get("libraries") or []
        except ValueError:
            # It failed, or printed a warning line instead of the answer or ahead of it.
            said = done.stderr or done.stdout
            return {"success": False, "error": self._explain(said), "raw_error": said[:2000]}, 0
        shown = [_light(library) for library in _shown(libraries, query)]
        body = json.dumps({"success": True, "libraries": shown, "total": len(libraries), "error": None}, separators=(",", ":"))
        return {"success": True, "body": body.encode()}, len(libraries)
