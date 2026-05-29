# Collabute Meeting Service

NestJS service for meetings, audio, transcription, and calendar sync.

## Database

Schema copies live in `src/database/schema/`. **Migrations run only from `collabute-gateway`.**

Workflow: edit gateway schema → `bun run db:generate` in gateway → copy schema files here → deploy gateway first.

Do not run `drizzle-kit push` or manual SQL migrations from this repo.

Canonical rules: [`../collabute-gateway/AGENTS.md`](../collabute-gateway/AGENTS.md)

## Commands

```bash
bun install
bun run dev
bun run build
```
