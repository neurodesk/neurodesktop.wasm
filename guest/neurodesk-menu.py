#!/usr/bin/python3
"""Install the arm64 view of this session's signed Neurocommand publication."""
from concurrent.futures import ThreadPoolExecutor
import ctypes
import fcntl
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
from collections import defaultdict
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET

REPO = Path("/cvmfs/neurodesk.ardc.edu.au")
COMMAND = REPO / "neurocommand/neurodesk"
DATA = Path.home() / ".local/share/neurodesk-arm64"
MERGE = Path.home() / ".config/menus/applications-merged/neurodesk-arm64.menu"
FIELD = r"[A-Za-z0-9][A-Za-z0-9.+-]*"
TOOL = r"([A-Za-z0-9][A-Za-z0-9_.+-]*)"
BUILDS = [re.compile(rf"{TOOL}_arm64_({FIELD})_(\d{{8}})"),
          re.compile(rf"{TOOL}_({FIELD})_arm64_(\d{{8}})")]


X86_BUILD = re.compile(rf"{TOOL}_({FIELD})_(\d{{8}})")


def inventory():
    builds = defaultdict(dict)
    x86 = defaultdict(dict)
    for entry in os.scandir(REPO / "containers"):
        for pattern in BUILDS:
            match = pattern.fullmatch(entry.name)
            if match and entry.is_dir(follow_symlinks=False):
                tool, version, date = match.groups()
                builds[tool, version][date] = entry.name
                break
        else:
            match = X86_BUILD.fullmatch(entry.name)
            if match and entry.is_dir(follow_symlinks=False):
                tool, version, date = match.groups()
                x86[tool, version][date] = entry.name
    if not builds:
        raise RuntimeError("No arm64 containers in the mounted repository")
    return builds, x86


