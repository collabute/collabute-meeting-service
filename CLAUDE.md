# Collabute Meeting Service

## Project Overview

This service handles meetings, audio processing, transcription, and calendar sync for the Collabute platform.

## Microservice Architecture

All services are located in `/Users/behroozshahabedin/Documents/builds/`:

| Service                   | Directory                           | Description                                             |
| ------------------------- | ----------------------------------- | ------------------------------------------------------- |
| **API Gateway**           | `collabute-gateway`                 | Auth, session management, request routing               |
| **Meeting Service**       | `collabute-meeting-service`         | Meetings, audio, transcription, calendar (THIS SERVICE) |
| **Task Service**          | `collabute-task-management-service` | Task management, Linear integration                     |
| **Communication Service** | `collabute-communication-service`   | Notifications, Slack integration                        |
| **Desktop App**           | `collabute-desktop`                 | macOS Electron app for recording                        |

## Database Schema Management

**IMPORTANT: This service does NOT manage database migrations.**

### Rules

1. **Schema source of truth is `collabute-gateway`** - All migrations run from gateway
2. **This service has schema copies** - For type safety and ORM usage only
3. **Never run `drizzle-kit push` from this service**
4. **Shared database** - Connects to the same PostgreSQL database (`collabute`)

### Adding New Tables

1. **Go to `collabute-gateway`** and add/edit schema there
2. Run `bun drizzle-kit push` from gateway
3. Copy the schema file to this service's `src/database/schema/`
4. Update `src/database/schema/index.ts` to export new schema

### Schema Files (copies from gateway)

```
src/database/schema/
├── index.ts          # Re-exports all schemas
├── enums.ts          # PostgreSQL enums
├── utils.ts          # createId helper
├── auth.ts           # user, organization, member (read reference)
├── audio.ts          # audioChunks
├── calendar.ts       # calendarEvents, calendarSyncState
├── meetings.ts       # meetings, meetingParticipants
├── tasks.ts          # tasks
└── transcriptions.ts # transcriptions
```

## Tech Stack

- **Framework**: NestJS
- **Database**: PostgreSQL with Drizzle ORM
- **AI**: Vercel AI SDK, OpenAI
- **Transcription**: Deepgram, Whisper
- **Background Jobs**: Inngest
- **WebSocket**: Socket.io
- **Package Manager**: bun

## Common Commands

```bash
bun install          # Install dependencies
bun run dev          # Start development server
bun run build        # Build for production
bun drizzle-kit studio # Open Drizzle Studio (read-only)
```

## Key Modules

- `meetings/` - Meeting CRUD, participants
- `audio/` - Audio chunk storage and processing
- `transcription/` - Real-time and batch transcription
- `calendar/` - Google Calendar sync and reminders
- `websocket/` - Real-time events to clients
- `inngest/` - Background job workflows
- `qa/` - Meeting Q&A with AI
