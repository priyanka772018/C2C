import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb } from './db.js';

const config = loadConfig();
const db = await createDb(config.databaseUrl);
const server = createApp({ db, config }).listen(config.port, (err) => {
  if (err) throw err;
  console.log(`Listening on port ${config.port} (${config.databaseUrl ? 'PostgreSQL' : 'embedded in-memory database'})`);
});

// Hosts send SIGTERM on each deploy: finish in-flight requests, then exit.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    server.close(async () => {
      await db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