def install(stage):
    # Use the renderer and metadata from the same signed revision as the images.
    sys.path.insert(0, str(COMMAND))
    import build_menu as menu
    from artifact_renderer import load_bundles, render_bundle

    builds, x86 = inventory()
    library = {
        build: {"id": build, "name": tool, "version": version, "date": date, "architecture": "arm64", "launchers": []}
        for (tool, version), dates in sorted(builds.items()) for date, build in sorted(dates.items())
    }
    catalog = json.loads((COMMAND / "apps.json").read_text())
    # fetch_and_run adds <repository>/containers/modules when present. Give it
    # only the native images so its child shells retain the arm64 MODULEPATH.
    native_images = stage / "repository/containers"
    native_images.mkdir(parents=True)
    for dates in builds.values():
        for build in dates.values():
            (native_images / build).symlink_to(REPO / "containers" / build)
    module_root = stage / "catalog"
    published = set()
    for category in sorted((REPO / "neurodesk-modules").iterdir()):
        for tool in category.glob("*_arm64"):
            for source in tool.glob("*.lua"):
                identity = (tool.name.removesuffix("_arm64"), source.stem)
                if identity not in builds:
                    continue
                destination = module_root / category.name / tool.name
                destination.mkdir(parents=True, exist_ok=True)
                (destination / source.name).symlink_to(source)
                published.add(identity)

    for tool, version in builds.keys() - published:
        dates = builds[tool, version]
        build = dates[max(dates)]
        # Older images already publish transparent command wrappers beside the
        # sandbox, but some lack a modulefile under their normalized arm64 name.
        destination = module_root / "historical" / (tool + "_arm64")
        destination.mkdir(parents=True, exist_ok=True)
        image_variable = "NEURODESK_IMAGE_" + f"{tool}_arm64/{version}".encode().hex().upper()
        (destination / (version + ".lua")).write_text(
            f'-- neurodesk-image {build}.simg\nwhatis("{build}.simg")\n'
            f'prepend_path("PATH", "{REPO}/containers/{build}")\n'
            f'setenv("{image_variable}", "{REPO}/containers/{build}/{build}.simg")\n')

    # Preserve both upstream's arm64 names and the short names used in tutorials.
    manifest = COMMAND / "bundles.json"
    bundles = load_bundles(manifest, catalog) if manifest.exists() else ()
    bundle_names = {bundle.module.name for bundle in bundles}
    aliases = []
    for tool, version in sorted(builds):
        aliases.append(f'module_alias("{tool}/{version}", "{tool}_arm64/{version}")')
    for tool in sorted({tool for tool, version in builds}):
        if tool not in bundle_names:
            aliases.append(f'module_alias("{tool}", "{tool}_arm64")')
    (stage / "aliases.lua").write_text("\n".join(aliases) + "\n")

    tree = ET.Element("Menu")
    ET.SubElement(tree, "Name").text = "Applications"
    root = ET.SubElement(tree, "Menu")
    ET.SubElement(root, "Name").text = "Neurodesk"
    ET.SubElement(root, "DirectoryDir").text = str(DATA / "directories")
    ET.SubElement(root, "AppDir").text = str(DATA / "applications")
    for directory in ("directories", "applications", "icons", "bin"):
        (stage / directory).mkdir()
    # Use the same desktop launch mechanism for an exact dated build, including
    # historical builds without a Neurocommand menu entry.
    shells = stage / "shells"
    shells.mkdir()
    for build in library:
        (shells / (build + ".desktop")).write_text(
            f"[Desktop Entry]\nType=Application\nName={build}\nTerminal=true\n"
            f"Exec=/usr/local/libexec/neurodesk-container shell {build}\n")
    icon_sources = {icon.name: icon for icon in (COMMAND / "icons").glob("*.png")}
    used_icons = {}

    def icon_path(*names):
        candidates = tuple(dict.fromkeys(name for name in (*names, "neurodesk.png") if name in icon_sources))
        if not candidates:
            raise RuntimeError("Neurocommand is missing its default menu icon")
        used_icons[candidates[0]] = candidates
        return DATA / "icons" / candidates[0]

    groups = {}

    def directory(node, key, label, icon):
        filename = key + ".directory"
        ET.SubElement(node, "Directory").text = filename
        (stage / "directories" / filename).write_text(
            f"[Desktop Entry]\nType=Directory\nName={label}\nIcon={icon}\n")

    directory(root, "neurodesk", "Neurodesk", icon_path("aedapt.png"))

    def group(category, tool, reuse_icons=False):
        key = (category, tool)
        if key not in groups:
            parent = root if not tool else group(category, None, reuse_icons)
            name = tool or category
            node = ET.SubElement(parent, "Menu")
            ET.SubElement(node, "Name").text = name
            slug = name.lower().replace(" ", "-")
            image = name.lower().split()[0] + ".png"
            directory(node, ("tool-" if tool else "category-") + slug, name if tool else name.title(),
                      icon_path(image if not reuse_icons or image in used_icons else "neurodesk.png"))
            groups[key] = node
        return groups[key]

    def add(app, script, categories, tool):
        menu.write_app_sh(replace(app, installdir=stage, launcher_command=script))
        desktop = menu.render_app_menu(app)
        name = app.icon_path.stem
        icon = icon_path(name + ".png", name.removesuffix("_arm64") + ".png", tool + ".png")
        desktop = desktop.replace(f"Icon={app.icon_path}\n", f"Icon={icon}\n")
        (stage / "applications" / app.desktop_path.name).write_text(desktop)
        include_app(app.desktop_path.name, categories, tool)

    def include_app(filename, categories, tool, reuse_icons=False):
        for category in dict.fromkeys(categories):
            node = group(category, tool, reuse_icons)
            include = node.find("Include")
            if include is None:
                include = ET.SubElement(node, "Include")
            ET.SubElement(include, "Filename").text = filename

    # The menu has already resolved this exact module from the signed catalog.
    # Load it once in the interactive shell. Explicit invocations and missing
    # modules retain Neurocommand's normal resolution and installation behavior.
    (stage / "module-shell.bash").write_text(r'''if [[ -f $HOME/.bashrc ]]; then source "$HOME/.bashrc"; fi
_neurodesk_upstream=/cvmfs/neurodesk.ardc.edu.au/neurocommand/neurodesk
source "$_neurodesk_upstream/configparser.sh" "$_neurodesk_upstream/config.ini" >/dev/null
export neurodesk_singularity_opts
if ! MODULES_PAGER=cat LMOD_PAGER=cat PAGER=cat module load "$NEURODESK_MENU_MODULE"; then
    exec bash "$_neurodesk_upstream/fetch_and_run.sh" "${NEURODESK_MENU_MODULE%/*}" "${NEURODESK_MENU_MODULE#*/}"
fi
MODULES_PAGER=cat LMOD_PAGER=cat PAGER=cat module help "$NEURODESK_MENU_MODULE" >&2
PS1="[$NEURODESK_MENU_MODULE] ${PS1:-\w\$ }"
unset NEURODESK_MENU_MODULE _neurodesk_upstream
''')

    def published_shell(name, version):
        fallback = shlex.join(["exec", "bash", str(COMMAND / "fetch_and_run.sh"), name, version]) + ' "$@"'
        fast = shlex.join(["exec", "env", f"NEURODESK_MENU_MODULE={name}/{version}",
                           "bash", "--noprofile", "--rcfile", str(DATA / "module-shell.bash"), "-i"])
        return (f"export NEURODESK_CVMFS_ROOT={shlex.quote(str(DATA / 'repository'))}\n"
                f'if [[ $# == 0 && ${{NEURODESK_SHELL_MODE:-host}} == host && ${{CVMFS_DISABLE:-false}} == false ]]; then\n'
                f"    {fast}\nfi\n{fallback}")

    launcher = "/usr/local/libexec/neurodesk-container"
    listed = set()
    for package, record in catalog.items():
        if not package.endswith("_arm64"):
            continue
        tool = package.removesuffix("_arm64")
        for name, spec in record.get("apps", {}).items():
            app = menu.NeurodeskApp("lxde", DATA, name, category=tool, **menu.app_menu_data(spec))
            build = builds.get((tool, app.container_version), {}).get(app.version)
            if not build:
                continue
            listed.add(build)
            if not menu.shown_in_menu(package, record, spec):
                continue
            action = "exec" if app.command and app.terminal else "gui" if app.command else "shell"
            options = ["--apptainer-options", *app.apptainer_args, "--"] if app.apptainer_args else []
            args = [launcher, action, build, *options, *shlex.split(app.command)]
            script = 'exec ' + shlex.join(args) + ' "$@"' if app.command else published_shell(package, app.container_version)
            add(app, script, ["all applications", *record.get("categories", [])], tool)
            if app.command:
                library[build]["launchers"].append({"id": app.desktop_path.name, "label": app.display_name})

    for (tool, version), dates in builds.items():
        for date, build in dates.items():
            if build in listed or catalog.get(tool + "_arm64", {}).get("show_in_menu") is False:
                continue
            app = menu.NeurodeskApp("lxde", DATA, f"{tool}_arm64 {version} ({date})", category=tool)
            add(app, shlex.join(["exec", launcher, "shell", build]), ["other published builds"], tool)

    for bundle in bundles:
        if not all((dep.name, dep.version) in builds for dep in bundle.dependencies):
            continue
        native = replace(bundle, dependencies=tuple(replace(dep, name=dep.name + "_arm64") for dep in bundle.dependencies))
        path = module_root / "bundles" / bundle.module.name
        path.mkdir(parents=True, exist_ok=True)
        # The upstream bundle adds the unfiltered (multi-architecture) module tree.
        # All native dependencies are already present in our category paths.
        module = render_bundle(native, format="lua").splitlines(keepends=True)
        (path / (bundle.module.version + ".lua")).write_bytes(b"".join(
            line for line in module if not line.startswith(b'append_path("MODULEPATH",')))
        app = menu.NeurodeskApp("lxde", DATA, f"{bundle.module.name} {bundle.module.version}", category=bundle.module.name)
        add(app, published_shell(bundle.module.name, bundle.module.version),
            ["all applications", *bundle.categories], bundle.module.name)
    # Neurocommand publishes x86_64 builds without an architecture suffix. Keep its versions discoverable without installing unusable modules.
    for (tool, version), dates in sorted(x86.items()):
        for date, build in sorted(dates.items()):
            library[build] = {"id": build, "name": tool, "version": version, "date": date,
                              "architecture": "x86_64", "launchers": []}
        record = catalog.get(tool, {})
        if record.get("show_in_menu") is False:
            continue
        latest = dates[max(dates)]
        filename = f"x86-{latest}.desktop"
        icon = icon_path(tool + ".png" if tool + ".png" in used_icons else "neurodesk.png")
        (stage / "applications" / filename).write_text(
            f"[Desktop Entry]\nType=Application\nName={tool} {version} (x86_64)\nIcon={icon}\n"
            f"Exec=/usr/bin/cat /run/neurodesk-availability/{latest}\nTerminal=false\n")
        include_app(filename, ["all applications", *record.get("categories", [])], tool, reuse_icons=True)

    # LXPanel loads icons synchronously. Keep each referenced icon local
    # before publishing the menu so opening a submenu needs no network I/O.
    pixbuf = ctypes.CDLL("libgdk_pixbuf-2.0.so.0")
    pixbuf.gdk_pixbuf_new_from_file.restype = ctypes.c_void_p
    pixbuf.gdk_pixbuf_get_width.argtypes = [ctypes.c_void_p]
    pixbuf.gdk_pixbuf_get_height.argtypes = [ctypes.c_void_p]
    unref = ctypes.CDLL("libgobject-2.0.so.0").g_object_unref
    unref.argtypes = [ctypes.c_void_p]

    def copy_icon(item):
        name, candidates = item
        destination = stage / "icons" / name
        for candidate in candidates:
            shutil.copyfile(icon_sources[candidate], destination)
            # Some published arm64 PNGs are single-pixel placeholders.
            image = pixbuf.gdk_pixbuf_new_from_file(bytes(destination), None)
            if image:
                visible = min(pixbuf.gdk_pixbuf_get_width(image), pixbuf.gdk_pixbuf_get_height(image)) > 1
                unref(image)
                if visible:
                    return
        raise RuntimeError(f"No usable published menu icon for {name}")

    with ThreadPoolExecutor(max_workers=6) as workers:
        list(workers.map(copy_icon, sorted(used_icons.items())))
    (stage / "applications.json").write_text(json.dumps(list(library.values()), separators=(",", ":")))
    print(f"{len(builds)} arm64 tool versions from {sum(map(len, builds.values()))} builds", flush=True)
    return ET.tostring(tree, encoding="utf-8", xml_declaration=True)


