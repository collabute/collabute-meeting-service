/**
 * Imported first by run-replay.ts. The database module refuses to load without
 * a URL; replays never query it, so point it at an address nothing listens on.
 */
process.env.DATABASE_URL = 'postgres://replay:replay@127.0.0.1:1/replay';
