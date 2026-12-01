import "server-only";
import { setTimeout as sleep } from "node:timers/promises";
import { SETUP_LIMITS } from "./computer-contract";
import { execInGuest, type GuestTarget } from "./guest-exec";

// The SSH worker terminates its own process group on return. Fork, detach and
// acknowledge setsid before returning from the launcher. Only the workload
// receives user-named variables (including names such as PATH or LD_PRELOAD).
const launcher = `
import os, pathlib, re, select, shutil, signal, subprocess, sys, time

os.umask(0o077)
folder = pathlib.Path(sys.argv[1])
folder.parent.mkdir(mode=0o700, exist_ok=True)
folder.mkdir(mode=0o700)
script = folder / 'script'
script.write_bytes(b''.join(os.environ.pop('TP_BODY_' + str(i)).encode() for i in range(int(sys.argv[3]))))
secrets = {k[10:]: os.environ.pop(k) for k in list(os.environ) if k.startswith('TP_SECRET_')}
child_env = {**os.environ, **secrets}
values = sorted({v.encode() for v in secrets.values() if len(v.encode('utf-16-le')) >= 8}, key=len, reverse=True)
pattern = re.compile(b'|'.join(re.escape(v) for v in values)) if values else None
overlap = max(map(len, values), default=1) - 1
limit = int(sys.argv[4])
marker = chr(int(sys.argv[5])).encode()
log = bytearray()
pending = b''

def append(data, final=False):
    global pending
    data = pending + data
    end = len(data) if final else max(0, len(data) - overlap)
    pos = 0
    if pattern:
        for match in pattern.finditer(data):
            if match.start() >= end:
                break
            log.extend(data[pos:match.start()])
            log.extend(marker)
            pos = match.end()
    log.extend(data[pos:end])
    pending = data[max(pos, end):]
    del log[:-limit]

def publish(name, data):
    tmp = folder / (name + '.tmp')
    tmp.write_bytes(data)
    tmp.replace(folder / name)

read_fd, write_fd = os.pipe()
if os.fork():
    os.close(write_fd)
    sys.exit(0 if os.read(read_fd, 1) == b'1' else 1)
os.close(read_fd)
os.setsid()
with open('/dev/null', 'rb+') as null:
    for fd in (0, 1, 2):
        os.dup2(null.fileno(), fd)
proc = None

def exited():
    # Keep the leader waitable until group cleanup, pinning its PID against reuse.
    info = os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
    if info is None:
        return None
    return str(info.si_status if info.si_code == os.CLD_EXITED else -info.si_status)

status = 'failed'
try:
    proc = subprocess.Popen(['/bin/bash', str(script)], env=child_env, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, start_new_session=True)
    publish('pid', str(proc.pid).encode())
    lease = folder / 'lease'
    lease.touch()
    os.write(write_fd, b'1')
    os.close(write_fd)
    deadline = time.monotonic() + int(sys.argv[2]) / 1000
    next_flush = 0
    eof = False
    while True:
        now = time.monotonic()
        if (folder / 'cancel').exists() or time.time() - lease.stat().st_mtime > 90:
            status = 'cancelled'
            break
        if now >= deadline:
            status = 'timed_out'
            break
        if eof:
            code = exited()
            if code is not None:
                status = code
                break
            time.sleep(0.1)
        elif select.select([proc.stdout], [], [], 0.25)[0]:
            data = os.read(proc.stdout.fileno(), 65536)
            if data:
                append(data)
            else:
                eof = True
        else:
            code = exited()
            if code is not None:
                status = code
                break
        if now >= next_flush:
            publish('log', log)
            next_flush = now + 2
finally:
    if proc is not None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        # sudo children can keep their elevated credentials in this group.
        subprocess.run(['/usr/bin/sudo', '-n', '/bin/kill', '-KILL', '--', '-' + str(proc.pid)], timeout=5)
        proc.wait(timeout=5)
    append(b'', final=True)
    publish('log', log)
    script.unlink(missing_ok=True)
    publish('status', status.encode())
    # A lost host/SSH connection must not leave captured output in /home.
    for _ in range(90):
        if not folder.exists():
            break
        time.sleep(1)
    else:
        shutil.rmtree(folder, ignore_errors=True)
`;

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

