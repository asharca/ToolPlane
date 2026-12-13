# ToolPlane Control (`tp`) Skill

Use `tp` to inspect, create, configure, publish, and operate resources in a ToolPlane workspace.

## Setup

Set environment variables or save credentials once with `tp login`:

```bash
export TOOLPLANE_URL="https://your-toolplane.example.com"
export TOOLPLANE_TOKEN="<personal-api-token>"
export TOOLPLANE_WORKSPACE="<workspace-slug>"
```

## Standard AI Workflow

1. Discover available actions and schemas:
   ```bash
   tp catalog            # all domains
   tp catalog agents     # one domain
   ```
2. Discover valid IDs in the workspace before creating or editing an agent:
   ```bash
   tp workspace resources
   ```
3. Create or update an Agent and immediately publish a revision so it can execute:
   ```bash
   tp agents create \
     --name "Research Assistant" \
     --provider "<providerId>" \
     --model "<modelId>" \
     --prompt "You are a helpful researcher." \
     --optional-tools web_search,web_fetch,memory_retain,memory_recall \
     --publish
   ```
4. Invoke any action directly with JSON:
   ```bash
   tp call agents.update --input '{"agentId":"...","maxSteps":25,"publish":true}'
   tp call agents.revisions.preview --input '{"agentId":"..."}'
   tp call agents.revisions.publish --input '{"agentId":"..."}'
   ```
5. Mount as an MCP server in any MCP client (Claude Code, Cursor, OMP, etc.):
   ```json
   {
     "mcpServers": {
       "toolplane": {
         "command": "node",
         "args": ["packages/cli/bin/tp.mjs", "mcp-server"],
         "env": {
           "TOOLPLANE_URL": "https://your-toolplane.example.com",
           "TOOLPLANE_TOKEN": "<personal-api-token>",
           "TOOLPLANE_WORKSPACE": "<workspace-slug>"
         }
       }
     }
   }
   ```
