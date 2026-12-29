'use strict';

require('dotenv').config();

const { initDatabase, initDemoDatabase, closeDatabase } = require('./src/db');
const { createApp } = require('./src/app');

async function main() {
  await initDatabase();
  // The separate demo database is optional. When it cannot be prepared, the app still starts without demo mode.
  await initDemoDatabase();

  const app = await createApp();
  const isProduction = process.env.NODE_ENV === 'production';
  const port = Number(process.env.PORT) || 3000;
  // Hostinger's proxy reaches the app on the local interface. Locally we bind
  // to 127.0.0.1 only, as required for development servers.
  const host = process.env.HOST || (isProduction ? '0.0.0.0' : '127.0.0.1');

  const server = app.listen(port, host, () => {
    console.log(`Rent System is running on http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`);
  });

  let closing = false;
  async function shutdown(signal) {
    if (closing) return;
    closing = true;
    console.log(`Received ${signal}. Closing server...`);
    server.close(async () => {
      await closeDatabase();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error) => {
  console.error('Rent System could not start:', error);
  process.exit(1);
});
