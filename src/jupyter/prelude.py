# Runs inside Neurodesk Container Python kernels (via PythonKernel prelude)
# before the first user cell executes. Provides:
# - `ipyniivue` inline viewer shim (`application/vnd.neurodesk.niivue+json`)
# - `git`, `curl`, `wget`, `datalad`, `pip`, `tree` via `/run/kw/bin/nd`
# - `module` / `ml` Python API (`import module`), `%ml`/`%module` magics,
#   `!ml ...` env propagation, and `BASH_ENV=/run/modules/init.sh` for `%%bash`.

import os as _os
import shlex as _shlex
import subprocess as _subprocess
import sys as _sys
import types as _types

_ND = "/run/kw/bin/nd"
_FRONT = "/run/nd/front"
_BACK = "/run/nd/back"


def _write_exec(path, content):
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(content)
    _os.chmod(path, 0o755)


for _d in (_FRONT, _BACK):
    _os.makedirs(_d, exist_ok=True)

_write_exec(_FRONT + "/git", """#!/bin/sh
exec %s git "$@"
""" % _ND)

_write_exec(_FRONT + "/curl", """#!/bin/sh
plan=$(%s plan curl "$@") || exit $?
out=$(printf '%%s\\n' "$plan" | sed -n 1p)
url=$(printf '%%s\\n' "$plan" | sed -n 2p)
if [ "$out" = "-" ]; then exec %s fetch "$url"; fi
if [ "$out" = "/dev/null" ] || { [ -e "$out" ] && [ ! -f "$out" ]; }; then
  exec %s fetch "$url" > "$out"
fi
%s fetch "$url" > "$out.part" && mv -f "$out.part" "$out"
""" % (_ND, _ND, _ND, _ND))

_write_exec(_FRONT + "/wget", """#!/bin/sh
plan=$(%s plan wget "$@") || exit $?
out=$(printf '%%s\\n' "$plan" | sed -n 1p)
url=$(printf '%%s\\n' "$plan" | sed -n 2p)
if [ "$out" = "-" ]; then exec %s fetch "$url"; fi
if [ "$out" = "/dev/null" ] || { [ -e "$out" ] && [ ! -f "$out" ]; }; then
  exec %s fetch "$url" > "$out"
fi
%s fetch "$url" > "$out.part" && mv -f "$out.part" "$out"
""" % (_ND, _ND, _ND, _ND))

_write_exec(_FRONT + "/datalad", """#!/bin/sh
exec %s datalad "$@"
""" % _ND)

_write_exec(_FRONT + "/pip", """#!%s
import re, subprocess, sys
try:
    from importlib import metadata
except ImportError:
    import importlib_metadata as metadata
args = sys.argv[1:]
if not args or args[0] != "install":
    sys.exit(subprocess.call([%r, "-m", "pip"] + args))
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
    print(f"Requirement already satisfied: {name} {version}")
if missing:
    sys.stderr.write("Cannot install " + ", ".join(missing) + " in browser container kernel: packages already in the container are available, or use the Pyodide kernel for pure-Python micropip installs.\\n")
    sys.exit(1)
""" % (_sys.executable, _sys.executable))

if not _os.path.exists(_FRONT + "/pip3"):
    try:
        _os.symlink("pip", _FRONT + "/pip3")
    except OSError:
        pass

_write_exec(_BACK + "/tree", """#!%s
import fnmatch, os, sys
args, level, ignore, roots = sys.argv[1:], None, None, []
i = 0
while i < len(args):
    if args[i] == "-L" and i + 1 < len(args):
        level = int(args[i + 1]); i += 2; continue
    if args[i] == "-I" and i + 1 < len(args):
        ignore = args[i + 1]; i += 2; continue
    if not args[i].startswith("-"):
        roots.append(args[i])
    i += 1
def walk(path, prefix, depth):
    try:
        names = sorted(n for n in os.listdir(path) if not n.startswith("."))
    except OSError:
        return
    if ignore:
        names = [n for n in names if not any(fnmatch.fnmatch(n, p) for p in ignore.split("|"))]
    for idx, name in enumerate(names):
        last = idx == len(names) - 1
        full = os.path.join(path, name)
        print(prefix + ("└── " if last else "├── ") + name)
        if os.path.isdir(full) and not os.path.islink(full):
            if level is None or depth < level:
                walk(full, prefix + ("    " if last else "│   "), depth + 1)
for top in roots or ["."]:
    print(top)
    walk(top, "", 1)
""" % _sys.executable)

