# Runs inside the notebook kernel (kernel.py) before it is ready, on
# NeurodeskEDU pages. It stands in for what a Neurodesk Jupyter server has
# and a browser does not: Lmod's `module`, the network for curl, wget,
# datalad and pip, and ipyniivue's widget. The page does the work through
# the host command /run/kw/bin/nd.

import json as _json
import os as _os
import subprocess as _subprocess
import sys as _sys
import types as _types

_ND = "/run/kw/bin/nd"
_FRONT = "/run/nd/front"
_TOOLS = "/run/nd/tools"
_BACK = "/run/nd/back"


def _write(path, text):
    with open(path, "w") as handle:
        handle.write(text)
    _os.chmod(path, 0o755)


for _dir in (_FRONT, _TOOLS, _BACK):
    _os.makedirs(_dir, exist_ok=True)

# Programs that fetch over the network ask the page to download instead.
_write(_FRONT + "/curl", """#!/bin/sh
plan=$(%(nd)s plan curl "$@") || exit $?
out=$(printf '%%s\\n' "$plan" | sed -n 1p); url=$(printf '%%s\\n' "$plan" | sed -n 2p)
if [ "$out" = "-" ]; then exec %(nd)s fetch "$url"; fi
%(nd)s fetch "$url" > "$out.part" && mv "$out.part" "$out"
""" % {"nd": _ND})
_write(_FRONT + "/wget", """#!/bin/sh
plan=$(%(nd)s plan wget "$@") || exit $?
out=$(printf '%%s\\n' "$plan" | sed -n 1p); url=$(printf '%%s\\n' "$plan" | sed -n 2p)
if [ "$out" = "-" ]; then exec %(nd)s fetch "$url"; fi
%(nd)s fetch "$url" > "$out.part" && mv "$out.part" "$out"
""" % {"nd": _ND})
# The page sends a tar archive of the dataset's files (names may climb to the dataset root, hence -P; -m skips mtimes a fraction of a second ahead of the guest clock).
_write(_FRONT + "/datalad", """#!/bin/sh
status=$(mktemp)
{ %(nd)s datalad "$@"; echo $? > "$status"; } | tar -xPmf -
unpacked=$?
code=$(cat "$status"); rm -f "$status"
if [ "${code:-1}" -eq 0 ] && [ "$unpacked" -ne 0 ]; then code=$unpacked; fi
exit "${code:-1}"
""" % {"nd": _ND})
_write(_FRONT + "/pip", """#!%(python)s
# pip cannot reach a package index from the browser. Packages the container
# already has are reported as installed; anything else is an error.
import re, subprocess, sys
try:
    from importlib import metadata
except ImportError:
    import importlib_metadata as metadata
args = sys.argv[1:]
if not args or args[0] != "install":
    sys.exit(subprocess.call([%(python)r, "-m", "pip"] + args))
wanted, skip = [], False
for arg in args[1:]:
    if skip:
        skip = False
    elif arg in ("-r", "-c", "-e", "-i", "--index-url", "--extra-index-url", "-f", "--find-links", "--target", "-t", "--prefix"):
        skip = True
    elif not arg.startswith("-"):
        wanted.append(arg)
missing = []
for spec in wanted:
    name = re.split(r"[\\[<>=!~; ]", spec, 1)[0]
    try:
        version = metadata.version(name)
    except Exception:
        missing.append(spec)
        continue
    note = "" if spec == name or spec.endswith("==" + version) else " (asked for %%s; this container has %%s)" %% (spec, version)
    print("Requirement already satisfied: %%s %%s%%s" %% (name, version, note))
if missing:
    sys.stderr.write("Cannot install %%s here: the browser has no package index. "
                     "This page only uses packages that the container already has.\\n" %% ", ".join(missing))
    sys.exit(1)
""" % {"python": _sys.executable})
if not _os.path.exists(_FRONT + "/pip3"):
    _os.symlink("pip", _FRONT + "/pip3")
