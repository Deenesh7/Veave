process.env.NODE_NO_WARNINGS = '1';
process.emitWarning = () => {};
require('./config/loadEnv');
const express = require('express');
const mongoose = require('mongoose');
const connectDB = require('./config/db');
const logger = require('./utils/logger');
const { serveHostedSite } = require('./services/hosting/staticServer');

// Serves published sites only, so restarting the main API never takes them down. Reads the same database and .published folder.
const PORT = Number(process.env.SITE_SERVER_PORT) || 5002;
const app = express();
app.disable('x-powered-by');
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);

app.get('/healthz', (req, res) => res.status(200).json({ ok: true, uptime: Math.round(process.uptime()) }));
app.get('/readyz', (req, res) => {
  const ready = mongoose.connection.readyState === 1;
  res.status(ready ? 200 : 503).json({ ok: ready, db: ready ? 'up' : 'down' });
});
app.use(serveHostedSite);
app.use((req, res) => res.status(404).type('text/plain').send('Not found'));

let server;
(async () => {
  await connectDB();
  server = app.listen(PORT, () => logger.info(`Veave site server listening on ${PORT}`));
})().catch((error) => { logger.error(`Site server failed to start: ${error.message}`); process.exit(1); });

const shutdown = () => {
  setTimeout(() => process.exit(0), 10000).unref();
  if (server) server.close(() => process.exit(0)); else process.exit(0);
};
process.on('unhandledRejection', (reason) => logger.error(`Unhandled rejection: ${reason && reason.stack ? reason.stack : reason}`));
process.on('uncaughtException', (error) => logger.error(`Uncaught exception: ${error && error.stack ? error.stack : error}`));
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
