"""One bounded SSH sandbox request. POSIX + Python 3.9+, standard library only.

File tools reject symlinks and traverse using directory descriptors. Execution
has the SSH account's full authority; the workspace is NOT an OS jail.
"""
import base64
import errno
import hashlib
import json
import os
import platform
import re
import selectors
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import time
import uuid

MAX_WRITE = 2_000_000
MAX_READ = 128_000
MAX_DOWNLOAD = 5_000_000
MAX_ENVELOPE = 4_000_000
STREAM_CHUNK = 65536
MAX_STREAM_FRAME = 1_048_576
MAX_STREAM_BYTES = 2_000_000_000


class FileLimitError(Exception):
    pass
ENV_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
# Computer use on a KVM computer's X display, after Anthropic's reference
# computer tool: xdotool input, ImageMagick screenshots scaled to a bounded width.
DESKTOP_DISPLAY = ":1"
DESKTOP_MAX_WIDTH = 1280
DESKTOP_MAX_IMAGE = 200_000
DESKTOP_KEY = re.compile(r"^[A-Za-z0-9_+]+$")
DESKTOP_BUTTONS = {"click": "1", "right_click": "3", "middle_click": "2"}
DESKTOP_SCROLL = {"up": "4", "down": "5", "left": "6", "right": "7"}


def components(value, absolute=False):
    if not isinstance(value, str) or "\x00" in value or "\\" in value:
        raise ValueError("Invalid path")
    if absolute != value.startswith("/"):
        raise ValueError("Expected an absolute root" if absolute else "Expected a relative path")
    parts = [p for p in value.split("/") if p not in ("", ".")]
    if any(p == ".." for p in parts):
        raise ValueError("Parent traversal is not allowed")
    return parts


def directory_at(parent, parts, create=False):
    fd = os.dup(parent)
    try:
        for part in parts:
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def root_fd(root):
    start = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        return directory_at(start, components(root, absolute=True))
    finally:
        os.close(start)


def file_operation(root, tool, args):
    parts = components(args.get("path", "."))
    fd = root_fd(root)
    try:
        if tool == "list_dir":
            directory = directory_at(fd, parts)
            try:
                entries = []
                truncated = False
                with os.scandir(directory) as listing:
                    for entry in listing:
                        if len(entries) >= 1000:
                            truncated = True
                            break
                        info = entry.stat(follow_symlinks=False)
                        kind = "dir" if stat.S_ISDIR(info.st_mode) else "symlink" if stat.S_ISLNK(info.st_mode) else "file"
                        entries.append({"name": entry.name, "type": kind, "size": info.st_size})
                return {"path": args.get("path", "."), "entries": sorted(entries, key=lambda e: e["name"]), "truncated": truncated}
            finally:
                os.close(directory)
        if not parts:
            raise ValueError("A file path is required")
        parent = directory_at(fd, parts[:-1], create=tool == "write_file")
        try:
            name = parts[-1]
            if tool == "write_file":
                content = args.get("content")
                encoding = args.get("encoding", "utf8")
                if not isinstance(content, str) or len(content) > MAX_ENVELOPE:
                    raise ValueError("Invalid content")
                if encoding == "base64":
                    content = base64.b64decode(content, validate=True)
                elif encoding == "utf8":
                    content = content.encode("utf8")
                else:
                    raise ValueError("Invalid encoding")
                if len(content) > MAX_WRITE:
                    raise ValueError("File exceeds write limit")
                try:
                    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
                    if not stat.S_ISREG(info.st_mode):
                        raise ValueError("Target is not a regular file")
                except FileNotFoundError:
                    pass
                temp = ".toolplane-write-" + uuid.uuid4().hex
                out = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
                try:
                    with os.fdopen(out, "wb") as stream:
                        stream.write(content)
                        stream.flush()
                        os.fsync(stream.fileno())
                    os.replace(temp, name, src_dir_fd=parent, dst_dir_fd=parent)
                finally:
                    try:
                        os.unlink(temp, dir_fd=parent)
                    except FileNotFoundError:
                        pass
                return {"path": args["path"], "bytes": len(content)}
            if tool == "delete_file":
                try:
                    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
                    if not stat.S_ISREG(info.st_mode):
                        raise ValueError("Target is not a regular file")
                    os.unlink(name, dir_fd=parent)
                except FileNotFoundError:
                    if args.get("missingOk") is not True:
                        raise
                return {"path": args["path"], "deleted": True}
            inp = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
            with os.fdopen(inp, "rb") as stream:
                if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                    raise ValueError("Target is not a regular file")
                limit = MAX_DOWNLOAD if tool == "download_file" else MAX_READ
                content = stream.read(limit + 1)
                if tool == "download_file":
                    if len(content) > limit:
                        raise ValueError("File exceeds download limit")
                    return {"path": args["path"], "filename": name, "size": len(content), "encoding": "base64", "content": base64.b64encode(content).decode("ascii")}
                return {"path": args["path"], "content": content[:limit].decode("utf8", errors="replace"), "truncated": len(content) > limit}
        finally:
            os.close(parent)
    finally:
        os.close(fd)


