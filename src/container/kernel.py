# A minimal notebook kernel that runs in any container with python3.
#
# Requests arrive on stdin as JSON lines: {"id": n, "code": "..."}.
# Replies leave on the original stdout as JSON lines tagged with the
# request id: stream, display, error and finally done. The cell's own
# stdout and stderr (including subprocesses and C extensions) are captured
# at the file descriptor level, so they cannot corrupt the protocol.
# Written for Python 3.6 and later, since container Pythons vary.
#
# With IPython in the container, cells run through IPython (all its magics,
# top-level await). Otherwise a small translator handles `!command`,
# `%%bash`, `%%capture`, `%%writefile` and a few line magics.
# An optional second argument is Python run before the kernel is ready,
# which can add modules or magics for a particular site.

import ast
import base64
import builtins
import getpass
import io
import json
import os
import subprocess
import sys
import threading
import traceback
import warnings

os.environ.setdefault("MPLBACKEND", "Agg")
# Keep IPython's profile and Matplotlib's font cache out of the /data workspace.
os.environ.setdefault("IPYTHONDIR", "/tmp/.ipython")
os.environ.setdefault("MPLCONFIGDIR", "/tmp/.matplotlib")


def _seed_matplotlib_cache():
    """Copy a pre-baked container fontlist cache into the writable MPLCONFIGDIR."""
    cache_dir = os.environ.get("MPLCONFIGDIR", "")
    if not cache_dir:
        return
    try:
        if os.path.isdir(cache_dir) and any(
            name.startswith("fontlist-") and name.endswith(".json")
            for name in os.listdir(cache_dir)
        ):
            return
        for src_dir in (os.environ.get("NEURODESK_MPL_CACHE", ""), "/opt/matplotlib-cache"):
            if not src_dir or not os.path.isdir(src_dir):
                continue
            files = [
                name for name in os.listdir(src_dir)
                if name.startswith("fontlist-") and name.endswith(".json")
            ]
            if not files:
                continue
            os.makedirs(cache_dir, exist_ok=True)
            for name in files:
                with open(os.path.join(src_dir, name), "rb") as src, open(
                    os.path.join(cache_dir, name), "wb"
                ) as dst:
                    dst.write(src.read())
            return
    except Exception:
        pass


_seed_matplotlib_cache()
# plt.show() with Agg only warns; the figures are sent after the cell.
warnings.filterwarnings("ignore", message=".*non-interactive.*")

requests = os.fdopen(os.dup(0), "r", encoding="utf-8")
replies = os.fdopen(os.dup(1), "w", encoding="utf-8")
devnull = os.open(os.devnull, os.O_RDONLY)
os.dup2(devnull, 0)
lock = threading.Lock()
input_lock = threading.Lock()
input_seq = 0
current = {"id": None, "quiet": False, "allow_stdin": False}


class StdinNotImplementedError(NotImplementedError):
    """Raised when input()/getpass() is called while allow_stdin is False."""


def plain(data):
    """A MIME bundle with every value as text, as the page expects."""
    return {mime: value if isinstance(value, str) else json.dumps(value) for mime, value in data.items()}


def send(message):
    if current.get("quiet") and message["type"] in ("stream", "display", "result"):
        return
    if "data" in message:
        message["data"] = plain(message["data"])
    message["id"] = current["id"]
    with lock:
        replies.write(json.dumps(message) + "\n")
        replies.flush()


SYNC = "\x00ndsync\x00"
synced = {}


def capture(fd, name):
    read_end, write_end = os.pipe()
    os.dup2(write_end, fd)
    os.close(write_end)
    event = threading.Event()
    synced[name] = event

    def pump():
        decoder = io.IncrementalNewlineDecoder(None, False)
        pending = ""
        while True:
            chunk = os.read(read_end, 65536)
            if not chunk:
                return
            pending += chunk.decode("utf-8", "replace")
            while SYNC in pending:
                before, pending = pending.split(SYNC, 1)
                if before:
                    send({"type": "stream", "name": name, "text": before})
                event.set()
            # Hold back a possible partial marker.
            keep = 0
            for size in range(1, len(SYNC)):
                if pending.endswith(SYNC[:size]):
                    keep = size
            text, pending = (pending[:-keep], pending[-keep:]) if keep else (pending, "")
            if text:
                send({"type": "stream", "name": name, "text": text})

    threading.Thread(target=pump, daemon=True).start()


