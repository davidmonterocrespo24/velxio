"""The API reference names everything velxio-chip.h declares (velxio-prod #503).

The published reference had drifted from the header: five functions and the
SPI config's on_exchange were in the header and in both hosts, and on no page
a student reads. This test reads the header's functions, the fields of its
config structs and its constants, and fails naming each one that the wiki
reference (docs/wiki/custom-chips-api-reference.md) does not mention.
"""
from __future__ import annotations

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
HEADER = REPO / "backend" / "sdk" / "velxio-chip.h"
REFERENCE = REPO / "docs" / "wiki" / "custom-chips-api-reference.md"


def _code(header_text: str) -> str:
    """The header without its comments, which name things it does not declare."""
    text = re.sub(r"/\*.*?\*/", " ", header_text, flags=re.S)
    return re.sub(r"//[^\n]*", " ", text)


def declared(header_text: str) -> dict[str, set[str]]:
    code = _code(header_text)
    functions = set(re.findall(r"\bextern\b[^;(]*?\b(vx_\w+)\s*\(", code))
    fields: set[str] = set()
    for body, struct in re.findall(r"typedef\s+struct\s*\{(.*?)\}\s*(vx_\w+)\s*;", code, flags=re.S):
        for decl in body.split(";"):
            decl = decl.strip()
            if not decl:
                continue
            m = re.search(r"\(\s*\*\s*(\w+)\s*\)", decl) or re.search(r"(\w+)\s*(?:\[[^\]]*\])?$", decl)
            assert m, f"{struct}: cannot read the field in {decl!r}"
            name = m.group(1)
            # Padding and the forward-compatible tail are not API.
            if not name.startswith("_") and name != "reserved":
                fields.add(f"{struct}.{name}")
    constants = set(re.findall(r"\b(VX_[A-Z0-9_]+)\s*=", code))
    return {"functions": functions, "fields": fields, "constants": constants}


def unnamed(reference_text: str, names: set[str]) -> list[str]:
    """The names (a field as struct.field) the reference never mentions."""
    def mentioned(name: str) -> bool:
        word = name.rsplit(".", 1)[-1]
        return re.search(rf"(?<![\w]){re.escape(word)}(?![\w])", reference_text) is not None
    return sorted(n for n in names if not mentioned(n))


def test_the_header_reads_as_this_test_expects():
    # A parser that reads nothing would pass every check below.
    d = declared(HEADER.read_text(encoding="utf-8"))
    assert len(d["functions"]) >= 30
    assert {"vx_pin_register", "vx_pin_pwm_write", "vx_buffer_read", "vx_blob_write",
            "vx_spi_attach", "vx_uart_write", "vx_rom_read"} <= d["functions"]
    assert {"vx_spi_config.on_exchange", "vx_spi_config.on_done", "vx_i2c_config.on_connect",
            "vx_uart_config.on_rx_byte", "vx_uart_config.baud_rate"} <= d["fields"]
    assert not any(f.endswith((".reserved", "._pad")) for f in d["fields"])
    assert {"VX_OUTPUT", "VX_OUTPUT_LOW", "VX_OUTPUT_HIGH", "VX_EDGE_BOTH"} <= d["constants"]


def test_the_reference_names_every_function_the_header_declares():
    d = declared(HEADER.read_text(encoding="utf-8"))
    missing = unnamed(REFERENCE.read_text(encoding="utf-8"), d["functions"])
    assert missing == [], f"{REFERENCE.name} does not document: {', '.join(missing)}"


def test_the_reference_names_every_field_of_the_config_structs():
    d = declared(HEADER.read_text(encoding="utf-8"))
    missing = unnamed(REFERENCE.read_text(encoding="utf-8"), d["fields"])
    assert missing == [], f"{REFERENCE.name} does not document: {', '.join(missing)}"


def test_the_reference_names_every_constant():
    d = declared(HEADER.read_text(encoding="utf-8"))
    missing = unnamed(REFERENCE.read_text(encoding="utf-8"), d["constants"])
    assert missing == [], f"{REFERENCE.name} does not document: {', '.join(missing)}"


def test_a_name_the_reference_leaves_out_is_named_in_the_failure():
    # The check itself, on a reference without vx_pin_pwm_write and on_exchange.
    d = declared(HEADER.read_text(encoding="utf-8"))
    text = REFERENCE.read_text(encoding="utf-8")
    cut = re.sub(r"vx_pin_pwm_write|on_exchange", "", text)
    assert unnamed(cut, d["functions"]) == ["vx_pin_pwm_write"]
    assert unnamed(cut, d["fields"]) == ["vx_spi_config.on_exchange"]
