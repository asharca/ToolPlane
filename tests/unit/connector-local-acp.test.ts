// @vitest-environment node
import type { ChildProcess } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authorizeLocalAcp } from "../../packages/connector/bin/acp.mjs";
import { parseArgs } from "../../packages/connector/bin/runtime.mjs";

const agent = `#!/usr/bin/env node
const lines = require('node:readline').createInterface({ input: process.stdin });
function send(body) { console.log(JSON.stringify({jsonrpc:'2.0',...body})); }
lines.on('line', line => {
  const {id,method,params,error,result} = JSON.parse(line);
  if (method === 'initialize') {
    if (process.argv.slice(2).join(' ') !== 'acp' || process.env.LOCAL_PRIVATE_KEY || params.clientCapabilities.terminal) process.exit(1);
    send({id,result:{protocolVersion:1,authMethods:[{id:'private'}]}});
  } else if (method === 'session/new') {
    if (params.cwd !== process.cwd() || params.mcpServers.length) process.exit(1);
    send({id,result:{sessionId:'local'}});
  } else if (method === 'session/prompt') {
    if (params.prompt[0].text === 'secret') {
      send({method:'session/update',params:{sessionId:'local',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Bearer example-in-reply'}}}});
      send({id,result:{stopReason:'end_turn'}});
      return;
    }
    send({id:10,method:'fs/read_text_file',params:{sessionId:'local',path:'/outside'}});
  } else if (id === 10 && error?.code === -32601) {
    send({id:11,method:'session/request_permission',params:{sessionId:'local',options:[{kind:'allow_once',optionId:'once'}],toolCall:{title:'test'}}});
  } else if (id === 11 && result?.outcome?.outcome === 'cancelled') {
    for (const [sessionId,text] of [['other','private'],['local','reviewed']]) {
      send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
    }
    send({id:3,result:{stopReason:'end_turn'}});
  } else process.exit(1);
});`;

describe.skipIf(process.platform === "win32")(
  "local ACP device boundary",
  () => {
    let root: string;
    let program: string;
    let cwd: string;
    const terminate = (child: ChildProcess) => child.kill("SIGKILL");
    const signal = new AbortController().signal;
    const confirm = (question: string) => !question.includes("Allow this tool");
    beforeEach(() => {
      root = mkdtempSync(path.join(tmpdir(), "local-acp-"));
      program = path.join(root, "omp");
      cwd = path.join(root, "project");
      mkdirSync(cwd);
      writeFileSync(program, agent, { mode: 0o700 });
      vi.stubEnv("LOCAL_PRIVATE_KEY", "must-stay-on-device");
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    });

    it("rejects CLI path overrides, non-ACP launchers and replaced grants", async () => {
      expect(() =>
        parseArgs([
          "acp",
          "--server",
          "https://example.test",
          "--token",
          "token",
          "--root",
          cwd,
        ]),
      ).toThrow(/only/);
      expect(() =>
        authorizeLocalAcp("/bin/sh", cwd, confirm, terminate),
      ).toThrow(/Unsupported/);
      const profile = authorizeLocalAcp(program, cwd, confirm, terminate);
      renameSync(cwd, `${cwd}-old`);
      symlinkSync(root, cwd);
      await expect(profile.run("run", signal, vi.fn())).resolves.toEqual({
        status: "revoked",
      });
      const replacement = authorizeLocalAcp(program, root, confirm, terminate);
      renameSync(program, `${program}-old`);
      symlinkSync("/bin/sh", program);
      await expect(replacement.run("run", signal, vi.fn())).resolves.toEqual({
        status: "revoked",
      });
    });

    it("negotiates stdio, rejects file and permission requests, shares only reviewed session text", async () => {
      const profile = authorizeLocalAcp(program, cwd, confirm, terminate);
      await expect(
        profile.run("ordinary task", signal, vi.fn()),
      ).resolves.toEqual({ status: "completed", text: "reviewed" });
      await expect(profile.run("secret", signal, vi.fn())).resolves.toEqual({
        status: "blocked",
      });
      const deny = authorizeLocalAcp(
        program,
        cwd,
        (question: string) => question.startsWith("Run "),
        terminate,
      );
      await expect(deny.run("ordinary task", signal, vi.fn())).resolves.toEqual(
        { status: "denied" },
      );
    });
  },
);