export async function executeSetupPhase(
  target: GuestTarget,
  phaseId: string,
  script: string,
  secrets: Record<string, string>,
  marker: string,
  timeoutMs: number,
  signal: AbortSignal,
  progress: (output: string) => Promise<void>,
) {
  // Only server-generated UUIDs and phase numbers may reach a shell path.
  if (!/^[0-9a-f-]{36}-\d+-(check|setup)$/.test(phaseId))
    throw new Error("Invalid setup phase");
  const dir = `/home/toolplane/.toolplane-setup/${phaseId}`;
  const env = Object.fromEntries(
    Object.entries(secrets).map(([name, value]) => [
      `TP_SECRET_${name}`,
      value,
    ]),
  );
  // shell_exec bounds each env value to 32k characters. Split on Unicode
  // scalar boundaries so a surrogate pair cannot be corrupted in transport.
  const chunks = script.match(/[\s\S]{1,16000}/gu) ?? [];
  chunks.forEach((chunk, i) => {
    env[`TP_BODY_${i}`] = chunk;
  });
  const timeout = Math.max(1, Math.floor(timeoutMs));
  const deadline = performance.now() + timeout;
  let complete = false;
  try {
    signal.throwIfAborted();
    const start = await execInGuest(target, {
      command: `/usr/bin/python3 -I -c ${quote(launcher)} ${dir} ${timeout} ${chunks.length} ${SETUP_LIMITS.outputBytes} ${marker.codePointAt(0)}`,
      env,
      timeoutMs: 15_000,
    });
    if (start.exitCode !== 0) throw new Error("Setup launcher unavailable");
    for (;;) {
      signal.throwIfAborted();
      const reply = await execInGuest(target, {
        command: `cd ${dir} && touch lease && { if test -f status; then cat status; else printf running; fi; printf '\\n'; if test -f log; then base64 -w0 log; fi; }`,
        signal,
        timeoutMs: 12_000,
      });
      if (reply.exitCode !== 0 || reply.truncated)
        throw new Error("Setup poll unavailable");
      const [state, encoded] = reply.stdout.split("\n");
      await progress(
        Buffer.from(encoded ?? "", "base64")
          .toString("utf8")
          .replaceAll("\0", "\ufffd"),
      );
      if (state !== "running") {
        complete = true;
        if (state === "timed_out" || state === "cancelled")
          return { status: state, exitCode: null } as const;
        const exitCode = /^-?\d+$/.test(state) ? Number(state) : null;
        return {
          status: exitCode === 0 ? "succeeded" : "failed",
          exitCode,
        } as const;
      }
      if (performance.now() >= deadline)
        return { status: "timed_out", exitCode: null } as const;
      await sleep(
        Math.min(3000, Math.max(1, deadline - performance.now())),
        undefined,
        { signal },
      );
    }
  } finally {
    // Leave the cancellation marker for the guest watchdog if SSH is lost.
    const cleanup = await execInGuest(target, {
      command: complete
        ? `rm -rf -- ${dir}`
        : `if test -d ${dir}; then touch ${dir}/cancel; for i in $(seq 1 40); do if test -f ${dir}/status; then base64 -w0 ${dir}/log && rm -rf -- ${dir}; break; fi; sleep 0.25; done; fi`,
      timeoutMs: 15_000,
    }).catch(() => null);
    if (
      !complete &&
      cleanup?.exitCode === 0 &&
      !cleanup.truncated &&
      cleanup.stdout
    ) {
      await progress(
        Buffer.from(cleanup.stdout, "base64")
          .toString("utf8")
          .replaceAll("\0", "\ufffd"),
      );
    }
  }
}
