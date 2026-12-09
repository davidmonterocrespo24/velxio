"""A partitions.csv the user put among the project files (issue #437).

The Arduino IDE uses a partitions.csv found beside the sketch instead of the
table the Partition Scheme menu names. Both compile paths do the same here,
but only for a table that this module could read whole: the text comes from
the request, so it is parsed, checked and written back out in one canonical
form rather than handed to the build as it arrived.

What a table must be to be used:

- every row is `name, type, subtype, offset, size[, flags]`; numbers are hex
  (0x...) or decimal, with an optional K or M suffix, and an empty offset
  means "right after the previous partition" (gen_esp32part's rules);
- partitions are in ascending order, do not overlap, start at or after
  0x9000 (the table itself sits at 0x8000) and end inside the flash;
- types and subtypes are the ones gen_esp32part knows (below), at most one
  otadata partition and exactly 0x2000 of it, a writable nvs of 0x3000 or
  more, no read-only otadata or coredump;
- there is at least one app partition, and the one the bootloader starts
  (factory, else ota_0, else the first) sits at 0x10000: the flash image the
  simulator loads is read from there.

Anything else is refused with a reason, and the caller builds with the table
of the selected scheme. The check is at least as strict as gen_esp32part's
own (the tool both build paths hand the table to): a table accepted here
must never be the reason a build fails there, because a failure that deep
reads as a build-system fault, not as the user's file.
"""

from __future__ import annotations

import re

USER_PARTITIONS_NAME = 'partitions.csv'

# The app the simulator (and every stock table) expects at this offset.
APP_OFFSET = 0x10000
# First byte after the partition table (0x8000 + one 4 KB sector).
_FIRST_OFFSET = 0x9000
_SECTOR = 0x1000
_APP_ALIGN = 0x10000
_MAX_TEXT = 64 * 1024
_MAX_ENTRIES = 94  # what the 3 KB table holds beside its MD5 entry
_OTADATA_SIZE = 0x2000
_NVS_RW_MIN_SIZE = 0x3000

_NAME_RE = re.compile(r'[A-Za-z0-9_.-]{1,16}')
_NUMBER_RE = re.compile(r'(0[xX][0-9A-Fa-f]{1,8}|[0-9]{1,10})([kKmM]?)')
_FLAGS = {'encrypted', 'readonly'}

# The subtypes gen_esp32part knows by name, with their numbers (a table may
# use either). An app is factory, test or one of the 16 OTA slots; anything
# else the bootloader would not start. The TEE subtypes of recent ESP-IDF
# are left out: older copies of the tool do not know them.
_APP_SUBTYPES: dict[str, int] = {
    'factory': 0x00,
    'test': 0x20,
    **{f'ota_{n}': 0x10 + n for n in range(16)},
}
_DATA_SUBTYPES: dict[str, int] = {
    'ota': 0x00,
    'phy': 0x01,
    'nvs': 0x02,
    'coredump': 0x03,
    'nvs_keys': 0x04,
    'efuse': 0x05,
    'undefined': 0x06,
    'esphttpd': 0x80,
    'fat': 0x81,
    'spiffs': 0x82,
    'littlefs': 0x83,
}
_APP_SUBTYPE_NAMES = {v: k for k, v in _APP_SUBTYPES.items()}
_DATA_SUBTYPE_NAMES = {v: k for k, v in _DATA_SUBTYPES.items()}


def _number(text: str) -> int | None:
    m = _NUMBER_RE.fullmatch(text)
    if m is None:
        return None
    digits, suffix = m.groups()
    value = int(digits, 16) if digits[:2].lower() == '0x' else int(digits, 10)
    if suffix in ('k', 'K'):
        value *= 1024
    elif suffix in ('m', 'M'):
        value *= 1024 * 1024
    return value


def _plain_number(text: str) -> int | None:
    """A number with no K/M suffix (a type or a subtype)."""
    return None if text[-1:] in ('k', 'K', 'm', 'M') else _number(text)


def _type(text: str) -> str | None:
    """'app', 'data' or a custom type as '0xNN' (0x40 to 0xFE); None for
    anything else, the bootloader and partition_table types included."""
    word = text.lower()
    if word in ('app', 'data'):
        return word
    value = _plain_number(text) if text else None
    if value == 0:
        return 'app'
    if value == 1:
        return 'data'
    if value is not None and 0x40 <= value <= 0xFE:
        return f'0x{value:02X}'
    return None


def _subtype(ptype: str, text: str) -> str | None:
    """The subtype by its name when it has one, as '0xNN' otherwise; None
    for one gen_esp32part would refuse (or, for an app, one that is not a
    program slot)."""
    word = text.lower()
    value = _plain_number(text) if text else None
    if ptype == 'app':
        if word in _APP_SUBTYPES:
            return word
        return _APP_SUBTYPE_NAMES.get(value) if value is not None else None
    if ptype == 'data':
        if not text:
            return 'undefined'
        if word in _DATA_SUBTYPES:
            return word
    if value is None or not 0 <= value <= 0xFF:
        return None
    if ptype == 'data' and value in _DATA_SUBTYPE_NAMES:
        return _DATA_SUBTYPE_NAMES[value]
    return f'0x{value:02X}'


