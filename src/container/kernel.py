# A minimal notebook kernel that runs in any container with python3.
#
# Requests arrive on stdin as JSON lines: {"id": n, "code": "..."}.
# Replies leave on the original stdout as JSON lines tagged with the
# request id: stream, display, error and finally done. The cell's own
# stdout and stderr (including subprocesses and C extensions) are captured
# at the file descriptor level, so they cannot corrupt the protocol.
# Written for Python 3.6 and later, since container Pythons vary.

import ast
import base64
import io
import json
import os
import subprocess
import sys
import threading
import traceback

os.environ.setdefault("MPLBACKEND", "Agg")

requests = os.fdopen(os.dup(0), "r", encoding="utf-8")
replies = os.fdopen(os.dup(1), "w", encoding="utf-8")
devnull = os.open(os.devnull, os.O_RDONLY)
os.dup2(devnull, 0)
lock = threading.Lock()
current = {"id": None}


def send(message):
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


def shell(command):
    """Runs a shell command as `!command` does in IPython."""
    sys.stdout.flush()
    sys.stderr.flush()
    return subprocess.call(command, shell=True, executable="/bin/bash" if os.path.exists("/bin/bash") else "/bin/sh")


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


namespace = {"__name__": "__main__", "display": display, "__nd_shell": shell}


def translate(code):
    """IPython's `!command`, `%%bash` and a few line magics."""
    lines = code.split("\n")
    first = lines[0].strip()
    if first.startswith("%%bash") or first.startswith("%%sh") or first.startswith("%%script bash"):
        return "__nd_shell(%r)" % "\n".join(lines[1:])
    out = []
    for line in lines:
        stripped = line.lstrip()
        indent = line[:len(line) - len(stripped)]
        if stripped.startswith("!"):
            out.append("%s__nd_shell(%r)" % (indent, stripped[1:]))
        elif stripped.startswith("%cd "):
            out.append("%s__import__('os').chdir(%r)" % (indent, os.path.expanduser(stripped[4:].strip())))
        elif stripped.startswith("%pip ") or stripped.startswith("%conda "):
            out.append("%s__nd_shell(%r)" % (indent, stripped[1:]))
        elif stripped.startswith("%"):
            out.append(indent + "pass  # " + stripped)
        else:
            out.append(line)
    return "\n".join(out)


def execute(code):
    tree = ast.parse(translate(code), "<cell>", "exec")
    last = None
    if tree.body and isinstance(tree.body[-1], ast.Expr):
        last = tree.body.pop()
    exec(compile(tree, "<cell>", "exec"), namespace)
    if last is not None:
        value = eval(compile(ast.Expression(last.value), "<cell>", "eval"), namespace)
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


send({"type": "ready", "python": sys.version.split()[0], "executable": sys.executable})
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
