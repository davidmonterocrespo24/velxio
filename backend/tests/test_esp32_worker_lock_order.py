"""The QEMU worker's two locks are taken in one order only (issue #513).

The QEMU thread runs its callbacks with the IO-thread lock held and asks for
`_sensors_lock` from inside them (`_on_pin_change`). So no other thread may
ask for the IO-thread lock while it holds `_sensors_lock`: the two would wait
for each other for good, which is what froze a board when a membrane keypad
key changed in the middle of a scan.

The worker's command loop is one long function that needs libqemu to run, so
this reads its source: no call to `_lock_iothread` sits inside a
`with _sensors_lock:` block, and nothing releases `_sensors_lock` by hand.
"""
from __future__ import annotations

import ast
from pathlib import Path

_WORKER = Path(__file__).resolve().parent.parent / "app" / "services" / "esp32_worker.py"
_DEFERRED = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)


def _holds_sensors_lock(node: ast.With) -> bool:
    return any(
        isinstance(item.context_expr, ast.Name) and item.context_expr.id == "_sensors_lock"
        for item in node.items
    )


def _calls_inside(node: ast.AST):
    """Calls that run while `node` runs: a function defined there runs later."""
    for child in ast.iter_child_nodes(node):
        if isinstance(child, _DEFERRED):
            continue
        if isinstance(child, ast.Call):
            yield child
        yield from _calls_inside(child)


def _tree() -> ast.AST:
    return ast.parse(_WORKER.read_text(encoding="utf-8"))


def test_iothread_lock_is_never_taken_under_sensors_lock():
    offenders = []
    for node in ast.walk(_tree()):
        if not isinstance(node, ast.With) or not _holds_sensors_lock(node):
            continue
        for stmt in node.body:
            for call in _calls_inside(stmt):
                if isinstance(call.func, ast.Name) and call.func.id == "_lock_iothread":
                    offenders.append(call.lineno)
    assert offenders == [], (
        f"_lock_iothread called with _sensors_lock held at lines {offenders}"
    )


def test_sensors_lock_is_only_taken_with_a_with_block():
    by_hand = []
    for node in ast.walk(_tree()):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr in ("acquire", "release")
            and isinstance(node.func.value, ast.Name)
            and node.func.value.id == "_sensors_lock"
        ):
            by_hand.append(node.lineno)
    assert by_hand == [], f"_sensors_lock taken or released by hand at lines {by_hand}"
