# Collabute Meeting Service

Meeting service for Collabute AI - handles meetings, transcription, audio processing, and real-time features.

## Overview

This is a microservice extracted from the Collabute monolith. It handles:

- Meeting CRUD operations and lifecycle management
- Audio chunk upload and storage (S3)
- Batch transcription (OpenAI Whisper)
- Real-time transcription (Deepgram)
- Meeting processing workflow (Inngest)

## Architecture

```
┌─────────────────────────────────────────┐
│            API Gateway                   │
│   (handles auth, routes requests)       │
└─────────────────┬───────────────────────┘
                  │
                  ▼
┌─────────────────────────────────────────┐
│         Meeting Service                  │
│  ┌─────────┐ ┌─────────┐ ┌──────────┐  │
│  │Meetings │ │ Audio   │ │Transcrip.│  │
│  │ Module  │ │ Module  │ │  Module  │  │
│  └────┬────┘ └────┬────┘ └────┬─────┘  │
│       └───────────┼───────────┘        │
│                   │                     │
│           ┌───────▼───────┐            │
│           │   Inngest     │            │
│           │  (Workflows)  │            │
│           └───────────────┘            │
└─────────────────┬───────────────────────┘
                  │
    ┌─────────────┼─────────────┐
    ▼             ▼             ▼
┌────────┐  ┌──────────┐  ┌──────────┐
│  S3    │  │PostgreSQL│  │  Redis   │
│(audio) │  │ (shared) │  │ (shared) │
└────────┘  └──────────┘  └──────────┘
```

## API Endpoints

### Meetings

- `POST /meetings` - Create meeting
- `GET /meetings` - List meetings
- `GET /meetings/:id` - Get meeting details
- `PATCH /meetings/:id` - Update meeting
- `DELETE /meetings/:id` - Delete meeting
- `POST /meetings/:id/start` - Start meeting
- `POST /meetings/:id/end` - End meeting (triggers processing)
- `POST /meetings/:id/participants` - Add participant

### Audio

- `POST /meetings/:id/audio/chunks` - Upload audio chunk
- `GET /meetings/:id/audio/chunks` - List audio chunks

### Health

- `GET /health` - Health check
- `GET /healthz` - Health check (Kubernetes style)

## Setup

```bash
# Install dependencies
pnpm install

# Copy environment variables
cp .env.example .env

# Start development
pnpm run start:dev

# Build for production
pnpm run build
pnpm run start:prod
```

## Environment Variables

| Variable               | Required | Description                                  |
| ---------------------- | -------- | -------------------------------------------- |
| `DATABASE_URL`         | Yes      | PostgreSQL connection string                 |
| `OPENAI_API_KEY`       | Yes      | OpenAI API key for Whisper                   |
| `OPENROUTER_API_KEY`   | No       | OpenRouter key for text generation and embeddings |
| `POSTHOG_PROJECT_API_KEY` | No    | PostHog project API key for LLM analytics    |
| `POSTHOG_HOST`         | No       | PostHog host (defaults to `https://us.i.posthog.com`) |
| `REDIS_URL`            | No       | Redis URL for real-time features             |
| `DEEPGRAM_API_KEY`     | No       | Deepgram API key for real-time transcription |
| `S3_*`                 | No       | S3 configuration for audio storage           |
| `TASK_SERVICE_URL`     | No       | Task lookup/creation for Flow's implement strip only |
| `COMMUNICATION_SERVICE_URL` | No   | iMessage and Slack sends; unset turns them off |
| `INTERNAL_SERVICE_KEY` | No       | Shared secret for service-to-service auth    |

## Service Communication

### Incoming (from API Gateway)

All requests come through the API Gateway with user context in headers:

- `x-user-id`: Authenticated user ID
- `x-organization-id`: User's active organization

### Outgoing (to other services)

Action items stay suggestions on the meeting; Flow files them in Linear through
the user's Linear connector on the gateway. iMessage and Slack sends go through
`COMMUNICATION_SERVICE_URL` until they move.

## Database Schema

This service owns:

- `meetings` - Meeting records
- `meeting_participants` - Meeting attendees
- `audio_chunks` - Audio segment metadata
- `transcriptions` - Transcription results
- `transcription_segments` - Speaker-diarized segments

Reads from (owned by API Gateway):

- `user` - User info
- `organization` - Organization info
- `member` - Membership info

## Deployment (AWS)

Infrastructure lives in `collabute-infra` (CDK). Pushing to `develop` or
`master` runs `.github/workflows/deploy-aws.yml`, which builds the image,
pushes it to ECR, and rolls it out:

- **PROD** (`master`): ECS Fargate service `meeting-service`, public at
  `https://meeting-api.collabute.ai`. The pre-meeting briefing cron
  (`node dist/src/jobs/cron-runner.job.js`) runs every 5 minutes via
  EventBridge Scheduler.
- **DEV** (`develop`): docker compose on the DEV EC2 host behind Caddy, public
  at `https://meeting-api-dev.collabute.ai`; the cron runs from a systemd timer.

Environment variables come from SSM Parameter Store (managed in
`collabute-infra`); service URLs, `REDIS_URL`, and Inngest settings are
injected by the infrastructure.

The service runs on port 3001 by default.
