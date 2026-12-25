"""
test_library_search.py: a library search does not hold up the server.

`arduino-cli lib search` answers a word that is in nearly every library with
80 MB of JSON. It was read, checked and written again on the event loop: one
"l" in the search box kept every other request waiting for ten seconds, and
twenty at once took every thread of the server too.
"""

from __future__ import annotations

import asyncio
import json
import subprocess
import threading
import time
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routes import libraries
from app.services import library_search
from app.services.arduino_cli import ArduinoCLIService

OPTION = "--omit-releases-details"


def library(name: str, *versions: str, newest: str | None = None) -> dict:
    """A library as arduino-cli prints it when it leaves out the old releases."""
    versions = versions or ("1.0.0",)
    return {
        "name": name,
        "releases": {},
        "available_versions": list(versions),
        "latest": {"version": newest or versions[-1], "author": "Somebody", "sentence": f"About {name}.", "architectures": ["avr"]},
    }


class Cli:
    """In the place of subprocess.run: what arduino-cli prints, how often it ran and how many at once."""

    def __init__(self, *found: dict, takes: float = 0.0):
        self.found, self.takes = list(found), takes
        self.returncode, self.stderr = 0, ""
        self.calls: list[list[str]] = []
        self.now = self.most = 0
        self.lock = threading.Lock()
        self.go = threading.Event()
        self.go.set()

    def __call__(self, argv, **_kw):
        with self.lock:
            self.calls.append(list(argv))
            self.now += 1
            self.most = max(self.most, self.now)
        assert self.go.wait(30)
        time.sleep(self.takes)
        with self.lock:
            self.now -= 1
        return SimpleNamespace(
            returncode=self.returncode, stderr=self.stderr,
            stdout="" if self.returncode else json.dumps({"libraries": self.found}),
        )


@pytest.fixture
def service_with(monkeypatch):
    def make(cli) -> ArduinoCLIService:
        monkeypatch.setattr(subprocess, "run", cli)
        service = ArduinoCLIService.__new__(ArduinoCLIService)
        service.cli_path = "arduino-cli"
        monkeypatch.setattr(libraries, "arduino_cli", service)
        return service

    return make


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(libraries.router, prefix="/api/libraries")
    return TestClient(app)


def search(client: TestClient, words: str) -> dict:
    answer = client.get("/api/libraries/search", params={"q": words})
    assert answer.status_code == 200, answer.text
    return answer.json()


# ── many people at once ──────────────────────────────────────────────────


def test_the_same_words_are_searched_once_for_everybody(service_with):
    cli = Cli(library("LiquidCrystal I2C"))
    service = service_with(cli)
    cli.go.clear()

    async def a_class():
        asked = [asyncio.create_task(service.search_libraries(q)) for q in ("lcd", "LCD", " lcd ") * 7]
        await asyncio.sleep(0.1)
        cli.go.set()
        return await asyncio.gather(*asked)

    answers = asyncio.run(a_class())
    assert len(cli.calls) == 1
    assert len(answers) == 21 and all(b"LiquidCrystal I2C" in a["body"] for a in answers)
    asyncio.run(service.search_libraries("lcd"))
    assert len(cli.calls) == 1  # kept


def test_the_spaces_around_the_words_are_not_searched(service_with):
    """The page sends "servo " when somebody pauses before "motor"; its answer is kept for "servo" too."""
    cli = Cli(library("Servo"))
    service = service_with(cli)
    asyncio.run(service.search_libraries("  Adafruit   Motor "))
    assert cli.calls[0][-1] == "Adafruit Motor"


def test_an_answer_is_kept_for_a_while_only(service_with, monkeypatch):
    cli = Cli(library("Servo"))
    service = service_with(cli)
    asyncio.run(service.search_libraries("servo"))
    monkeypatch.setattr(library_search, "KEEP_S", 0)
    asyncio.run(service.search_libraries("servo"))
    assert len(cli.calls) == 2


