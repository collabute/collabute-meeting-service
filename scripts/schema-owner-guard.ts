const command = process.argv[2] ?? 'schema command';

console.error(
  [
    `[schema-owner-guard] ${command} is blocked in collabute-meeting-service.`,
    'The shared PostgreSQL schema is owned by collabute-gateway.',
    'Make schema changes in collabute-gateway/src/database/schema, generate/apply migrations there, then copy only the required schema file here.',
  ].join('\n'),
);

process.exit(1);
