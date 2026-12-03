import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import {
  validateSshTarget,
  sshArguments,
  sshTerminalSpec,
} from "../../scripts/ssh-sandbox-adapter.mjs";
const target = {
  host: "192.0.2.10",
  port: 2222,
  username: "sandbox",
  root: "/srv/agent workspace",
  identityFile: "/run/keys/id_ed25519",
  knownHostsFile: "/run/keys/known_hosts",
};
test("SSH target only returns permitted configuration fields", () => {
  assert.equal(
    validateSshTarget({ ...target, password: "never-used" }).password,
    undefined,
  );
});
test("rejects host or username option injection", () => {
  for (const host of [
    "-oProxyCommand=evil",
    "host;echo",
    "host name",
    "host\nline",
  ])
    assert.throws(() => validateSshTarget({ ...target, host }));
  assert.throws(() => validateSshTarget({ ...target, username: "-root" }));
});
test("rejects invalid ports", () => {
  for (const port of [0, 65536, "22", 2.5])
    assert.throws(() => validateSshTarget({ ...target, port }));
});
test("rejects credential path traversal and whitespace", () => {
  for (const identityFile of [
    "relative",
    "/run/../keys/id",
    "/run/key file",
    "/run/key\0",
  ])
    assert.throws(() => validateSshTarget({ ...target, identityFile }));
});
test("uses pinned keys, isolated config, no forwarding or agent", () => {
  const args = sshArguments(target, "remote-command");
  for (const value of [
    "StrictHostKeyChecking=yes",
    "IdentitiesOnly=yes",
    "IdentityAgent=none",
    "ForwardAgent=no",
    "ClearAllForwardings=yes",
    "ProxyCommand=none",
    "PasswordAuthentication=no",
  ])
    assert.ok(args.includes(value));
  assert.deepEqual(args.slice(0, 2), ["-F", "/dev/null"]);
  assert.deepEqual(args.slice(-3), ["--", target.host, "remote-command"]);
  assert.ok(args.includes("-T"));
  assert.ok(args.includes("UserKnownHostsFile=/run/keys/known_hosts"));
});
test("PTY uses fixed binary, no shell option concatenation", () => {
  const result = sshTerminalSpec(target, "sub");
  assert.equal(result.command, "/usr/bin/ssh");
  assert.ok(result.args.includes("-tt"));
  assert.equal(
    result.args.at(-1),
    "cd '/srv/agent workspace/sub' && exec /bin/sh -l",
  );
});
test("PTY rejects escaping cwd", () => {
  for (const cwd of ["../", "/etc", "a/../b", "a\\b"])
    assert.throws(() => sshTerminalSpec(target, cwd));
});
test("PTY safely quotes apostrophes and metacharacters", () => {
  const result = sshTerminalSpec(target, "quote'; echo not-executed; '");
  assert.equal(
    result.args.at(-1),
    "cd '/srv/agent workspace/quote'\\''; echo not-executed; '\\''' && exec /bin/sh -l",
  );
});
test("PTY sources and deletes a validated env file before exec", () => {
  const result = sshTerminalSpec(
    target,
    "sub",
    "/tmp/.toolplane-term-env-abc123.sh",
  );
  assert.equal(
    result.args.at(-1),
    `_tp_env='/tmp/.toolplane-term-env-abc123.sh'; if [ -f "$_tp_env" ]; then . "$_tp_env"; rm -f -- "$_tp_env"; fi; unset _tp_env; cd '/srv/agent workspace/sub' && exec /bin/sh -l`,
  );
  for (const bad of [
    "relative.sh",
    "/tmp/../etc/passwd",
    "/tmp/bad path.sh",
    "/tmp/bad;sh",
  ]) {
    assert.throws(() => sshTerminalSpec(target, "sub", bad));
  }
});
test("SSH worker _prepare_terminal_env writes 0600 script with single-quote escaping", () => {
  const workerPath = path.join(
    process.cwd(),
    "scripts",
    "ssh-sandbox-worker.py",
  );
  const secretVal = "ghp_abc'123$HOME`id`\nnext";
  const payload = JSON.stringify({
    root: "/tmp",
    tool: "_prepare_terminal_env",
    args: {},
    env: { GH_TOKEN: secretVal },
  });
  const res = spawnSync("/usr/bin/python3", ["-u", workerPath], {
    input: `${payload}\n`,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.isError, false);
  const envFile = parsed.result.path;
  try {
    assert.equal(statSync(envFile).mode & 0o777, 0o600);
    const content = readFileSync(envFile, "utf8");
    assert.equal(content, "export GH_TOKEN='ghp_abc'\\''123$HOME`id`\nnext'\n");
  } finally {
    unlinkSync(envFile);
  }

  const badPayload = JSON.stringify({
    root: "/tmp",
    tool: "_prepare_terminal_env",
    args: {},
    env: { "BAD-NAME": "x" },
  });
  const badRes = spawnSync("/usr/bin/python3", ["-u", workerPath], {
    input: `${badPayload}\n`,
    encoding: "utf8",
  });
  assert.equal(badRes.status, 0);
  const badParsed = JSON.parse(badRes.stdout);
  assert.equal(badParsed.ok, false);
});
