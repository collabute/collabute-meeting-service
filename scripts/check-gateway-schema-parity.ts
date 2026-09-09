import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const serviceRoot = resolve(__dirname, '..');
const gatewayRoot = resolve(serviceRoot, '..', 'collabute-gateway');
const schemaPath = 'src/database/schema';

const exactGatewayCopies = [
  'calendar.ts',
  'enums.ts',
  'capture-mode.ts',
  'meeting-capture.ts',
  'meeting-capture.contracts.ts',
  'meeting-capture-bot-authority.contracts.ts',
  'meeting-capture-attribution.ts',
  'meeting-capture-attribution.contracts.ts',
  'transcriptions.ts',
  'meeting-search-chunks.ts',
  'meeting-processing.ts',
] as const;

function read(root: string, file: string): string {
  return readFileSync(resolve(root, schemaPath, file), 'utf8');
}

function requireSnippet(source: string, snippet: string, label: string): void {
  if (!source.includes(snippet)) {
    throw new Error(`${label} is missing gateway contract: ${snippet}`);
  }
}

function between(source: string, start: string, end: string): string {
  const startIndex = source.indexOf(start);
  const endIndex = source.indexOf(end, startIndex);
  if (startIndex < 0 || endIndex < 0) {
    throw new Error(`Unable to locate gateway schema block: ${start}`);
  }
  return source.slice(startIndex, endIndex);
}

for (const file of exactGatewayCopies) {
  if (read(serviceRoot, file) !== read(gatewayRoot, file)) {
    throw new Error(`${file} drifted from the gateway-owned schema copy`);
  }
}

const serviceEnums = read(serviceRoot, 'enums.ts');
const gatewayEnums = read(gatewayRoot, 'enums.ts');
for (const [start, end] of [
  [
    "export const meetingProcessingReasonEnum = pgEnum('MeetingProcessingReason'",
    '/**\n * Server-only authority material',
  ],
  [
    'export type MeetingProcessingReason =',
    'export type MeetingCaptureCommandTargetKind =',
  ],
] as const) {
  if (between(serviceEnums, start, end) !== between(gatewayEnums, start, end)) {
    throw new Error(`enums.ts drifted from gateway block: ${start}`);
  }
}

// Deliberate service boundary: meeting-service keeps a read-only auth subset,
// but capture attribution still requires the gateway's composite member key.
const auth = read(serviceRoot, 'auth.ts');
requireSnippet(auth, "unique('member_id_org_user_unique').on(", 'auth.ts');
requireSnippet(auth, 'table.id,\n      table.organizationId,\n      table.userId,', 'auth.ts');

// Deliberate service boundary: gateway meetings relates to its task schema;
// meeting-service has no task table. All capture ownership columns and keys must match.
const meetings = read(serviceRoot, 'meetings.ts');
for (const snippet of [
  "captureOccurrenceId: text('capture_occurrence_id')",
  "unique('meetings_id_org_capture_occurrence_unique')",
  "uniqueIndex('meetings_org_capture_occurrence_uidx')",
  "name: 'meetings_capture_occurrence_tenant_fk'",
  "qualitySignals: jsonb('quality_signals')",
  "activeProcessingGeneration: integer('active_processing_generation').notNull().default(0)",
  "'meetings_active_processing_generation_check'",
]) {
  requireSnippet(meetings, snippet, 'meetings.ts');
}
if (meetings.includes("from './tasks'")) {
  throw new Error('meetings.ts must not import the gateway-only task schema');
}
const normalizedServiceMeetings = meetings
  .replace(', type InferSelectModel', '')
  .replace(
    /\n\/\*\* Meeting-service compatibility exports; gateway omits these aliases\. \*\/\nexport type Meeting = InferSelectModel<typeof meetings>;\nexport type MeetingParticipant = InferSelectModel<typeof meetingParticipants>;\n?/,
    '\n',
  )
  .trimEnd();
const normalizedGatewayMeetings = read(gatewayRoot, 'meetings.ts')
  .replace('  tasks: many(tasks),\n', '')
  .replace("import { tasks } from './tasks';\n", '')
  .trimEnd();
if (normalizedServiceMeetings !== normalizedGatewayMeetings) {
  throw new Error('meetings.ts drift exceeds the documented task relation/type alias boundary');
}

const exportsFile = read(serviceRoot, 'index.ts');
for (const file of [
  './capture-mode',
  './meeting-capture',
  './meeting-capture.contracts',
  './meeting-capture-bot-authority.contracts',
  './meeting-capture-attribution',
  './meeting-capture-attribution.contracts',
  './meeting-processing',
]) {
  requireSnippet(exportsFile, `export * from '${file}';`, 'index.ts');
}

console.log(
  `Gateway schema parity passed: ${exactGatewayCopies.length} byte-identical copies; auth and meetings deliberate boundaries verified.`,
);
