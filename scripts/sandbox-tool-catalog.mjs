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
