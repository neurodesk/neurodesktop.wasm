#!/usr/bin/python3

import json
import os
import re
import shlex
import subprocess
import sys
from collections import defaultdict
from pathlib import Path
from xml.etree import ElementTree as xml


REPOSITORY = Path("/cvmfs/neurodesk.ardc.edu.au")
LAUNCHER = "/usr/local/libexec/neurodesk-container"
TOOL = r"(?P<tool>[A-Za-z0-9][A-Za-z0-9_.+-]*)"
VERSION = r"(?P<version>[A-Za-z0-9.+-]+)"
DATE = r"(?P<date>[0-9]{8})"
ARM64_BUILD = re.compile(rf"{TOOL}_arm64_{VERSION}_{DATE}")
LEGACY_ARM64_BUILD = re.compile(rf"{TOOL}_{VERSION}_arm64_{DATE}")
SAFE_COMMAND = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.+-]*")
SAFE_ARGUMENT = re.compile(r"[A-Za-z0-9_./+:-]+")


def inventory():
    tools = defaultdict(list)
    with os.scandir(REPOSITORY / "containers") as entries:
        for entry in entries:
            match = ARM64_BUILD.fullmatch(entry.name) or LEGACY_ARM64_BUILD.fullmatch(entry.name)
            if match and entry.is_dir(follow_symlinks=False):
                tools[match["tool"]].append((match["date"], match["version"], entry.name))
    if not tools:
        raise RuntimeError("No arm64 build directories found on the mounted CVMFS repository")
    return tools


def gui_commands():
    commands = defaultdict(list)
    try:
        with (REPOSITORY / "neurocommand/neurodesk/apps.json").open() as source:
            metadata = json.load(source)
    except (OSError, ValueError) as error:
        print(f"Could not read the published GUI entries: {error}", file=sys.stderr)
        return commands

    for package, record in metadata.items():
        if not package.endswith("_arm64"):
            continue
        for entry, app in record.get("apps", {}).items():
            name, sep, version = entry.rpartition(f"-{package} ")
            if not sep or not app.get("exec") or app.get("apptainer_args"):
                continue
            try:
                args = shlex.split(app["exec"])
            except ValueError:
                continue
            if not args or not SAFE_COMMAND.fullmatch(args[0]) or not all(SAFE_ARGUMENT.fullmatch(arg) for arg in args[1:]):
                continue
            label = name.removesuffix("GUI").strip()
            commands[package.removesuffix("_arm64"), version].append((label, args))
    return commands


def desktop_value(text):
    return text.replace("\\", "\\\\").replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t")


def element(parent, tag, text=None):
    child = xml.SubElement(parent, tag)
    child.text = text
    return child


def submenu(parent, key, label, directories):
    menu = element(parent, "Menu")
    element(menu, "Name", key)
    directory = f"{key}.directory"
    (directories / directory).write_text(f"[Desktop Entry]\nType=Directory\nName={desktop_value(label)}\nIcon=applications-science\n", encoding="utf-8")
    element(menu, "Directory", directory)
    return menu


def launcher(include, launchers, entry_id, name, args, terminal):
    filename = f"{entry_id}.desktop"
    text = (
        f"[Desktop Entry]\nType=Application\nName={desktop_value(name)}\n"
        f"Exec={LAUNCHER} {' '.join(args)}\nTerminal={'true' if terminal else 'false'}\n"
        f"Icon={'utilities-terminal' if terminal else 'applications-science'}\n"
    )
    (launchers / filename).write_text(text, encoding="utf-8")
    element(include, "Filename", filename)


def main():
    tools = inventory()
    graphical = gui_commands()
    home = Path.home()
    data = Path(os.environ.get("XDG_DATA_HOME") or home / ".local/share") / "neurodesk-arm64"
    conf = Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config") / "menus/applications-merged"
    launchers = data / "launchers"
    directories = data / "directories"
    for directory in (launchers, directories, conf):
        directory.mkdir(parents=True, exist_ok=True)

    tree = xml.Element("Menu")
    element(tree, "Name", "Applications")
    menu = submenu(tree, "neurodesk-arm64", "Neurodesk (arm64)", directories)
    element(menu, "AppDir", str(launchers))
    element(menu, "DirectoryDir", str(directories))

    sorted_tools = sorted(tools.items(), key=lambda item: item[0].lower())
    for start, end in ("09", "af", "gl", "mr", "sz"):
        group_tools = [(tool, builds) for tool, builds in sorted_tools if start <= tool[0].lower() <= end]
        if not group_tools:
            continue
        group = submenu(menu, f"neurodesk-{start}-{end}", f"{start.upper()}–{end.upper()}", directories)
        for tool, builds in group_tools:
            tool_menu = submenu(group, f"neurodesk-tool-{tool}", tool, directories)
            include = element(tool_menu, "Include")
            for date, version, build in sorted(builds, reverse=True):
                label = f"{version} ({date[:4]}-{date[4:6]}-{date[6:]})"
                launcher(include, launchers, f"{build}-shell", f"Shell · {label}", ["shell", build], True)
                for i, (name, args) in enumerate(graphical[tool, version]):
                    launcher(include, launchers, f"{build}-gui-{i}", f"{name} · {label}", ["gui", build, *args], False)

    target = conf / "neurodesk-arm64.menu"
    staged = target.with_suffix(".tmp")
    staged.write_bytes(xml.tostring(tree, encoding="utf-8", xml_declaration=True))
    staged.replace(target)

    authority = Path("/run/user") / str(os.getuid()) / "Xauthority"
    if authority.exists():
        subprocess.run(["lxpanelctl", "restart"], env={**os.environ, "DISPLAY": ":0", "XAUTHORITY": str(authority)}, check=False)
    print(f"{sum(map(len, tools.values()))} arm64 builds across {len(tools)} tools")


if __name__ == "__main__":
    main()