def test_only_so_many_answers_are_kept(service_with, monkeypatch):
    monkeypatch.setattr(library_search, "KEEP", 2)
    cli = Cli(library("Servo"))
    service = service_with(cli)
    for words in ("a", "b", "c", "c", "b", "a"):  # "a" had to go when "c" came
        asyncio.run(service.search_libraries(words))
    assert [argv[-1] for argv in cli.calls] == ["a", "b", "c", "a"]


def test_a_few_run_at_once_and_the_others_wait(service_with):
    cli = Cli(library("Servo"), takes=0.03)
    service = service_with(cli)

    async def everybody():
        return await asyncio.gather(*(service.search_libraries(f"word{n}") for n in range(12)))

    answers = asyncio.run(everybody())
    assert all(a["success"] for a in answers) and len(cli.calls) == 12
    assert cli.most <= library_search.AT_ONCE


def test_the_words_somebody_still_waits_for_go_first(service_with):
    """The page sends "s", "se", "ser" as somebody types; those are for nobody by the time "servo" is asked."""
    cli = Cli(library("Servo"))
    service = service_with(cli)
    cli.go.clear()

    async def a_class():
        asked = [asyncio.create_task(service.search_libraries(f"begun{n}")) for n in range(library_search.AT_ONCE)]
        await asyncio.sleep(0.1)
        for words in ("s", "se", "ser", "servo"):
            asked.append(asyncio.create_task(service.search_libraries(words)))
            await asyncio.sleep(0)
        cli.go.set()
        return await asyncio.gather(*asked)

    assert all(a["success"] for a in asyncio.run(a_class()))
    assert cli.calls[library_search.AT_ONCE][-1] == "servo"
    assert {argv[-1] for argv in cli.calls} >= {"s", "se", "ser"}  # and nobody is left without an answer


def test_a_search_that_is_asked_for_again_goes_first_again(service_with):
    cli = Cli(library("Servo"))
    service = service_with(cli)
    cli.go.clear()

    async def a_class():
        asked = [asyncio.create_task(service.search_libraries(f"begun{n}")) for n in range(library_search.AT_ONCE)]
        await asyncio.sleep(0.1)
        for words in ("servo", "w", "wi", "servo"):
            asked.append(asyncio.create_task(service.search_libraries(words)))
            await asyncio.sleep(0)
        cli.go.set()
        return await asyncio.gather(*asked)

    assert all(a["success"] for a in asyncio.run(a_class()))
    words = [argv[-1] for argv in cli.calls]
    assert words[library_search.AT_ONCE] == "servo" and words.count("servo") == 1


def test_a_thread_that_does_not_start_leaves_nobody_waiting(service_with, monkeypatch):
    service = service_with(Cli(library("Servo")))
    start = threading.Thread.start

    def no_thread(self):
        if self.name == "library-search":
            raise RuntimeError("can't start new thread")
        start(self)

    monkeypatch.setattr(threading.Thread, "start", no_thread)
    with pytest.raises(RuntimeError):
        asyncio.run(service.search_libraries("servo"))
    monkeypatch.setattr(threading.Thread, "start", start)

    async def again():
        return await asyncio.wait_for(service.search_libraries("servo"), 10)

    assert asyncio.run(again())["success"]


def test_a_server_that_stops_does_not_wait_for_the_searches(service_with):
    service = service_with(Cli(library("Servo")))
    asyncio.run(service.search_libraries("servo"))
    mine = [t for t in threading.enumerate() if t.name.startswith("library-search")]
    assert mine and all(t.daemon for t in mine)


def test_the_searches_leave_the_threads_of_the_server_alone(service_with):
    cli = Cli(library("Servo"))
    service = service_with(cli)
    cli.go.clear()

    async def a_compile_beside_forty_searches():
        asked = [asyncio.create_task(service.search_libraries(f"word{n}")) for n in range(40)]
        await asyncio.sleep(0.1)
        try:
            return await asyncio.wait_for(asyncio.to_thread(lambda: "compiled"), 10)
        finally:
            cli.go.set()
            await asyncio.gather(*asked)

    assert asyncio.run(a_compile_beside_forty_searches()) == "compiled"


