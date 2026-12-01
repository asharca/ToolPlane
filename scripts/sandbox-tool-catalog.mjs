export const TOOLS = [
  {
    name: "sandbox_info",
    description:
      "Return sandbox identity, mode, image/root, and workspace path.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "shell_exec",
    description:
      "Run a command using the sandbox native shell. Connector sandboxes use PowerShell on Windows and a POSIX shell on macOS/Linux. Call sandbox_info first and match its shellFamily.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute." },
        cwd: {
          type: "string",
          description:
            "Relative working directory under the sandbox workspace root.",
        },
        stdin: { type: "string", description: "Optional standard input." },
        timeoutMs: {
          type: "number",
          description: "Timeout in milliseconds, max 120000.",
        },
      },
      required: ["command"],
    },
  },
  {
    name: "process_exec",
    description:
      "Run a Node.js, Python, or Bash script with a structured argument array. This avoids shell quoting differences across Windows, macOS, and Linux.",
    inputSchema: {
      type: "object",
      properties: {
        runtime: {
          type: "string",
          enum: ["node", "python", "bash"],
          description: "Script runtime.",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Arguments passed directly to the runtime.",
        },
        cwd: {
          type: "string",
          description:
            "Relative working directory under the sandbox workspace root.",
        },
        stdin: { type: "string", description: "Optional standard input." },
        timeoutMs: {
          type: "number",
          description: "Timeout in milliseconds, max 120000.",
        },
      },
      required: ["runtime", "args"],
    },
  },
  {
    name: "list_dir",
    description: "List files under a relative sandbox workspace path.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative directory path." },
      },
    },
  },
  {
    name: "read_file",
    description: "Read a UTF-8 text file from the sandbox workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description:
      "Write a UTF-8 text file inside the sandbox workspace, creating parent directories.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
        content: {
          type: "string",
          description: "Text or base64-encoded file content.",
        },
        encoding: {
          type: "string",
          enum: ["utf8", "base64"],
          description: "Content encoding. Defaults to utf8.",
        },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "download_file",
    description:
      "Return a file from the sandbox workspace as base64 content for download.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
      },
      required: ["path"],
    },
  },
  {
    name: "delete_file",
    description: "Delete one file from the sandbox workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
        missingOk: {
          type: "boolean",
          description: "Docker only: missing files count as already deleted.",
        },
      },
      required: ["path"],
    },
  },
];

/** Computer use on a KVM computer's own X display (`:1`), not any other desktop. */
export const COMPUTER_TOOL = {
  name: "computer",
  description:
    'See and operate this dedicated computer\'s graphical desktop (X display :1), the screen the user watches in the dedicated computer panel and can take over. Screenshots are scaled to at most 1280 px wide; coordinates are pixels in the latest screenshot, from the top-left. Actions: screenshot; click, double_click, right_click, middle_click, move (x, y); drag (x, y → to_x, to_y); type (text); key (keys in xdotool syntax, e.g. "ctrl+l", "Return", "super"); scroll (x, y, direction, amount); wait (seconds). Mutating actions return a fresh screenshot unless screenshot is false. While the user controls the screen, input actions wait until they hand it back; take a fresh screenshot afterwards. Start GUI programs from shell_exec with DISPLAY=:1.',
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [
          "screenshot",
          "click",
          "double_click",
          "right_click",
          "middle_click",
          "move",
          "drag",
          "type",
          "key",
          "scroll",
          "wait",
        ],
      },
      x: { type: "integer", minimum: 0 },
      y: { type: "integer", minimum: 0 },
      to_x: { type: "integer", minimum: 0 },
      to_y: { type: "integer", minimum: 0 },
      text: { type: "string", maxLength: 4000 },
      keys: { type: "string", maxLength: 200 },
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
      amount: { type: "integer", minimum: 1, maximum: 50 },
      seconds: { type: "number", minimum: 0, maximum: 30 },
      screenshot: { type: "boolean" },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

/** The live catalog of one sandbox kind; only KVM computers have a computer tool. */
export function sandboxToolCatalog(kind) {
  return kind === "vm" ? [...TOOLS, COMPUTER_TOOL] : TOOLS;
}
