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
# plt.show() with Agg only warns; the figures are sent after the cell.
warnings.filterwarnings("ignore", message=".*non-interactive.*")

requests = os.fdopen(os.dup(0), "r", encoding="utf-8")
replies = os.fdopen(os.dup(1), "w", encoding="utf-8")
devnull = os.open(os.devnull, os.O_RDONLY)
os.dup2(devnull, 0)
lock = threading.Lock()
current = {"id": None, "quiet": False}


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


ipython = start_ipython()
if len(sys.argv) > 1 and sys.argv[1]:
    exec(compile(sys.argv[1], "<prelude>", "exec"), globals())
send({"type": "ready", "python": sys.version.split()[0], "executable": sys.executable,
      "ipython": ipython is not None})
while True:
    try:
        line = requests.readline()
        if not line:
            break
        request = json.loads(line)
        current["id"] = request["id"]
        status = "ok"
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
        try:
            flush_figures()
        except Exception:
            report(None)
        sys.stdout.flush()
        sys.stderr.flush()
        drain()
        send({"type": "done", "status": status})
    except KeyboardInterrupt:
        # An interrupt between cells.
        if current["id"] is not None:
            send({"type": "done", "status": "error"})
