import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, or } from 'drizzle-orm';
import { DrizzleService } from '../../database';
import { chatArtifacts, type ChatArtifact } from '../../database/schema/chat-artifacts';
import { ArtifactStorageService } from './artifact-storage.service';
import {
  ARTIFACT_ID_PATTERN,
  toChatArtifactSummary,
  type ChatArtifactContent,
  type ChatArtifactSummary,
} from './artifact.types';

export interface ArtifactOwner {
  userId: string;
  organizationId: string;
}

/** Reads of chat artifacts. Phase 1: only the owner, in the same organization. */
@Injectable()
export class ChatArtifactsService {
  private readonly logger = new Logger(ChatArtifactsService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly storage: ArtifactStorageService,
  ) {}

  async findOwned(artifactId: string, owner: ArtifactOwner): Promise<ChatArtifact | null> {
    if (!ARTIFACT_ID_PATTERN.test(artifactId)) return null;
    const rows = await this.drizzle.db
      .select()
      .from(chatArtifacts)
      .where(
        and(
          eq(chatArtifacts.id, artifactId),
          eq(chatArtifacts.userId, owner.userId),
          eq(chatArtifacts.organizationId, owner.organizationId),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /** All versions of the artifact's chain, oldest first. */
  async listVersions(artifact: ChatArtifact): Promise<ChatArtifact[]> {
    const rootId = artifact.parentId ?? artifact.id;
    return this.drizzle.db
      .select()
      .from(chatArtifacts)
      .where(
        and(
          or(eq(chatArtifacts.id, rootId), eq(chatArtifacts.parentId, rootId)),
          eq(chatArtifacts.userId, artifact.userId),
          eq(chatArtifacts.organizationId, artifact.organizationId),
        ),
      )
      .orderBy(asc(chatArtifacts.version), asc(chatArtifacts.createdAt));
  }

  async getContent(artifactId: string, owner: ArtifactOwner): Promise<ChatArtifactContent> {
    const artifact = await this.findOwned(artifactId, owner);
    if (!artifact) {
      throw new NotFoundException('Artifact not found');
    }

    const [source, fileUrl] = await Promise.all([
      artifact.sourceKey ? this.storage.getText(artifact.sourceKey) : Promise.resolve(null),
      artifact.fileKey
        ? this.storage.getPresignedUrl(artifact.fileKey, artifact.mimeType)
        : Promise.resolve(null),
    ]);
    return { artifact: toChatArtifactSummary(artifact), source, fileUrl };
  }

  async getVersions(artifactId: string, owner: ArtifactOwner): Promise<ChatArtifactSummary[]> {
    const artifact = await this.findOwned(artifactId, owner);
    if (!artifact) {
      throw new NotFoundException('Artifact not found');
    }
    const versions = await this.listVersions(artifact);
    return versions.map(toChatArtifactSummary);
  }

  /** Every finished file in this conversation, every version, oldest first. */
  async listHistoryForConversation(
    conversationId: string,
    owner: ArtifactOwner,
    limit = 50,
  ): Promise<ChatArtifact[]> {
    try {
      const rows = await this.drizzle.db
        .select()
        .from(chatArtifacts)
        .where(
          and(
            eq(chatArtifacts.conversationId, conversationId),
            eq(chatArtifacts.userId, owner.userId),
            eq(chatArtifacts.organizationId, owner.organizationId),
            eq(chatArtifacts.status, 'ready'),
          ),
        )
        .orderBy(desc(chatArtifacts.createdAt))
        .limit(limit);
      return rows.reverse();
    } catch (error) {
      this.logger.warn(`[Artifacts] Failed to list history for ${conversationId}: ${error}`);
      return [];
    }
  }

  /** Latest version of each file made in this conversation, newest first. */
  async listForConversation(
    conversationId: string,
    owner: ArtifactOwner,
    limit = 5,
  ): Promise<ChatArtifact[]> {
    try {
      const rows = await this.drizzle.db
        .select()
        .from(chatArtifacts)
        .where(
          and(
            eq(chatArtifacts.conversationId, conversationId),
            eq(chatArtifacts.userId, owner.userId),
            eq(chatArtifacts.organizationId, owner.organizationId),
            eq(chatArtifacts.status, 'ready'),
          ),
        )
        .orderBy(desc(chatArtifacts.createdAt))
        .limit(limit * 4);
      const latestByChain = new Map<string, ChatArtifact>();
      for (const row of rows) {
        const chainId = row.parentId ?? row.id;
        if (!latestByChain.has(chainId)) latestByChain.set(chainId, row);
      }
      return [...latestByChain.values()].slice(0, limit);
    } catch (error) {
      this.logger.warn(`[Artifacts] Failed to list artifacts for ${conversationId}: ${error}`);
      return [];
    }
  }
}