@pytest.mark.parametrize("busy", [False, True], ids=["it runs already", "it waits for its turn"])
def test_somebody_who_leaves_does_not_end_the_search_of_the_others(service_with, busy):
    cli = Cli(library("Servo"))
    service = service_with(cli)
    cli.go.clear()

    async def two():
        others = [asyncio.create_task(service.search_libraries(f"word{n}")) for n in range(library_search.AT_ONCE if busy else 0)]
        await asyncio.sleep(0.1)
        first = asyncio.create_task(service.search_libraries("servo"))
        second = asyncio.create_task(service.search_libraries("servo"))
        await asyncio.sleep(0.1)
        first.cancel()
        await asyncio.sleep(0)
        cli.go.set()
        await asyncio.gather(*others)
        return await second

    assert asyncio.run(two())["success"]
    assert [argv[-1] for argv in cli.calls].count("servo") == 1
    assert asyncio.run(service.search_libraries("servo"))["success"]


# ── not on the event loop ────────────────────────────────────────────────


def test_an_answer_is_not_read_on_the_event_loop(service_with, monkeypatch):
    service = service_with(Cli(library("Servo")))
    on_the_loop = []

    def watched(real):
        def call(*args, **kwargs):
            if asyncio._get_running_loop() is not None:
                on_the_loop.append(real.__name__)
            return real(*args, **kwargs)

        return call

    monkeypatch.setattr(json, "loads", watched(json.loads))
    monkeypatch.setattr(json, "dumps", watched(json.dumps))
    assert asyncio.run(service.search_libraries("servo"))["success"]
    assert on_the_loop == []


def test_the_loop_gets_its_turn_while_an_answer_is_read(service_with, monkeypatch):
    """json.loads keeps the interpreter for itself until its end, in whatever thread it runs: every request waited
    0.4 s for three one-letter answers. With a Python function to call for each object the others get their turn."""
    service = service_with(Cli(library("Servo", "1.0.0", "1.1.0")))
    hooks, real = [], json.loads

    def loads(text, **kwargs):
        hooks.append(kwargs.get("object_hook"))
        return real(text, **kwargs)

    monkeypatch.setattr(json, "loads", loads)
    assert asyncio.run(service.search_libraries("servo"))["success"]
    assert len(hooks) == 1 and hooks[0]({"name": "Servo"}) == {"name": "Servo"}


def test_the_route_sends_the_answer_as_it_was_made(client, monkeypatch):
    async def made(_words):
        return {"success": True, "body": b'{"made": "in a thread"}'}

    monkeypatch.setattr(libraries, "arduino_cli", SimpleNamespace(search_libraries=made))
    answer = client.get("/api/libraries/search", params={"q": "servo"})
    assert answer.content == b'{"made": "in a thread"}'
    assert answer.headers["content-type"] == "application/json"


# ── what is in it ────────────────────────────────────────────────────────


def test_it_has_what_the_page_and_the_assistant_read(client, service_with):
    cli = Cli(library("Adafruit NeoPixel", "1.2.0", "1.10.0", "2.0.0-beta.1"))
    service_with(cli)
    answer = search(client, "neopixel")
    assert OPTION in cli.calls[0] and cli.calls[0][-2:] == ["--", "neopixel"]
    assert (answer["success"], answer["total"], answer["error"]) == (True, 1, None)
    [found] = answer["libraries"]
    assert found["name"] == "Adafruit NeoPixel"
    # The newest one that is out, as before; not the beta arduino-cli calls the newest.
    assert found["latest"]["version"] == "1.10.0"
    assert (found["latest"]["author"], found["latest"]["architectures"]) == ("Somebody", ["avr"])
    assert found["available_versions"] == ["1.2.0", "1.10.0", "2.0.0-beta.1"]
    assert list(found["releases"]) == found["available_versions"]  # the list of versions to pick from


