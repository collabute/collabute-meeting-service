import { NestFactory } from '@nestjs/core';
import { eq, isNotNull } from 'drizzle-orm';
import { AppModule } from '../src/app.module';
import { DrizzleService, meetings, transcriptions } from '../src/database';
import { MeetingSearchService } from '../src/meetings/services/meeting-search.service';

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });

  try {
    const drizzle = app.get(DrizzleService);
    const search = app.get(MeetingSearchService);

    const rows = await drizzle.db
      .select({
        organizationId: meetings.organizationId,
        processingGeneration: meetings.activeProcessingGeneration,
        meetingId: meetings.id,
        transcriptionId: transcriptions.id,
      })
      .from(meetings)
      .innerJoin(transcriptions, eq(transcriptions.meetingId, meetings.id))
      .where(isNotNull(transcriptions.fullText));

    console.log(`Backfilling meeting search chunks for ${rows.length} meetings`);

    let completed = 0;
    for (const row of rows) {
      const result = await search.rebuildMeetingIndex(row);
      if (result === 'REBUILT') {
        completed += 1;
        if (completed % 25 === 0) {
          console.log(`Indexed ${completed}/${rows.length} meetings`);
        }
        continue;
      }

      console.log(`Meeting search backfill skipped ${row.meetingId}: ${result}`);
    }

    console.log(`Meeting search backfill complete: ${completed}/${rows.length}`);
  } finally {
    await app.close();
  }
}

main().catch((error) => {
  console.error('Meeting search backfill failed', error);
  process.exit(1);
});
