import 'dotenv/config';
import Redis from 'ioredis';
import {
  EVAL_FAILURE_KEY_PREFIX,
  EVAL_FAILURE_LIST_KEY,
  type StoredProductionFailure,
} from './feedback-to-test';

async function main() {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    throw new Error('REDIS_URL is required to list eval failures');
  }

  const redis = new Redis(redisUrl, {
    lazyConnect: false,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 3,
  });

  try {
    const ids = await redis.lrange(EVAL_FAILURE_LIST_KEY, 0, 49);
    const failures: StoredProductionFailure[] = [];

    for (const id of ids) {
      const raw = await redis.get(`${EVAL_FAILURE_KEY_PREFIX}${id}`);
      if (!raw) {
        continue;
      }
      const record = JSON.parse(raw) as StoredProductionFailure;
      if (record.status !== 'open') {
        continue;
      }
      failures.push(record);
    }

    if (failures.length === 0) {
      console.log('No open eval failures.');
      return;
    }

    for (const failure of failures) {
      console.log(`\n# ${failure.id} | ${failure.failureType} | ${failure.intent}`);
      console.log(`Trace: ${failure.traceId}`);
      console.log(`Conversation: ${failure.conversationId}`);
      console.log(`Received: ${failure.receivedAt}`);
      console.log(`Message: ${failure.userMessage}`);
      if (failure.expectedIntent) {
        console.log(`Expected intent: ${failure.expectedIntent}`);
      }
      if (failure.expectedTools?.length) {
        console.log(`Expected tools: ${failure.expectedTools.join(', ')}`);
      }
      if (failure.toolsCalled.length) {
        console.log(`Actual tools: ${failure.toolsCalled.join(', ')}`);
      }
      console.log('Generated eval case:');
      console.log(JSON.stringify(failure.generatedEvalCase, null, 2));
    }
  } finally {
    await redis.quit();
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
