import type { JsonValue } from '../../ai/vercel-ai.service';
import {
  CHAT_ARTIFACT_KINDS,
  type ChatArtifact,
  type ChatArtifactKind,
} from '../../database/schema/chat-artifacts';

export { CHAT_ARTIFACT_KINDS, type ChatArtifactKind };

/** Same model the gateway uses for schedule icons (SCHEDULE_ICON_MODEL). */
export const ARTIFACT_IMAGE_MODEL = 'xai/grok-imagine-image-2.0';

export const ARTIFACT_MAX_SOURCE_BYTES = 2 * 1024 * 1024;
export const ARTIFACT_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const ARTIFACT_GENERATION_TIMEOUT_MS = 3 * 60 * 1000;
export const ARTIFACT_PDF_RENDER_TIMEOUT_MS = 60 * 1000;
/** At most ~10 delta events per second. */
export const ARTIFACT_DELTA_INTERVAL_MS = 100;
/** Image generation and PDF rendering send no deltas; keep the stream visibly alive. */
export const ARTIFACT_KEEPALIVE_INTERVAL_MS = 15_000;
export const ARTIFACT_TITLE_MAX_LENGTH = 120;
export const ARTIFACT_ID_PATTERN = /^art_[a-z0-9]{1,64}$/;

export const ARTIFACT_MIME_TYPES: Record<ChatArtifactKind, string> = {
  html: 'text/html',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  image: 'image/png',
};

export interface ChatArtifactSummary {
  artifactId: string;
  kind: ChatArtifactKind;
  title: string;
  version: number;
  mimeType: string;
  sizeBytes: number | null;
  status: 'ready' | 'error';
  error?: string;
  /** False when a PDF was stored without a rendered file: the client prints it. */
  hasFile: boolean;
}

/** What the chat model sees after createArtifact; the source never enters its context. */
export interface ChatArtifactModelOutput {
  artifactId: string;
  kind: ChatArtifactKind;
  title: string;
  version: number;
  status: 'ready' | 'error';
  error?: string;
}

export interface ArtifactProgress {
  toolCallId: string;
  /** Set once the row exists. */
  artifactId?: string;
  kind: ChatArtifactKind;
  title: string;
  version: number;
  status: 'generating' | 'ready' | 'error';
  /** Appended source text (html/pdf: HTML; docx: Markdown). */
  delta?: string;
  error?: string;
}

export interface ArtifactStreamEvent {
  type: 'artifact';
  artifact: ArtifactProgress;
}

export interface ChatArtifactContent {
  artifact: ChatArtifactSummary;
  source: string | null;
  fileUrl: string | null;
}

export function toChatArtifactSummary(row: ChatArtifact): ChatArtifactSummary {
  return {
    artifactId: row.id,
    kind: row.kind,
    title: row.title,
    version: row.version,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes ?? null,
    status: row.status,
    ...(row.error ? { error: row.error } : {}),
    hasFile: Boolean(row.fileKey),
  };
}

export function toArtifactModelOutput(summary: ChatArtifactSummary): ChatArtifactModelOutput {
  return {
    artifactId: summary.artifactId,
    kind: summary.kind,
    title: summary.title,
    version: summary.version,
    status: summary.status,
    ...(summary.error ? { error: summary.error } : {}),
  };
}

function isChatArtifactSummary(value: unknown): value is ChatArtifactSummary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.artifactId === 'string' && typeof record.status === 'string';
}

/**
 * createArtifact's model output. Other results (authorization or rate-limit
 * errors from the tool wrapper) pass through unchanged.
 */
export function toArtifactToolModelOutput(result: unknown): JsonValue {
  if (isChatArtifactSummary(result)) {
    return { ...toArtifactModelOutput(result) };
  }
  return (result ?? null) as JsonValue;
}
