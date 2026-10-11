# Collabute Meeting Service

NestJS service for meetings, audio, transcription, and calendar sync.

## Code search: Graphify

Every agent (Claude Code, Codex, Cursor, and any subagent they start) uses Graphify before Read, Grep, or Glob.

1. This repo isn't in the Graphify Cloud index yet, so start with the local graph: `graphify query "<question>"`, `graphify path "A" "B"`, `graphify explain "X"`, or `graphify affected "X"` against `graphify-out/graph.json`.
2. For anything that crosses into desktop, gateway, or task, ask the Graphify Cloud MCP server (`graphify`, `https://api.graphify.com/mcp`), which indexes those three.
3. Use the graph for architecture, callers, dependencies, and how far a change reaches. Cite the file and line it returns, then open only the lines you are about to change.
4. Put these rules in the prompt of any subagent that explores code.

Git hooks rebuild `graphify-out/` on every commit and checkout (`graphify hook install`). The folder is git-ignored. Run `graphify update .` only when you're relying on the local graph for uncommitted work.

## Database

Schema copies live in `src/database/schema/`. **Migrations run only from `collabute-gateway`.**

Workflow: edit gateway schema → `pnpm run db:generate` in gateway → copy schema files here → deploy gateway first.

Do not run `drizzle-kit push` or manual SQL migrations from this repo.

Canonical rules: [`../collabute-gateway/AGENTS.md`](../collabute-gateway/AGENTS.md)

## Commands

```bash
pnpm install
pnpm run start:dev
pnpm run build
```