# A plain `tree` for containers without one.
_write(_BACK + "/tree", """#!%(python)s
import os, sys
args, level, ignore, root = sys.argv[1:], None, None, []
i = 0
while i < len(args):
    if args[i] == "-L":
        level = int(args[i + 1]); i += 2; continue
    if args[i] == "-I":
        ignore = args[i + 1]; i += 2; continue
    if not args[i].startswith("-"):
        root.append(args[i])
    i += 1
import fnmatch
dirs = files = 0
def walk(path, prefix, depth):
    global dirs, files
    try:
        names = sorted(n for n in os.listdir(path) if not n.startswith("."))
    except OSError:
        return
    if ignore:
        names = [n for n in names if not any(fnmatch.fnmatch(n, p) for p in ignore.split("|"))]
    for index, name in enumerate(names):
        last = index == len(names) - 1
        full = os.path.join(path, name)
        link = " -> " + os.readlink(full) if os.path.islink(full) else ""
        print(prefix + ("└── " if last else "├── ") + name + link)
        if os.path.isdir(full) and not os.path.islink(full):
            dirs += 1
            if level is None or depth < level:
                walk(full, prefix + ("    " if last else "│   "), depth + 1)
        else:
            files += 1
for top in root or ["."]:
    print(top)
    walk(top, "", 1)
print("\\n%%d directories, %%d files" %% (dirs, files))
""" % {"python": _sys.executable})

_os.environ["PATH"] = ":".join([_FRONT, _TOOLS, _os.environ.get("PATH", "/usr/bin:/bin"), _BACK])


def _nd(*args):
    """Runs the page's host command and returns its output, raising on failure."""
    result = _subprocess.run([_ND] + list(args), stdout=_subprocess.PIPE, stderr=_subprocess.PIPE)
    text = result.stdout.decode("utf-8", "replace")
    if result.stderr:
        _sys.stderr.write(result.stderr.decode("utf-8", "replace"))
    if result.returncode != 0:
        raise RuntimeError(text.strip() or "The page could not complete the request.")
    return text


# Lmod's Python interface, as Neurodesk's Jupyter server has it.
_module = _types.ModuleType("module")
_module.__doc__ = "Loads Neurodesk tools from CVMFS (a browser stand-in for Lmod)."
_loaded = []


async def _load(*names):
    for name in names:
        print(_nd("module", "load", name), end="")
        if name not in _loaded:
            _loaded.append(name)
        tool = name.split("/", 1)[0].split("_", 1)[0].lower()
        if tool == "fsl":
            _os.environ.setdefault("FSLOUTPUTTYPE", "NIFTI_GZ")


async def _unload(*names):
    for name in names:
        _nd("module", "unload", name)
        if name in _loaded:
            _loaded.remove(name)


async def _purge():
    _nd("module", "purge")
    del _loaded[:]


async def _list():
    return list(_loaded)


async def _avail(*names):
    print(_nd("module", "avail", *names), end="")


_module.load = _load
_module.unload = _unload
_module.purge = _purge
_module.list = _list
_module.avail = _avail
_sys.modules["module"] = _module


# ipyniivue's viewer, shown by the page with NiiVue.
class NiiVue(object):
    """A NiiVue viewer of files in the workspace."""

    def __init__(self, **options):
        self.options = options
        self.volumes = []

    def load_volumes(self, volumes):
        self.volumes = [dict(volume) for volume in volumes]

    def add_volume(self, volume):
        self.volumes.append(dict(volume))

    def _repr_mimebundle_(self, include=None, exclude=None):
        volumes = []
        for volume in self.volumes:
            volume = dict(volume)
            path = volume.get("path") or volume.get("url") or ""
            if path and "://" not in path:
                volume["path"] = _os.path.abspath(path)
            volumes.append(volume)
        names = ", ".join(_os.path.basename(v.get("path", "")) for v in volumes)
        return {"application/vnd.neurodesk.niivue+json": _json.dumps({"volumes": volumes, "options": self.options}),
                "text/plain": "NiiVue viewer: %s" % names}


_ipyniivue = _types.ModuleType("ipyniivue")
_ipyniivue.NiiVue = NiiVue
_sys.modules["ipyniivue"] = _ipyniivue

try:
    import watermark as _watermark_check  # noqa: F401
except ImportError:
    # Neurodesk notebooks end with %watermark; give containers without it a plain one.
    _wm = _types.ModuleType("watermark")
    _wm.load_ipython_extension = lambda shell: shell.register_magic_function(watermark, "line", "watermark")  # noqa: F821
    _sys.modules["watermark"] = _wm

if ipython is not None:  # noqa: F821 (defined by kernel.py)
    # %pip runs `python -m pip`, which would bypass the stand-in above.
    ipython.register_magic_function(lambda line: ipython.system("pip " + line), "line", "pip")  # noqa: F821