capture(1, "stdout")
capture(2, "stderr")
sys.stdout = io.TextIOWrapper(os.fdopen(1, "wb", 0), encoding="utf-8", write_through=True)
sys.stderr = io.TextIOWrapper(os.fdopen(2, "wb", 0), encoding="utf-8", write_through=True)


def drain():
    """Waits until everything the cell wrote has been sent."""
    for fd, name in ((1, "stdout"), (2, "stderr")):
        synced[name].clear()
        os.write(fd, SYNC.encode())
    for name in ("stdout", "stderr"):
        synced[name].wait(5)


def _request_input(prompt="", password=False):
    """Requests interactive stdin from the Jupyter frontend over the JSON-lines protocol."""
    global input_seq
    if not current.get("allow_stdin") or current.get("id") is None:
        raise StdinNotImplementedError(
            "input() was called, but this frontend does not support input requests."
        )
    with input_lock:
        sys.stdout.flush()
        sys.stderr.flush()
        drain()
        input_seq += 1
        req_id = "%s:%s" % (current["id"], input_seq)
        send({
            "type": "input_request",
            "request_id": req_id,
            "prompt": "" if prompt is None else str(prompt),
            "password": bool(password),
        })
        while True:
            line = requests.readline()
            if not line:
                raise EOFError("EOF when reading a line")
            try:
                msg = json.loads(line)
            except Exception:
                continue
            if not isinstance(msg, dict) or msg.get("type") != "input_reply":
                continue
            if msg.get("request_id") != req_id:
                continue
            if msg.get("cancelled"):
                raise KeyboardInterrupt()
            if msg.get("eof"):
                raise EOFError("EOF when reading a line")
            value = msg.get("value", "")
            if not isinstance(value, str):
                value = str(value)
            if value.endswith("\r\n"):
                value = value[:-2]
            elif value.endswith("\n"):
                value = value[:-1]
            return value


def _kernel_input(prompt=None):
    return _request_input("" if prompt is None else str(prompt), password=False)


def _kernel_getpass(prompt="Password: ", stream=None):
    return _request_input("" if prompt is None else str(prompt), password=True)


builtins.input = _kernel_input
getpass.getpass = _kernel_getpass


def mime_bundle(value):
    data = {"text/plain": repr(value)}
    bundle = getattr(value, "_repr_mimebundle_", None)
    if bundle is not None and not isinstance(value, type):
        try:
            result = bundle()
            if isinstance(result, tuple):
                result = result[0]
            if result:
                data.update(result)
                return data
        except Exception:
            pass
    for method, mime in (("_repr_html_", "text/html"), ("_repr_markdown_", "text/markdown"),
                         ("_repr_svg_", "image/svg+xml"), ("_repr_png_", "image/png"),
                         ("_repr_jpeg_", "image/jpeg"), ("_repr_latex_", "text/latex")):
        render = getattr(value, method, None)
        if render is None or isinstance(value, type):
            continue
        try:
            result = render()
        except Exception:
            continue
        if result is None:
            continue
        if isinstance(result, tuple):
            result = result[0]
        if isinstance(result, bytes):
            result = base64.b64encode(result).decode()
        data[mime] = result
    return data


def display(*values):
    for value in values:
        send({"type": "display", "data": mime_bundle(value)})


BASH = "/bin/bash" if os.path.exists("/bin/bash") else "/bin/sh"


