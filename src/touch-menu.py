"""Read a searchable snapshot of the LXPanel menu already generated in the guest."""
import base64
import ctypes as C
import json
from pathlib import Path
import shutil
import sys


def read_menu():
    # menu-cache 1.2 is the format shipped in the guest. The +hidden variant
    # includes desktop visibility flags and TryExec, just as LXPanel sees them.
    directory = Path.home() / ".cache/menus"
    for cache in sorted(directory.glob("*"), key=lambda f: f.stat().st_mtime, reverse=True):
        if not cache.is_file():
            continue
        with cache.open() as source:
            if source.readline().strip() != "1.2" or source.readline().strip() != "lxde-applications.menu+hidden":
                continue
            stat = cache.stat()
            revision = f"{cache.name}:{stat.st_ino}:{stat.st_mtime_ns}:{stat.st_size}"
            if sys.argv[1:] == [revision]:
                print(json.dumps({"revision": revision}))
                sys.exit(0)
            lines = iter(source.read().splitlines())
        break
    else:
        raise RuntimeError("LXPanel has not populated its menu yet")
    paths = [next(lines)[1:] for _ in range(int(next(lines)))]
    next(lines)  # Extra desktop environment names, following the built-in LXDE flag.

    def item(marker):
        label, _, icon, filename, directory = (next(lines) for _ in range(5))
        entry = {"label": label, "icon": icon}
        if marker.startswith("+"):
            flags = int(next(lines))
            children = []
            for child in lines:
                if not child:
                    break
                if child != "-":  # A single dash is a visual separator.
                    visible = item(child)
                    if visible:
                        children.append(visible)
            if children and not flags & 4:
                return dict(entry, folder=marker[1:], children=children)
        elif marker.startswith("-"):
            _, _, flags, desktops, try_exec, _, _, _ = (next(lines) for _ in range(8))
            if not (int(flags) & 4) and (not int(desktops) or int(desktops) & 1) and (not try_exec or shutil.which(try_exec)):
                index = int(directory)
                if 0 <= index < len(paths):
                    return dict(entry, entry=str(Path(paths[index]) / (filename or marker[1:])))
        else:
            raise ValueError("Unexpected LXPanel menu record")
        return None

    return revision, item(next(lines))["children"]


revision, entries = read_menu()
entries.extend([{"label": "Run…", "icon": "system-run", "run": True},
                {"label": "Log out…", "icon": "system-log-out", "entry": "/usr/share/applications/lxde-logout.desktop"}])


def bind(lib, name, result, *args):
    fn = getattr(lib, name)
    fn.restype = result
    fn.argtypes = args
    return fn


ptr, string, integer = C.c_void_p, C.c_char_p, C.c_int
gtk = C.CDLL("libgtk-3.so.0")
bind(gtk, "gtk_init_check", integer, ptr, ptr)(None, None)
theme = bind(gtk, "gtk_icon_theme_get_default", ptr)()
lookup = bind(gtk, "gtk_icon_theme_lookup_icon", ptr, ptr, string, integer, integer)
filename = bind(gtk, "gtk_icon_info_get_filename", string, ptr)
icons = {}


def load_icon(key):
    if not key or key in icons:
        return
    image = key if key.startswith(b"/") else None
    if not image and theme:
        info = lookup(theme, key, 32, 0)
        image = filename(info) if info else None
    if image:
        file = Path(image.decode())
        mime = {".png": "image/png", ".svg": "image/svg+xml"}.get(file.suffix.lower())
        if mime and file.is_file():
            icons[key] = f"data:{mime};base64," + base64.b64encode(file.read_bytes()).decode()


def collect(rows):
    for row in rows:
        load_icon(row["icon"].encode())
        if "children" in row:
            collect(row["children"])


collect(entries)
print(json.dumps({"revision": revision, "entries": entries, "icons": {key.decode(): data for key, data in icons.items()}},
                 separators=(",", ":")))
