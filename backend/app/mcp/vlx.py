"""Convert single-board MCP circuits to and from editor snapshots."""

import json
from datetime import datetime, timezone

from app.mcp.wokwi import VELXIO_TO_WOKWI_BOARD, WOKWI_TO_VELXIO_BOARD

# Canonical editor kinds for unambiguous exports.
BOARD_KINDS = {
    "arduino:avr:uno": "arduino-uno",
    "arduino:avr:mega": "arduino-mega",
    "arduino:avr:nano": "arduino-nano",
    "rp2040:rp2040:rpipico": "raspberry-pi-pico",
    "rp2040:rp2040:rpipicow": "pi-pico-w",
    "esp32:esp32:esp32": "esp32",
    "esp32:esp32:esp32c3": "esp32-c3",
    "esp32:esp32:esp32s3": "esp32-s3",
}
FQBNS = {kind: fqbn for fqbn, kind in BOARD_KINDS.items()}

# Wokwi part types and pin names as the editor's own Wokwi importer reads them
# (frontend/src/utils/wokwiZip.ts wokwiTypeToMetadataId, normalizePinName):
# the .vlx loader applies no mapping of its own, so a type or pin the catalog
# does not know renders nothing and its wires attach to nothing.
PIN_ALIASES = {"ssd1306": {"SDA": "DATA", "SCL": "CLK", "VCC": "VIN"}}


def metadata_id(part_type):
    # Velxio has no half-size breadboard; the full one holds all its holes.
    if part_type == "wokwi-breadboard-half":
        return "breadboard"
    for prefix in ("wokwi-", "board-"):
        if part_type.startswith(prefix):
            return part_type[len(prefix):]
    return part_type


def is_instrument(part_id):
    # Wokwi's own instruments ($serialMonitor) are not parts; the editor drops
    # their wires on import, and Velxio's serial monitor needs none.
    return isinstance(part_id, str) and part_id.startswith("$")


def project_files(files):
    if not isinstance(files, list) or not all(
        isinstance(f, dict)
        and isinstance(f.get("name"), str)
        and isinstance(f.get("content"), str)
        for f in files
    ):
        raise ValueError("Expected a file group containing name/content strings")
    return [{"name": f["name"], "content": f["content"]} for f in files]


def build_vlx(circuit, files, name, language_mode):
    fqbn = circuit["board_fqbn"]
    if fqbn not in BOARD_KINDS:
        raise ValueError(f"Unsupported board FQBN: {fqbn}")
    kind = BOARD_KINDS[fqbn]
    board_alias = {
        "arduino-uno": "uno",
        "arduino-mega": "mega",
        "arduino-nano": "nano",
        "raspberry-pi-pico": "pico",
    }.get(kind, kind)
    board = dict(id=board_alias, boardKind=kind, x=0, y=0)
    if language_mode:
        board["languageMode"] = language_mode
    components = []
    explicit_board = False
    board_types = {kind, f"board-velxio-{kind}", f"board-{kind}"}
    board_ids = {board_alias, kind, "board"}
    for part in circuit["components"]:
        part_type = part["type"]
        if WOKWI_TO_VELXIO_BOARD.get(part_type) == fqbn or part_type in board_types:
            if explicit_board:
                raise ValueError("Expected a single board")
            explicit_board = True
            board.update(id=part["id"], x=part["left"], y=part["top"])
            if part["rotate"] % 360:
                # The editor stores a board's rotation in degrees, like a part's.
                board["rotation"] = part["rotate"] % 360
            continue
        props = dict(part["attrs"])
        if part["rotate"]:
            props["rotation"] = part["rotate"]
        components.append(
            dict(
                id=part["id"],
                metadataId=metadata_id(part_type),
                x=part["left"],
                y=part["top"],
                properties=props,
            )
        )

    # The editor names each board's file group after the board and ignores any
    # other name on load (useSimulatorStore addBoard), so the sketch has to
    # live under group-<board id> or the project opens without it.
    group_id = f"group-{board['id']}"
    board["activeFileGroupId"] = group_id

    ids = {p["id"] for p in components}
    if board["id"] in ids or len(ids) != len(components):
        raise ValueError("Board and component IDs must be unique")

    kinds = {p["id"]: p["metadataId"] for p in components}

    def endpoint(conn, side):
        part = conn[f"{side}_part"]
        pin = conn[f"{side}_pin"]
        if part not in ids:
            if part != board["id"] and part not in board_ids:
                raise ValueError(f"Unknown wire endpoint: {part}")
            part = board["id"]
        pin = PIN_ALIASES.get(kinds.get(part), {}).get(pin, pin)
        return dict(componentId=part, pinName=pin, x=0, y=0)

    def wire(i, c):
        w = dict(id=f"wire-{i}", start=endpoint(c, "from"), end=endpoint(c, "to"),
                 color=c["color"], waypoints=[])
        # Wokwi's seat of a part on a breadboard is a connection with no
        # color; the editor's is a hidden bb wire that re-seats with the part.
        if c["color"] == "":
            w.update(color="#000000", bb=True)
        return w

    wires = [
        wire(i, c)
        for i, c in enumerate(
            c for c in circuit["connections"]
            if not is_instrument(c["from_part"]) and not is_instrument(c["to_part"])
        )
    ]
    project = dict(
        format="velxio-project",
        version=1,
        exportedAt=datetime.now(timezone.utc).isoformat(),
        boards=[board],
        activeBoardId=board["id"],
        components=components,
        wires=wires,
        fileGroups={group_id: project_files(files)},
    )
    if name is not None:
        project["name"] = name
    return json.dumps(project, indent=2)