_cur_path = _os.environ.get("PATH", "")
_parts = [p for p in _cur_path.split(":") if p and p not in (_FRONT, _BACK)]
_os.environ["PATH"] = ":".join([_FRONT] + _parts + [_BACK])
_CALLER_BUILD = __NEURODESK_CALLER_BUILD__
_os.environ["BASH_ENV"] = "/run/modules/init.sh"
_os.environ["_ND_CALLER"] = _CALLER_BUILD

# --- ipyniivue shim (injected from src/jupyter/ipyniivue_shim.py) ---
_ipyniivue_mod = _types.ModuleType("ipyniivue")
exec(__NEURODESK_IPYNIIVUE_SOURCE__, _ipyniivue_mod.__dict__)
_sys.modules["ipyniivue"] = _ipyniivue_mod

# --- module / ml support inside Container notebooks ---
def _apply_module_shell_code(code: str) -> bool:
    failed = False
    for line in code.splitlines():
        s = line.strip()
        if not s:
            continue
        if s == "false":
            failed = True
        elif s.startswith("export "):
            rest = s[7:]
            if "=" in rest:
                key, raw_val = rest.split("=", 1)
                parts = _shlex.split(raw_val)
                val = parts[0] if parts else ""
                _os.environ[key.strip()] = val
        elif s.startswith("unset "):
            for key in _shlex.split(s[6:]):
                _os.environ.pop(key, None)
    return failed


def _run_module_cmd(how: str, argv: list[str]) -> int:
    env = dict(_os.environ)
    env["_ND_CALLER"] = _CALLER_BUILD
    proc = _subprocess.run(
        ["/run/kw/bin/_module", how, *argv],
        env=env,
        capture_output=True,
        text=True,
    )
    if proc.stderr:
        _sys.stdout.write(proc.stderr)
        _sys.stdout.flush()
    failed = _apply_module_shell_code(proc.stdout) if proc.stdout else False
    if proc.returncode != 0:
        return proc.returncode
    return 1 if failed else 0


class _ModuleFacade(_types.ModuleType):
    def load(self, *names: str) -> int:
        return _run_module_cmd("module", ["load", *names])

    def unload(self, *names: str) -> int:
        return _run_module_cmd("module", ["unload", *names])

    def purge(self) -> int:
        return _run_module_cmd("module", ["purge"])

    def list(self) -> int:
        return _run_module_cmd("module", ["list"])

    def avail(self, *terms: str) -> int:
        return _run_module_cmd("module", ["avail", *terms])

    def spider(self, *terms: str) -> int:
        return _run_module_cmd("module", ["spider", *terms])

    def show(self, *terms: str) -> int:
        return _run_module_cmd("module", ["show", *terms])


_module_api = _ModuleFacade("module")
_sys.modules["module"] = _module_api

# Hook IPython line magics (%ml, %module) and !ml / !module bang commands.
try:
    from IPython import get_ipython as _get_ipython
    _ip = _get_ipython()
    if _ip is not None:
        def _ml_magic(line: str):
            _run_module_cmd("ml", _shlex.split(line))

        def _module_magic(line: str):
            _run_module_cmd("module", _shlex.split(line))

        _ip.register_magic_function(_ml_magic, "line", "ml")
        _ip.register_magic_function(_module_magic, "line", "module")

        _orig_system = _ip.system

        def _nd_system(cmd: str):
            stripped = cmd.strip()
            if stripped and not any(op in stripped for op in ("&&", "||", ";", "|", "\n")):
                try:
                    tokens = _shlex.split(stripped)
                except ValueError:
                    tokens = []
                if tokens and tokens[0] in ("ml", "module"):
                    rc = _run_module_cmd(tokens[0], tokens[1:])
                    _ip.user_ns["_exit_code"] = rc
                    return
            return _orig_system(cmd)

        _ip.system = _nd_system
        _ip.system_raw = _nd_system
except Exception:
    pass
