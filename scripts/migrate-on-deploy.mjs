#!/usr/bin/env node
// Applies pending database migrations as the last step of a PRODUCTION build on
// Vercel (see vercel.json → buildCommand), before the new code starts serving.
//
// Why here: new code that expects a column the database does not have yet
// breaks every request until someone opens /setup/migrate. Run at build time,
// the order is always "schema first, code second", and if a migration fails the
// build fails and Vercel keeps serving the previous deployment.
//
// Migrations in this repo are additive, so the old code keeps working during
// the minute between this step and the new deployment going live.
//
// Does nothing outside a production build, or when DATABASE_URL_MIGRATE is not
// set — preview builds and local `npm run build` never touch a database.
// /setup/migrate still exists and is harmless to open: it reports "up to date".
import pg from 'pg';

const url = process.env.DATABASE_URL_MIGRATE;
if (process.env.VERCEL_ENV !== 'production' || !url) {
  console.log('migrate-on-deploy: skipped (not a production build, or no DATABASE_URL_MIGRATE)');
  process.exit(0);
}

const { runMigrations } = await import('../dist/db/migrate.js');
const { sslFor } = await import('../dist/db/client.js');

const client = new pg.Client({ connectionString: url, ssl: sslFor(url) });
try {
  await client.connect();
  const result = await runMigrations(client, undefined, (line) => {
    console.log(`migrate-on-deploy: ${line}`);
  });
  console.log(
    `migrate-on-deploy: ${String(result.applied.length)} applied, ${String(result.skipped)} already up to date`,
  );
} catch (err) {
  // The message names the migration file and the database error; never the connection string.
  console.error(`migrate-on-deploy: FAILED — ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