def piped(argv, script=None):
    """Runs a program, copying its output through sys.stdout and sys.stderr."""
    sys.stdout.flush()
    sys.stderr.flush()
    process = subprocess.Popen(argv, stdin=subprocess.PIPE if script is not None else devnull,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def copy(source, target):
        for chunk in iter(lambda: source.read1(65536) if hasattr(source, "read1") else source.read(4096), b""):
            target.write(chunk.decode("utf-8", "replace"))
            target.flush()

    threads = [threading.Thread(target=copy, args=(process.stdout, sys.stdout)),
               threading.Thread(target=copy, args=(process.stderr, sys.stderr))]
    for thread in threads:
        thread.start()
    if script is not None:
        try:
            process.stdin.write(script.encode())
            process.stdin.close()
        except BrokenPipeError:
            pass
    try:
        code = process.wait()
    except KeyboardInterrupt:
        process.terminate()
        raise
    finally:
        for thread in threads:
            thread.join()
    return code


def shell(command):
    """Runs a shell command as `!command` does in IPython."""
    code = piped([BASH, "-c", command])
    namespace["_exit_code"] = code
    return code


def expand(text):
    """IPython's $name expansion in shell lines ($$ is a literal $)."""
    import re

    def replace(match):
        if match.group(0) == "$$":
            return "$"
        name = match.group(1) or match.group(2)
        return str(namespace[name]) if name in namespace else match.group(0)

    return re.sub(r"\$\$|\$\{(\w+)\}|\$(\w+)", replace, text)


def watermark(line):
    import datetime
    import platform
    if "--iversions" in line or "-iv" in line.split():
        for name, module in sorted(sys.modules.items()):
            version = getattr(module, "__version__", None)
            if "." not in name and not name.startswith("_") and isinstance(version, str):
                print("%s: %s" % (name, version))
        return
    print("Last updated: %s\n" % datetime.datetime.now().astimezone().strftime("%Y-%m-%dT%H:%M:%S%z"))
    print("Python implementation: %s" % platform.python_implementation())
    print("Python version       : %s" % platform.python_version())
    print("\nCompiler    : %s" % platform.python_compiler())
    print("OS          : %s" % platform.system())
    print("Release     : %s" % platform.release())
    print("Machine     : %s" % platform.machine())
    print("CPU cores   : %s" % os.cpu_count())


def flush_figures():
    pyplot = sys.modules.get("matplotlib.pyplot")
    if pyplot is None:
        return
    for number in pyplot.get_fignums():
        buffer = io.BytesIO()
        pyplot.figure(number).savefig(buffer, format="png", bbox_inches="tight", dpi=100)
        send({"type": "display", "data": {"image/png": base64.b64encode(buffer.getvalue()).decode(),
                                          "text/plain": "<Figure>"}})
    pyplot.close("all")


namespace = {"__name__": "__main__", "display": display, "__nd_shell": shell, "__nd_expand": expand,
             "__nd_watermark": watermark}


def translate(code):
    """IPython's `!command`, `%%bash` and a few line magics."""
    lines = code.split("\n")
    first = lines[0].strip()
    body = "\n".join(lines[1:])
    for magic in ("%%bash", "%%sh", "%%script bash"):
        if first.startswith(magic):
            import shlex
            args = shlex.split(expand(first[len(magic):]))
            if args[:1] == ["-s"]:
                return "__import__('__main__').piped([%r, '-s'] + %r, %r)" % (BASH, args[1:], body)
            return "__nd_shell(%r)" % body
    for magic in ("%%writefile", "%%file"):
        if first.startswith(magic):
            args = first[len(magic):].split()
            append = "-a" in args or "--append" in args
            name = [arg for arg in args if not arg.startswith("-")][0]
            return ("with open(%r, %r) as __nd_file:\n    __nd_file.write(%r)\nprint(%r)"
                    % (name, "a" if append else "w", body + "\n", ("Appending to %s" if append else "Writing %s") % name))
    out = []
    for line in lines:
        stripped = line.lstrip()
        indent = line[:len(line) - len(stripped)]
        if stripped.startswith("!"):
            out.append("%s__nd_shell(__nd_expand(%r))" % (indent, stripped[1:]))
        elif stripped.startswith("%watermark"):
            out.append("%s__nd_watermark(%r)" % (indent, stripped))
        elif stripped.startswith("%cd "):
            out.append("%s__import__('os').chdir(%r)" % (indent, os.path.expanduser(stripped[4:].strip())))
        elif stripped.startswith("%pip ") or stripped.startswith("%conda "):
            out.append("%s__nd_shell(%r)" % (indent, stripped[1:]))
        elif stripped.startswith("%"):
            out.append(indent + "pass  # " + stripped)
        else:
            out.append(line)
    return "\n".join(out)


AWAIT = getattr(ast, "PyCF_ALLOW_TOP_LEVEL_AWAIT", 0)


def run(code_object):
    """Evaluates compiled code, awaiting it when the cell used top-level await."""
    value = eval(code_object, namespace)
    if code_object.co_flags & 0x80:  # CO_COROUTINE
        import asyncio
        loop = asyncio.new_event_loop()
        try:
            value = loop.run_until_complete(value)
        finally:
            loop.close()
    return value


def execute(code):
    first = code.lstrip().split("\n", 1)[0].strip()
    if first.startswith("%%capture"):
        current["quiet"] = True
        try:
            return execute(code.lstrip().split("\n", 1)[1] if "\n" in code.lstrip() else "")
        finally:
            current["quiet"] = False
    if ipython is not None:
        result = ipython.run_cell(code, store_history=True)
        if not result.success:
            raise CellFailed()
        return
    tree = ast.parse(translate(code), "<cell>", "exec")
    last = None
    if tree.body and isinstance(tree.body[-1], ast.Expr):
        last = tree.body.pop()
    run(compile(tree, "<cell>", "exec", AWAIT))
    if last is not None:
        value = run(compile(ast.Expression(last.value), "<cell>", "eval", AWAIT))
        if value is not None:
            namespace["_"] = value
            send({"type": "result", "data": mime_bundle(value)})


def report(error):
    kind, value, trace = sys.exc_info()
    # Drop the kernel's own frames.
    while trace is not None and trace.tb_frame.f_code.co_filename != "<cell>":
        trace = trace.tb_next
    lines = traceback.format_exception(kind, value, trace)
    send({"type": "error", "ename": kind.__name__, "evalue": str(value), "traceback": lines})


class CellFailed(Exception):
    """IPython has already reported the cell's error."""


def start_ipython():
    try:
        from IPython.core.displayhook import DisplayHook
        from IPython.core.displaypub import DisplayPublisher
        from IPython.core.interactiveshell import InteractiveShell
    except Exception:
        return None

    class Publisher(DisplayPublisher):
        def publish(self, data, metadata=None, *args, **kwargs):
            send({"type": "display", "data": data})

    class Hook(DisplayHook):
        def write_output_prompt(self):
            pass

        def write_format_data(self, format_dict, md_dict=None):
            send({"type": "result", "data": format_dict})

    class Shell(InteractiveShell):
        displayhook_class = Hook
        display_pub_class = Publisher

        def _showtraceback(self, etype, evalue, stb):
            send({"type": "error", "ename": getattr(etype, "__name__", str(etype)), "evalue": str(evalue),
                  "traceback": stb if isinstance(stb, list) else [stb]})

        def system(self, cmd):
            self.user_ns["_exit_code"] = piped([BASH, "-c", self.var_expand(cmd, depth=1)])

        def enable_gui(self, gui=None):
            pass

        def enable_matplotlib(self, gui=None):
            # Figures are rendered with Agg and flushed after each cell by flush_figures().
            return ("inline", "agg")

        def ask_exit(self):
            pass

    try:
        shell_ = Shell.instance(user_ns=namespace)
    except Exception:
        return None
    # The kernel's own names stay out of %who.
    shell_.user_ns_hidden.update({name: namespace[name] for name in namespace if name != "__name__"})
    try:
        shell_.run_line_magic("colors", "nocolor")
    except Exception:
        pass
    return shell_


def _token_bounds(code, cursor_pos):
    pos = max(0, min(int(cursor_pos), len(code)))
    start = pos
    while start > 0 and (code[start - 1].isalnum() or code[start - 1] in "_."):
        start -= 1
    return start, pos, code[start:pos]


_TYPE_MRO_DESC = type.__dict__["__mro__"]
_TYPE_DICT_DESC = type.__dict__["__dict__"]
_TYPE_NAME_DESC = type.__dict__["__name__"]


def _is_any_type(t, candidates):
    """Identity-only type check (never calls metaclass __eq__)."""
    for c in candidates:
        if t is c:
            return True
    return False


def _safe_mro(cls):
    """Reads CPython's native tp_mro without invoking metaclass __mro__ or __getattribute__ hooks."""
    try:
        mro = _TYPE_MRO_DESC.__get__(cls, type)
        return mro if type(mro) is tuple else ()
    except Exception:
        return ()


def _safe_class_dict(cls):
    """Reads CPython's native class __dict__ without invoking metaclass __dict__ or __getattribute__ hooks."""
    try:
        return _TYPE_DICT_DESC.__get__(cls, type)
    except Exception:
        return {}


def _safe_type_name(cls):
    """Reads CPython's native tp_name without invoking metaclass __name__ or __getattribute__ hooks."""
    try:
        name = _TYPE_NAME_DESC.__get__(cls, type)
        return name if type(name) is str else "object"
    except Exception:
        return "object"


def _is_type_obj(obj):
    """True if obj is a type/class using identity checks on native tp_mro (never invokes __class__, __eq__, or __instancecheck__)."""
    for base in _safe_mro(type(obj)):
        if base is type:
            return True
    return False


def _static_instance_dict(obj):
    """Returns an object's instance __dict__ only via CPython's native getset descriptor (never invokes @property __dict__ or __class__)."""
    import types as _types
    obj_type = type(obj)
    if obj_type is _types.ModuleType:
        try:
            d = object.__getattribute__(obj, "__dict__")
            return d if type(d) is dict else None
        except Exception:
            return None
    if _is_type_obj(obj):
        return None
    for base in _safe_mro(obj_type):
        base_dict = _safe_class_dict(base)
        if "__dict__" in base_dict:
            desc = base_dict["__dict__"]
            if type(desc) is _types.GetSetDescriptorType:
                try:
                    d = desc.__get__(obj, obj_type)
                    return d if type(d) is dict else None
                except Exception:
                    return None
            return None
    return None


def _is_data_descriptor(val):
    """True if val overrides instance/class dicts on read: defines __get__ AND (__set__ or __delete__) in its native MRO."""
    has_get = False
    has_mut = False
    for base in _safe_mro(type(val)):
        d = _safe_class_dict(base)
        if "__get__" in d:
            has_get = True
        if "__set__" in d or "__delete__" in d:
            has_mut = True
        if has_get and has_mut:
            return True
    return False


def _static_getattr(obj, attr):
    """Resolves `attr` strictly via native __dict__ and native tp_mro descriptors with Python data-descriptor precedence."""
    if _is_type_obj(obj):
        meta_val, meta_found = None, False
        for base in _safe_mro(type(obj)):
            d = _safe_class_dict(base)
            if attr in d:
                meta_val, meta_found = d[attr], True
                break
        if meta_found and _is_data_descriptor(meta_val):
            return meta_val, True
        for base in _safe_mro(obj):
            d = _safe_class_dict(base)
            if attr in d:
                return d[attr], True
        if meta_found:
            return meta_val, True
        return None, False
    cls_val, cls_found = None, False
    for base in _safe_mro(type(obj)):
        d = _safe_class_dict(base)
        if attr in d:
            cls_val, cls_found = d[attr], True
            break
    if cls_found and _is_data_descriptor(cls_val):
        return cls_val, True
    inst_dict = _static_instance_dict(obj)
    if inst_dict is not None and attr in inst_dict:
        return inst_dict[attr], True
    if cls_found:
        return cls_val, True
    return None, False


def _static_lookup(token):
    """Walks namespace/builtins using _static_getattr (zero descriptor or metaclass hook execution)."""
    import builtins as _builtins
    parts = [p for p in token.split(".") if p]
    if not parts:
        return None, False
    if parts[0] in namespace:
        obj = namespace[parts[0]]
    elif parts[0] in _builtins.__dict__:
        obj = _builtins.__dict__[parts[0]]
    else:
        return None, False
    for attr in parts[1:]:
        obj, found = _static_getattr(obj, attr)
        if not found:
            return None, False
    return obj, True


def _static_attr_names(obj):
    """Collects attribute names from native __dict__ and native class MRO without invoking descriptors, __class__, __eq__, or __dir__."""
    names = set()
    inst_dict = _static_instance_dict(obj)
    if inst_dict is not None:
        names.update(k for k in inst_dict.keys() if type(k) is str)
    cls = obj if _is_type_obj(obj) else type(obj)
    for base in _safe_mro(cls):
        try:
            for k in _safe_class_dict(base).keys():
                if type(k) is str:
                    names.add(k)
        except Exception:
            pass
    return names


def _static_doc(obj):
    """Extracts a docstring string without invoking custom __doc__, __class__, or __eq__ descriptors."""
    import inspect as _inspect
    import types as _types
    raw = None
    obj_type = type(obj)
    if obj_type is _types.MethodType:
        fn = getattr(obj, "__func__", None)
        if _is_any_type(type(fn), (_types.FunctionType, _types.BuiltinFunctionType)):
            raw = fn.__doc__
    elif _is_any_type(obj_type, (_types.FunctionType, _types.BuiltinFunctionType, _types.BuiltinMethodType, _types.ModuleType)):
        raw = obj.__doc__
    elif _is_type_obj(obj):
        cand = _safe_class_dict(obj).get("__doc__")
        if type(cand) is str:
            raw = cand
    else:
        inst_dict = _static_instance_dict(obj)
        if inst_dict is not None and type(inst_dict.get("__doc__")) is str:
            raw = inst_dict["__doc__"]
        else:
            for base in _safe_mro(obj_type):
                cand = _safe_class_dict(base).get("__doc__")
                if cand is not None:
                    if type(cand) is str:
                        raw = cand
                    break
    return _inspect.cleandoc(raw) if type(raw) is str and raw.strip() else None


def _format_default_safe(val):
    """Formats a default argument without calling user __repr__, __str__, __eq__, or metaclass __name__."""
    t = type(val)
    if _is_any_type(t, (int, float, bool, str, bytes, type(None))):
        return repr(val)
    return f"<{_safe_type_name(t)}>"


def _format_signature_safe(sig):
    """Formats an inspect.Signature without invoking __repr__ on user default/annotation objects."""
    import inspect as _inspect
    parts = []
    pos_only = False
    kw_only_started = False
    for param in sig.parameters.values():
        kind = param.kind
        if kind == _inspect.Parameter.POSITIONAL_ONLY:
            pos_only = True
        elif pos_only:
            parts.append("/")
            pos_only = False
        if kind == _inspect.Parameter.KEYWORD_ONLY and not kw_only_started:
            parts.append("*")
            kw_only_started = True
        if kind == _inspect.Parameter.VAR_POSITIONAL:
            kw_only_started = True
            parts.append(f"*{param.name}")
        elif kind == _inspect.Parameter.VAR_KEYWORD:
            parts.append(f"**{param.name}")
        else:
            item = param.name
            if param.default is not _inspect.Parameter.empty:
                item += f"={_format_default_safe(param.default)}"
            parts.append(item)
    if pos_only:
        parts.append("/")
    return f"({', '.join(parts)})"


def complete_code(code, cursor_pos):
    import builtins as _builtins
    import keyword as _keyword
    start, pos, token = _token_bounds(code, cursor_pos)
    if not token:
        return {"matches": [], "cursor_start": pos, "cursor_end": pos}
    if "." in token:
        head, _, prefix = token.rpartition(".")
        obj, found = _static_lookup(head)
        if not found:
            return {"matches": [], "cursor_start": start, "cursor_end": pos}
        candidates = _static_attr_names(obj)
        show_private = prefix.startswith("_")
        matches = sorted(
            f"{head}.{name}"
            for name in candidates
            if name.startswith(prefix) and (show_private or not name.startswith("_"))
        )[:100]
        return {"matches": matches, "cursor_start": start, "cursor_end": pos}
    candidates = set(k for k in namespace.keys() if isinstance(k, str))
    candidates.update(k for k in _builtins.__dict__.keys() if isinstance(k, str))
    candidates.update(_keyword.kwlist)
    show_private = token.startswith("_")
    matches = sorted(
        name for name in candidates
        if name.startswith(token) and (show_private or not name.startswith("_"))
    )[:100]
    return {"matches": matches, "cursor_start": start, "cursor_end": pos}


def inspect_code(code, cursor_pos, detail_level=0):
    import inspect as _inspect
    import types as _types
    _, _, token = _token_bounds(code, cursor_pos)
    token = token.strip(".")
    if not token:
        return {"found": False, "data": {}}
    obj, found = _static_lookup(token)
    if not found:
        return {"found": False, "data": {}}
    lines = []
    # Only compute inspect.signature (with follow_wrapped=False) for exact native function/builtin/method
    # objects so metaclass/descriptor/wrapped traps are never invoked.
    obj_type = type(obj)
    sig_target = None
    sig_holder = None
    if _is_any_type(obj_type, (_types.FunctionType, _types.BuiltinFunctionType, _types.BuiltinMethodType)):
        sig_target = obj
        sig_holder = obj
    elif obj_type is _types.MethodType:
        fn = _types.MethodType.__func__.__get__(obj, _types.MethodType)
        if type(fn) is _types.FunctionType:
            sig_target = obj
            sig_holder = fn
    if sig_target is not None:
        raw_sig, has_sig = _static_getattr(sig_holder, "__signature__")
        if not has_sig or raw_sig is None or type(raw_sig) is _inspect.Signature:
            try:
                sig = _inspect.signature(sig_target, follow_wrapped=False)
                lines.append(f"Signature: {token}{_format_signature_safe(sig)}")
            except Exception:
                lines.append(f"Type: {_safe_type_name(obj_type)}")
        else:
            lines.append(f"Type: {_safe_type_name(obj_type)}")
    else:
        lines.append(f"Type: {_safe_type_name(obj_type)}")
    try:
        doc = _static_doc(obj)
    except Exception:
        doc = None
    if doc:
        lines.append("")
        lines.append(doc)
    if detail_level and detail_level > 0 and _is_any_type(obj_type, (_types.FunctionType, _types.ModuleType)):
        try:
            src_file = _inspect.getsourcefile(obj)
            if src_file:
                lines.append("")
                lines.append(f"File: {src_file}")
        except Exception:
            pass
    return {"found": True, "data": {"text/plain": "\n".join(lines)}}


ipython = start_ipython()
if len(sys.argv) > 1 and sys.argv[1]:
    exec(compile(sys.argv[1], "<prelude>", "exec"), globals())
send({"type": "ready", "python": sys.version.split()[0], "executable": sys.executable,
      "ipython": ipython is not None})
while True:
    try:
        current["id"] = None
        current["allow_stdin"] = False
        line = requests.readline()
        if not line:
            break
        try:
            request = json.loads(line)
        except Exception:
            continue
        if not isinstance(request, dict):
            continue
        req_type = request.get("type", "execute")
        if req_type == "input_reply":
            # Drop any late or stray input_reply arriving after a cell finished or interrupted.
            continue
        if "id" not in request:
            continue
        current["id"] = request["id"]
        if req_type == "complete":
            cursor_pos = request.get("cursor_pos", 0)
            try:
                res = complete_code(request.get("code", ""), cursor_pos)
            except BaseException:
                pos = max(0, int(cursor_pos or 0))
                res = {"matches": [], "cursor_start": pos, "cursor_end": pos}
            send({"type": "complete_reply", **res})
            current["id"] = None
            continue
        if req_type == "inspect":
            try:
                res = inspect_code(request.get("code", ""), request.get("cursor_pos", 0), request.get("detail_level", 0))
            except BaseException:
                res = {"found": False, "data": {}}
            send({"type": "inspect_reply", **res})
            current["id"] = None
            continue
        status = "ok"
        current["allow_stdin"] = bool(request.get("allow_stdin", False))
        try:
            execute(request["code"])
        except KeyboardInterrupt:
            status = "error"
            send({"type": "error", "ename": "KeyboardInterrupt", "evalue": "", "traceback": ["KeyboardInterrupt\n"]})
        except CellFailed:
            status = "error"
        except BaseException as error:
            status = "error"
            if isinstance(error, SystemExit):
                send({"type": "error", "ename": "SystemExit", "evalue": str(error.code), "traceback": []})
            else:
                report(error)
        finally:
            current["allow_stdin"] = False
        try:
            flush_figures()
        except Exception:
            report(None)
        sys.stdout.flush()
        sys.stderr.flush()
        drain()
        send({"type": "done", "status": status})
        current["id"] = None
    except KeyboardInterrupt:
        # An interrupt between cells or before a request finished.
        current["allow_stdin"] = False
        if current["id"] is not None:
            send({"type": "done", "status": "error"})
            current["id"] = None