def main():
    DATA.parent.mkdir(parents=True, exist_ok=True)
    MERGE.parent.mkdir(parents=True, exist_ok=True)
    with (DATA.parent / ".neurodesk-menu.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not DATA.exists():
            with TemporaryDirectory(dir=DATA.parent) as temp:
                stage = Path(temp) / "ready"
                stage.mkdir()
                (stage / "applications.menu").write_bytes(install(stage))
                subprocess.run(["update-desktop-database", str(stage / "applications")], check=True)
                stage.rename(DATA)
        if MERGE.is_symlink():
            return
        pending = MERGE.with_suffix(".tmp")
        pending.unlink(missing_ok=True)
        pending.symlink_to(DATA / "applications.menu")
        pending.replace(MERGE)
    # An already-running LXPanel reuses menu-cached's pre-publication tree
    # across a restart. Drop only its LXDE cache when installing late.
    invalidated = False
    for cache in (Path.home() / ".cache/menus").glob("*"):
        if cache.is_file():
            with cache.open("rb") as contents:
                contents.readline()
                if contents.readline().strip() == b"lxde-applications.menu+hidden":
                    cache.unlink(missing_ok=True)
                    invalidated = True
    if invalidated:
        subprocess.run(["pkill", "-u", str(os.getuid()), "-x", "menu-cached"], check=False)
        subprocess.run(["lxpanelctl", "restart"], env={**os.environ, "DISPLAY": ":0",
                   "XAUTHORITY": f"/run/user/{os.getuid()}/Xauthority"}, check=False)


if __name__ == "__main__":
    main()
