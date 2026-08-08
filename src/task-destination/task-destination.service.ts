import { Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DrizzleService, organizationSettings } from '../database';

export type TaskDestination = 'COLLABUTE' | 'LINEAR' | 'JIRA';
export type TaskProviderType = 'COLLABUTE' | 'LINEAR' | 'JIRA';

@Injectable()
export class TaskDestinationService {
  private readonly logger = new Logger(TaskDestinationService.name);

  constructor(private readonly drizzle: DrizzleService) {}

  async getDefaultDestination(organizationId: string): Promise<TaskDestination> {
    const [settings] = await this.drizzle.db
      .select({ defaultTaskDestination: organizationSettings.defaultTaskDestination })
      .from(organizationSettings)
      .where(eq(organizationSettings.organizationId, organizationId))
      .limit(1);

    const destination = settings?.defaultTaskDestination ?? 'COLLABUTE';
    if (
      destination === 'COLLABUTE' ||
      destination === 'LINEAR' ||
      destination === 'JIRA'
    ) {
      return destination;
    }

    this.logger.warn(
      `Unknown defaultTaskDestination "${String(destination)}" for org ${organizationId}; falling back to COLLABUTE`,
    );
    return 'COLLABUTE';
  }

  async resolveExecutionProvider(
    organizationId: string,
    options: {
      isLinearConnected: boolean;
      isJiraConnected: boolean;
    },
  ): Promise<TaskProviderType> {
    const preferred = await this.getDefaultDestination(organizationId);
    if (preferred === 'COLLABUTE') {
      return 'COLLABUTE';
    }

    const hasConnection =
      preferred === 'LINEAR' ? options.isLinearConnected : options.isJiraConnected;

    if (hasConnection) {
      return preferred;
    }

    this.logger.debug(
      `Org ${organizationId} prefers ${preferred} but has no connection; using COLLABUTE`,
    );
    return 'COLLABUTE';
  }
}