def stop_group(proc):
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def validate_env(env):
    if not isinstance(env, dict) or len(env) > 128:
        raise ValueError("Invalid environment")
    for k, v in env.items():
        if (
            not isinstance(k, str)
            or not ENV_NAME.match(k)
            or not isinstance(v, str)
            or "\x00" in v
            or len(v) > 32000
        ):
            raise ValueError("Invalid environment")


def prepare_terminal_env(env):
    validate_env(env)
    lines = []
    for k, v in env.items():
        quoted = "'" + v.replace("'", "'\\''") + "'"
        lines.append(f"export {k}={quoted}\n")
    content = "".join(lines).encode("utf8")
    path = os.path.join(tempfile.gettempdir(), f".toolplane-term-env-{uuid.uuid4().hex}.sh")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
    except BaseException:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        raise
    return {"path": path}


def run_process(root, tool, args, env, disconnect_fd=None):
    parts = components(args.get("cwd", "."))
    # Refuse symlink cwd; execution itself is intentionally not root-confined.
    fd = root_fd(root)
    try:
        directory = directory_at(fd, parts)
    finally:
        os.close(fd)
    os.close(directory)
    cwd = os.path.join(root, *parts)
    if tool == "shell_exec":
        command = args.get("command")
        if not isinstance(command, str) or not command or len(command) > 24000 or "\x00" in command:
            raise ValueError("Invalid command")
        argv = ["/bin/sh", "-c", command]
    else:
        runtime = args.get("runtime")
        executable = {"node": "node", "python": "python3", "bash": "bash"}.get(runtime)
        values = args.get("args")
        if not executable or not isinstance(values, list) or len(values) > 128 or any(not isinstance(v, str) or "\x00" in v or len(v) > 8192 for v in values) or sum(len(v) for v in values) > 24000:
            raise ValueError("Invalid structured process arguments")
        argv = [executable] + values
    stdin = args.get("stdin", "")
    if not isinstance(stdin, str) or len(stdin.encode("utf8")) > MAX_WRITE:
        raise ValueError("Invalid stdin")
    timeout = args.get("timeoutMs", 30000)
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not 1 <= timeout <= 120000:
        raise ValueError("timeoutMs must be between 1 and 120000")
    validate_env(env)
    child_env = dict(os.environ)
    child_env.update(env)
    proc = subprocess.Popen(argv, cwd=cwd, env=child_env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    selector = selectors.DefaultSelector()
    output = {"stdout": bytearray(), "stderr": bytearray()}
    truncated = False
    timed_out = False
    disconnected = False
    start = time.monotonic()
    input_bytes = memoryview(stdin.encode("utf8"))
    for channel in ("stdout", "stderr"):
        stream = getattr(proc, channel)
        os.set_blocking(stream.fileno(), False)
        selector.register(stream, selectors.EVENT_READ, channel)
    if input_bytes:
        os.set_blocking(proc.stdin.fileno(), False)
        selector.register(proc.stdin, selectors.EVENT_WRITE, "input")
    else:
        proc.stdin.close()
    if disconnect_fd is not None:
        selector.register(disconnect_fd, selectors.EVENT_READ, "disconnect")
    try:
        while True:
            if time.monotonic() - start >= timeout / 1000:
                timed_out = True
                stop_group(proc)
            if proc.poll() is not None:
                # Synchronous exec does not deliberately leave background jobs.
                stop_group(proc)
                for channel in output:
                    stream = getattr(proc, channel)
                    while True:
                        try:
                            chunk = os.read(stream.fileno(), 65536)
                        except BlockingIOError:
                            break
                        if not chunk:
                            break
                        room = max(0, MAX_READ - len(output[channel]))
                        output[channel].extend(chunk[:room])
                        truncated = truncated or len(chunk) > room
                break
            for key, _ in selector.select(0.05):
                if key.data == "disconnect":
                    if not os.read(key.fd, 1024):
                        disconnected = True
                        stop_group(proc)
                        selector.unregister(key.fileobj)
                elif key.data == "input":
                    try:
                        count = os.write(key.fd, input_bytes[:65536])
                        input_bytes = input_bytes[count:]
                    except BrokenPipeError:
                        input_bytes = memoryview(b"")
                    if not input_bytes:
                        selector.unregister(key.fileobj)
                        proc.stdin.close()
                else:
                    try:
                        chunk = os.read(key.fd, 65536)
                    except BlockingIOError:
                        continue
                    if not chunk:
                        selector.unregister(key.fileobj)
                        continue
                    room = max(0, MAX_READ - len(output[key.data]))
                    output[key.data].extend(chunk[:room])
                    truncated = truncated or len(chunk) > room
        return {"stdout": output["stdout"].decode("utf8", errors="replace"), "stderr": output["stderr"].decode("utf8", errors="replace"), "exitCode": proc.wait(), "timedOut": timed_out, "disconnected": disconnected, "truncated": truncated}
    finally:
        stop_group(proc)
        proc.wait()
        selector.close()
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            stream.close()


class DesktopError(Exception):
    pass


def desktop_exec(argv, env, timeout):
    try:
        done = subprocess.run(argv, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise DesktopError(argv[0] + " timed out")
    except OSError:
        raise DesktopError(argv[0] + " is unavailable")
    if done.returncode != 0:
        detail = done.stderr.decode("utf8", errors="replace").strip()[-300:]
        raise DesktopError(argv[0] + " failed" + (": " + detail if detail else ""))
    return done.stdout


def desktop_ready(env):
    if not (shutil.which("xdotool") and shutil.which("import")):
        # Computers created before these packages joined the desktop setup script.
        try:
            desktop_exec(["sudo", "-n", "--preserve-env=http_proxy,https_proxy,no_proxy", "env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "-o", "DPkg::Lock::Timeout=60", "install", "-y", "--no-install-recommends", "xdotool", "imagemagick"], env, 90)
        except DesktopError:
            raise DesktopError("xdotool and ImageMagick are missing and could not be installed. Run `sudo apt-get update && sudo apt-get install -y xdotool imagemagick` with shell_exec, then retry.")
    try:
        width, height = (int(value) for value in desktop_exec(["xdotool", "getdisplaygeometry"], env, 10).split()[:2])
    except (DesktopError, ValueError):
        raise DesktopError("No graphical desktop is running on display " + DESKTOP_DISPLAY + ". Add the desktop setup script to this computer, or start it with `sudo systemctl start toolplane-desktop`.")
    scale = min(1.0, DESKTOP_MAX_WIDTH / width)
    return scale, round(width * scale), round(height * scale)


def desktop_screenshot(env, width, height):
    for quality in ("70", "55", "40"):
        data = desktop_exec(["import", "-silent", "-window", "root", "-resize", "%dx%d!" % (width, height), "-quality", quality, "jpeg:-"], env, 30)
        encoded = base64.b64encode(data).decode("ascii")
        if len(encoded) <= DESKTOP_MAX_IMAGE:
            return encoded
    raise DesktopError("The screenshot exceeds the size limit.")


def desktop_point(args, x_name, y_name, scale, width, height):
    x, y = args.get(x_name), args.get(y_name)
    for value in (x, y):
        if isinstance(value, bool) or not isinstance(value, int):
            raise DesktopError("%s and %s must be integers." % (x_name, y_name))
    if not (0 <= x < width and 0 <= y < height):
        raise DesktopError("%s, %s must be inside the %dx%d screenshot." % (x_name, y_name, width, height))
    return [str(round(x / scale)), str(round(y / scale))]


def desktop(args):
    env = dict(os.environ)
    env["DISPLAY"] = DESKTOP_DISPLAY
    action = args.get("action")
    try:
        scale, width, height = desktop_ready(env)
        if action == "screenshot":
            return {"action": action, "image": desktop_screenshot(env, width, height)}
        if action == "wait":
            seconds = args.get("seconds", 1)
            if isinstance(seconds, bool) or not isinstance(seconds, (int, float)) or not 0 <= seconds <= 30:
                raise DesktopError("seconds must be between 0 and 30.")
            time.sleep(seconds)
            return {"action": action, "text": "wait done"}
        if action in DESKTOP_BUTTONS or action == "double_click":
            point = desktop_point(args, "x", "y", scale, width, height)
            click = ["click", "--repeat", "2", "1"] if action == "double_click" else ["click", DESKTOP_BUTTONS[action]]
            desktop_exec(["xdotool", "mousemove", "--sync"] + point + click, env, 15)
        elif action == "move":
            desktop_exec(["xdotool", "mousemove", "--sync"] + desktop_point(args, "x", "y", scale, width, height), env, 15)
        elif action == "drag":
            start = desktop_point(args, "x", "y", scale, width, height)
            end = desktop_point(args, "to_x", "to_y", scale, width, height)
            desktop_exec(["xdotool", "mousemove", "--sync"] + start + ["mousedown", "1", "mousemove", "--sync"] + end + ["mouseup", "1"], env, 15)
        elif action == "type":
            text = args.get("text")
            if not isinstance(text, str) or not text or len(text) > 4000:
                raise DesktopError("text is required (at most 4000 characters).")
            for start in range(0, len(text), 50):
                desktop_exec(["xdotool", "type", "--delay", "12", "--", text[start:start + 50]], env, 30)
        elif action == "key":
            keys = args.get("keys")
            parts = keys.split() if isinstance(keys, str) and len(keys) <= 200 else []
            if not parts or not all(DESKTOP_KEY.match(key) for key in parts):
                raise DesktopError("keys must use xdotool key syntax, e.g. \"ctrl+l\" or \"Return\".")
            desktop_exec(["xdotool", "key", "--"] + parts, env, 15)
        elif action == "scroll":
            button = DESKTOP_SCROLL.get(args.get("direction", "down"))
            amount = args.get("amount", 3)
            if not button or isinstance(amount, bool) or not isinstance(amount, int) or not 1 <= amount <= 50:
                raise DesktopError("direction must be up, down, left or right; amount 1-50.")
            desktop_exec(["xdotool", "mousemove", "--sync"] + desktop_point(args, "x", "y", scale, width, height) + ["click", "--repeat", str(amount), button], env, 30)
        else:
            raise DesktopError("Unknown action.")
        if args.get("screenshot") is False:
            return {"action": action, "text": action + " done"}
        time.sleep(0.5)
        return {"action": action, "text": action + " done", "image": desktop_screenshot(env, width, height)}
    except DesktopError as error:
        return {"action": action, "error": str(error)}


def dispatch(request, disconnect_fd=None):
    root = request["root"]
    args = request.get("args", {})
    tool = request["tool"]
    if not isinstance(args, dict):
        raise ValueError("Invalid arguments")
    if tool == "sandbox_info":
        fd = root_fd(root)
        os.close(fd)
        return {"kind": "ssh", "root": root, "workspace": root, "workspacePath": root, "platform": platform.system().lower(), "arch": platform.machine(), "shellFamily": "posix", "shell": "/bin/sh", "capabilities": {"shell": True, "files": True, "process": True, "pty": True, "screen": False}, "securityBoundary": "ssh-account-not-workspace"}
    if tool in ("shell_exec", "process_exec"):
        return run_process(root, tool, args, request.get("env", {}), disconnect_fd)
    if tool == "_prepare_terminal_env":
        return prepare_terminal_env(request.get("env", {}))
    if tool == "computer":
        return desktop(args)
    if tool not in ("read_file", "write_file", "download_file", "delete_file", "list_dir"):
        raise ValueError("Unknown tool")
    return file_operation(root, tool, args)


class RequestInterrupted(Exception):
    pass


def read_exact(stream, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            raise RequestInterrupted("Truncated stream")
        buf.extend(chunk)
    return bytes(buf)


def parse_stream_max_bytes(raw_value):
    if isinstance(raw_value, bool) or not isinstance(raw_value, int) or not 0 <= raw_value <= MAX_STREAM_BYTES:
        raise ValueError("Invalid maxBytes")
    return raw_value


def stream_write(root, args):
    if not isinstance(args, dict):
        raise ValueError("Invalid arguments")
    parts = components(args.get("path", ""))
    if not parts:
        raise ValueError("A file path is required")
    max_bytes = parse_stream_max_bytes(args.get("maxBytes", MAX_STREAM_BYTES))
    allow_empty = args.get("allowEmpty", True)
    if not isinstance(allow_empty, bool):
        raise ValueError("Invalid allowEmpty")
    fd = root_fd(root)
    try:
        parent = directory_at(fd, parts[:-1], create=True)
        try:
            name = parts[-1]
            try:
                info = os.stat(name, dir_fd=parent, follow_symlinks=False)
                if not stat.S_ISREG(info.st_mode):
                    raise ValueError("Target is not a regular file")
            except FileNotFoundError:
                pass
            temp = ".toolplane-write-" + uuid.uuid4().hex
            out = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
            written = 0
            digest = hashlib.sha256()
            try:
                with os.fdopen(out, "wb") as stream:
                    while True:
                        frame_len = struct.unpack(">I", read_exact(sys.stdin.buffer, 4))[0]
                        if frame_len == 0:
                            break
                        if frame_len > MAX_STREAM_FRAME:
                            raise ValueError("Invalid frame size")
                        remaining = frame_len
                        while remaining > 0:
                            piece = read_exact(sys.stdin.buffer, min(STREAM_CHUNK, remaining))
                            written += len(piece)
                            if written > max_bytes:
                                raise FileLimitError("File exceeds write limit")
                            digest.update(piece)
                            stream.write(piece)
                            remaining -= len(piece)
                    if written == 0 and not allow_empty:
                        raise ValueError("A non-empty file is required")
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(temp, name, src_dir_fd=parent, dst_dir_fd=parent)
            finally:
                try:
                    os.unlink(temp, dir_fd=parent)
                except FileNotFoundError:
                    pass
            return {"path": args["path"], "bytes": written, "sha256": digest.hexdigest()}
        finally:
            os.close(parent)
    finally:
        os.close(fd)


def stream_read(root, args, on_header_sent):
    if not isinstance(args, dict):
        raise ValueError("Invalid arguments")
    parts = components(args.get("path", ""))
    if not parts:
        raise ValueError("A file path is required")
    max_bytes = parse_stream_max_bytes(args.get("maxBytes", MAX_STREAM_BYTES))
    fd = root_fd(root)
    try:
        parent = directory_at(fd, parts[:-1], create=False)
        try:
            name = parts[-1]
            inp = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
            with os.fdopen(inp, "rb") as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode):
                    raise ValueError("Target is not a regular file")
                if info.st_size > max_bytes:
                    raise FileLimitError("File exceeds download limit")
                header = json.dumps({"ok": True, "size": info.st_size, "filename": name}, ensure_ascii=True).encode("ascii") + b"\n"
                sys.stdout.buffer.write(header)
                sys.stdout.buffer.flush()
                on_header_sent()
                sent = 0
                while True:
                    chunk = stream.read(STREAM_CHUNK)
                    if not chunk:
                        break
                    sent += len(chunk)
                    if sent > max_bytes:
                        raise FileLimitError("File exceeds download limit")
                    sys.stdout.buffer.write(struct.pack(">I", len(chunk)))
                    sys.stdout.buffer.write(chunk)
                sys.stdout.buffer.write(struct.pack(">I", 0))
                sys.stdout.buffer.flush()
        finally:
            os.close(parent)
    finally:
        os.close(fd)


def main():
    # An SSH transport can send HUP/TERM before EOF is observed. Unwind the
    # process operation so its finally block kills the owned process group.
    def interrupted(_signum, _frame):
        raise RequestInterrupted("SSH transport stopped")
    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, interrupted)
    # Read one JSON line without buffering beyond it: subsequent EOF signals a
    # disconnected SSH client during process execution.
    line = sys.stdin.buffer.readline(MAX_ENVELOPE + 1)
    if len(line) > MAX_ENVELOPE or not line.endswith(b"\n"):
        raise ValueError("Request exceeds limit")
    request = json.loads(line)
    tool = request.get("tool")
    if tool == "_stream_write":
        try:
            result = stream_write(request["root"], request.get("args", {}))
            response = {"ok": True, "result": result}
        except FileLimitError:
            response = {"ok": False, "code": "EFBIG", "error": "File exceeds write limit."}
        except (ValueError, OSError, KeyError, TypeError, RequestInterrupted, struct.error):
            response = {"ok": False, "code": "FAILED", "error": "SSH sandbox file write failed."}
        sys.stdout.write(json.dumps(response, ensure_ascii=True) + "\n")
        sys.stdout.flush()
        return
    if tool == "_stream_read":
        header_sent = False
        def mark_header_sent():
            nonlocal header_sent
            header_sent = True
        try:
            stream_read(request["root"], request.get("args", {}), mark_header_sent)
            return
        except FileLimitError:
            err = {"ok": False, "code": "EFBIG", "error": "File exceeds download limit."}
        except FileNotFoundError:
            err = {"ok": False, "code": "ENOENT", "error": "File not found."}
        except OSError as error:
            code = "ENOENT" if error.errno == errno.ENOENT else "FAILED"
            err = {"ok": False, "code": code, "error": "File not found." if code == "ENOENT" else "SSH sandbox file download failed."}
        except (ValueError, KeyError, TypeError, RequestInterrupted):
            err = {"ok": False, "code": "FAILED", "error": "SSH sandbox file download failed."}
        if not header_sent:
            sys.stdout.write(json.dumps(err, ensure_ascii=True) + "\n")
            sys.stdout.flush()
        else:
            sys.exit(1)
        return
    try:
        result = dispatch(request, sys.stdin.fileno())
        failed = result.get("timedOut", False) or result.get("disconnected", False) or result.get("exitCode", 0) != 0 or "error" in result
        response = {"ok": True, "result": result, "isError": failed}
    except (ValueError, OSError, KeyError, TypeError, RequestInterrupted):
        # No absolute credential paths, exception repr or command content.
        response = {"ok": False, "error": "SSH sandbox operation failed: check the path, arguments and remote account permissions."}
    sys.stdout.write(json.dumps(response, ensure_ascii=True) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