def parse_vlx(raw):
    try:
        project = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid JSON: {exc}") from exc
    if not isinstance(project, dict) or project.get("format") != "velxio-project":
        raise ValueError("Expected a velxio-project JSON object")
    if project.get("version") != 1:
        raise ValueError("Unsupported VLX version (expected 1)")
    if not isinstance(project.get("boards"), list) or len(project["boards"]) != 1:
        raise ValueError("Expected exactly one board in the snapshot")
    board = project["boards"][0]
    kind = board["boardKind"]
    if kind not in FQBNS:
        raise ValueError(f"Unsupported board kind: {kind}")
    # Read the group the editor would load (group-<board id>); fall back to
    # the saved activeFileGroupId for files other tools wrote.
    group = f"group-{board['id']}"
    if group not in project["fileGroups"]:
        group = board.get("activeFileGroupId")
    if group not in project["fileGroups"]:
        raise ValueError(f"Missing referenced file group: {group}")
    parts = [
        dict(
            id=board["id"],
            # The type the other MCP tools know the board by (wokwi.py), so
            # export_wokwi_json and generate_code_files see it as the board.
            type=VELXIO_TO_WOKWI_BOARD.get(FQBNS[kind], f"board-velxio-{kind}"),
            left=board["x"],
            top=board["y"],
            rotate=board.get("rotation", 0),
            attrs={},
        )
    ]
    for part in project["components"]:
        attrs = dict(part.get("properties", {}))
        parts.append(
            dict(
                id=part["id"],
                type=f"wokwi-{part['metadataId']}",
                left=part["x"],
                top=part["y"],
                rotate=attrs.pop("rotation", 0),
                attrs=attrs,
            )
        )
    connections = [
        dict(
            from_part=w["start"]["componentId"],
            from_pin=w["start"]["pinName"],
            to_part=w["end"]["componentId"],
            to_pin=w["end"]["pinName"],
            # A bb wire is a part's seat on a breadboard: Wokwi's colorless connection.
            color="" if w.get("bb") else w["color"],
        )
        for w in project["wires"]
    ]
    return dict(
        circuit=dict(
            version=1, board_fqbn=FQBNS[kind], components=parts, connections=connections
        ),
        files=project_files(project["fileGroups"][group]),
        name=project.get("name"),
        language_mode=board.get("languageMode"),
    )