def test_a_library_with_betas_only_has_the_one_arduino_cli_says(client, service_with):
    service_with(Cli(library("New", "0.1.0-a", "0.2.0-a", newest="0.2.0-a")))
    assert search(client, "new")["libraries"][0]["latest"]["version"] == "0.2.0-a"


def test_a_word_in_nearly_every_library_brings_those_named_like_it(client, service_with):
    limit = library_search.LIMIT
    others = [library(f"A{n:04} for a display") for n in range(3000)]
    named = [library(f"LCD {n:03}") for n in range(limit - 100)]
    service_with(Cli(library("lcd"), *others, *named))
    answer = search(client, "LCD")
    assert answer["total"] == 1 + len(others) + len(named)
    names = [found["name"] for found in answer["libraries"]]
    assert names == ["lcd", *(x["name"] for x in named), *(x["name"] for x in others[:99])]
    assert len(names) == limit


@pytest.mark.parametrize("words", ["SPI.h", "spi-", "SPI"])
def test_the_name_of_an_include_brings_those_named_like_it_too(client, service_with, words):
    others = [library(f"A{n:04} with a header") for n in range(3000)]
    service_with(Cli(*others, library("TFT_eSPI"), library("ZSPI")))
    names = [found["name"] for found in search(client, words)["libraries"]]
    assert names[:2] == ["TFT_eSPI", "ZSPI"] and len(names) == library_search.LIMIT


def test_all_of_a_shorter_answer_comes_in_its_order(client, service_with):
    found = [library("Zeta"), library("Alpha"), library("Servo")]
    service_with(Cli(*found))
    assert [x["name"] for x in search(client, "servo")["libraries"]] == ["Zeta", "Alpha", "Servo"]


def test_an_arduino_cli_from_before_the_option_is_asked_without_it(client, service_with):
    class Older(Cli):
        def __call__(self, argv, **kw):
            done = super().__call__(argv, **kw)
            if OPTION in argv:
                return SimpleNamespace(returncode=1, stdout="", stderr=f"Error: unknown flag: {OPTION}\n")
            return done

    cli = Older({"name": "Servo", "releases": {"1.0.0": {"sentence": "Old."}, "1.2.0": {"sentence": "New."}}})
    service_with(cli)
    [found] = search(client, "servo")["libraries"]
    assert len(cli.calls) == 2
    assert found["latest"] == {"sentence": "New.", "version": "1.2.0"}
    assert found["releases"] == {"1.0.0": {"version": "1.0.0"}, "1.2.0": {"version": "1.2.0"}}


# ── when it does not go well ─────────────────────────────────────────────


def test_a_failure_is_told_and_the_next_search_asks_again(client, service_with, capsys):
    cli = Cli(library("Servo"))
    cli.returncode, cli.stderr = 1, "Error: Error initializing instance: Loading index file: no such file\n"
    service_with(cli)
    answer = client.get("/api/libraries/search", params={"q": "servo"})
    assert answer.status_code == 500 and answer.json()["detail"]
    assert "Loading index file: no such file" in capsys.readouterr().out  # and the log says why
    cli.returncode = 0
    assert search(client, "servo")["total"] == 1


def test_a_search_that_never_ends_is_given_up(client, service_with):
    def never(argv, **kw):
        assert 0 < kw["timeout"] <= 120
        raise subprocess.TimeoutExpired(argv, kw["timeout"])

    service_with(never)
    answer = client.get("/api/libraries/search", params={"q": "servo"})
    assert answer.status_code == 500 and "too long" in answer.json()["detail"]


def test_nothing_found_is_not_kept(client, service_with):
    cli = Cli()  # an index that is still being downloaded finds nothing
    service_with(cli)
    assert search(client, "servo")["libraries"] == []
    cli.found = [library("Servo")]
    assert search(client, "servo")["total"] == 1