def _align(value: int, to: int) -> int:
    return (value + to - 1) // to * to


def find_user_partition_csv(files: list[dict] | None) -> str | None:
    """The text of the project's own partitions.csv, or None.

    Only a file at the top of the project counts, as in the Arduino IDE.
    """
    for f in files or []:
        if str(f.get('name') or '') == USER_PARTITIONS_NAME:
            content = f.get('content')
            return content if isinstance(content, str) else None
    return None


def parse_user_partition_csv(
    text: str, flash_bytes: int,
) -> tuple[list[dict] | None, str | None]:
    """Parse and check a user's partition table.

    Returns (entries, None) for a table the build can use, (None, reason)
    otherwise. Each entry: name, type, subtype, offset, size, flags.
    """
    if not isinstance(text, str) or len(text) > _MAX_TEXT:
        return None, 'the file is too large'
    entries: list[dict] = []
    names: set[str] = set()
    last_end = _FIRST_OFFSET
    for number, raw in enumerate(text.splitlines(), start=1):
        line = raw.split('#', 1)[0].strip()
        if not line:
            continue
        cols = [c.strip() for c in line.split(',')]
        if len(cols) == 5:
            cols.append('')
        if len(cols) != 6:
            return None, f'line {number}: expected name, type, subtype, offset, size[, flags]'
        name, type_text, subtype_text, offset_text, size_text, flags_text = cols
        if not _NAME_RE.fullmatch(name):
            return None, f'line {number}: unusable partition name'
        if name in names:
            return None, f'line {number}: the name {name} is used twice'
        ptype = _type(type_text)
        if ptype is None:
            return None, f'line {number}: type must be app, data or 0x40 to 0xFE'
        subtype = _subtype(ptype, subtype_text)
        if subtype is None:
            return None, f'line {number}: unknown subtype for a partition of type {ptype}'
        flags = sorted({f for f in flags_text.split(':') if f})
        if any(f not in _FLAGS for f in flags):
            return None, f'line {number}: unknown flag'
        size = _number(size_text)
        if size is None or size <= 0 or size % _SECTOR:
            return None, f'line {number}: the size must be a multiple of 4 KB'
        if ptype == 'data':
            if subtype == 'ota':
                if any(e['type'] == 'data' and e['subtype'] == 'ota' for e in entries):
                    return None, f'line {number}: only one otadata partition is allowed'
                if size != _OTADATA_SIZE:
                    return None, f'line {number}: the otadata partition must be 0x2000 in size'
            if subtype in ('ota', 'coredump') and 'readonly' in flags:
                return None, f'line {number}: {name} cannot be read-only'
            if subtype == 'nvs' and size < _NVS_RW_MIN_SIZE and 'readonly' not in flags:
                return None, f'line {number}: an nvs partition needs at least 0x3000'
        align = _APP_ALIGN if ptype == 'app' else _SECTOR
        if offset_text:
            offset = _number(offset_text)
            if offset is None or offset % align:
                return None, (
                    f'line {number}: the offset must be a multiple of '
                    f'{"64" if ptype == "app" else "4"} KB'
                )
            if offset < last_end:
                return None, (
                    f'line {number}: {name} overlaps the partition before it '
                    'or the partition table'
                )
        else:
            offset = _align(last_end, align)
        if offset + size > flash_bytes:
            return None, (
                f'line {number}: {name} ends past the flash size '
                f'({flash_bytes // (1024 * 1024)} MB)'
            )
        if len(entries) >= _MAX_ENTRIES:
            return None, 'too many partitions'
        names.add(name)
        last_end = offset + size
        entries.append({
            'name': name,
            'type': ptype,
            'subtype': subtype,
            'offset': offset,
            'size': size,
            'flags': flags,
        })
    boot = boot_app_partition(entries)
    if boot is None:
        return None, 'it has no app partition'
    if boot['offset'] != APP_OFFSET:
        return None, (
            f'the app partition {boot["name"]} must start at 0x10000 '
            f'(it starts at 0x{boot["offset"]:X})'
        )
    return entries, None


def boot_app_partition(entries: list[dict]) -> dict | None:
    """The app the bootloader starts on a blank otadata: factory, else
    ota_0, else the first app in the table."""
    apps = [e for e in entries if e['type'] == 'app']
    for wanted in ('factory', 'ota_0'):
        for e in apps:
            if e['subtype'] == wanted:
                return e
    return apps[0] if apps else None


def smallest_app_size(entries: list[dict]) -> int:
    """The room a program has: the smallest app partition (what ESP-IDF's
    own size check compares the image against)."""
    return min(e['size'] for e in entries if e['type'] == 'app')


def render_partition_csv(entries: list[dict]) -> str:
    """The table in one canonical form: explicit hex offsets and sizes."""
    lines = ['# Name, Type, SubType, Offset, Size, Flags']
    for e in entries:
        lines.append(
            f'{e["name"]}, {e["type"]}, {e["subtype"]}, '
            f'0x{e["offset"]:X}, 0x{e["size"]:X}, {":".join(e["flags"])}'
        )
    return '\n'.join(lines) + '\n'
