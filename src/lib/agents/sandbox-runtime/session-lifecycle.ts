import "server-only";

import { sandboxRuntimeStateRoot } from "../sandbox-runtime";
import { agentSessionWorkingDirectory } from "../session-paths";
import { runOfflinePiSession } from "@/lib/sandboxes/runtime";
import type { AgentConversationSandbox } from "../conversation-sandbox";

export async function forkPiSessionInSandbox(
  input: {
    agentId: string;
    sourceConversationId: string;
    targetConversationId: string;
    entryId: string;
    workingDirectory?: string;
    signal?: AbortSignal;
  },
  source: AgentConversationSandbox,
  target: AgentConversationSandbox,
) {
  const root = sandboxRuntimeStateRoot(
    "pi-sdk",
    input.agentId,
    source.workspaceRoot,
  );
  const targetRoot = sandboxRuntimeStateRoot(
    "pi-sdk",
    input.agentId,
    target.workspaceRoot,
  );
  input.signal?.throwIfAborted();
  const sourceId = input.sourceConversationId;
  const targetId = input.targetConversationId;
  const cwd = agentSessionWorkingDirectory(
    { conversationId: targetId },
    input.workingDirectory,
  );
  await runOfflinePiSession({
    source,
    target,
    script: `import fs from 'node:fs';
import path from 'node:path';
import { SessionManager } from '/opt/pi-sdk/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
const { from, to, sourceDir, sourceState, sessions, statePath, entryId, cwd } = ${JSON.stringify(
      {
        from: source.workspaceRoot,
        to: target.workspaceRoot,
        sourceDir: `${root}/sessions/${sourceId}`,
        sourceState: `${root}/sessions/${sourceId}.json`,
        sessions: `${targetRoot}/sessions/${targetId}`,
        statePath: `${targetRoot}/sessions/${targetId}.json`,
        entryId: input.entryId,
        cwd,
      },
    )};
if (fs.realpathSync(sourceState) !== sourceState || fs.realpathSync(sourceDir) !== sourceDir) throw Error('PI_SDK_SESSION_SCOPE');
const state = JSON.parse(fs.readFileSync(sourceState, 'utf8'));
const file = fs.realpathSync(state.sessionFile);
if (!file.startsWith(sourceDir + '/')) throw Error('PI_SDK_SESSION_SCOPE');
for (const name of fs.readdirSync(to)) {
  if (name !== '.toolplane-session-init.json') fs.rmSync(path.join(to, name), {recursive:true, force:true});
}
for (const name of fs.readdirSync(from)) {
  if (!name.startsWith('.toolplane')) fs.cpSync(path.join(from, name), path.join(to, name), { recursive:true, verbatimSymlinks:true });
}
const attachments = path.join(from, '.toolplane/attachments');
if (fs.existsSync(attachments)) {
  if (fs.realpathSync(attachments) !== attachments) throw Error('PI_SDK_SESSION_SCOPE');
  fs.cpSync(attachments, path.join(to, '.toolplane/attachments'), {recursive:true, verbatimSymlinks:true});
}
fs.mkdirSync(sessions, {recursive:true, mode:0o700});
fs.mkdirSync(cwd, {recursive:true});
if (fs.realpathSync(cwd) !== cwd) throw Error('PI_SDK_SESSION_SCOPE');
const manager = SessionManager.open(file, sessions, cwd);
if (!manager.getEntry(entryId)) throw Error('PI_SDK_ENTRY_NOT_FOUND');
const sessionFile = manager.createBranchedSession(entryId);
if (!sessionFile || !fs.realpathSync(sessionFile).startsWith(sessions + '/')) throw Error('PI_SDK_SESSION_MISSING');
fs.writeFileSync(statePath, JSON.stringify({...state, sessionId:manager.getSessionId(), sessionFile, sessionPersisted:true}), {flag:'wx', mode:0o600});`,
  });
  input.signal?.throwIfAborted();
}
