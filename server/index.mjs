import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

import { config } from './config.mjs';
import { cleanupStaleRooms, rooms, broadcast } from './room-manager.mjs';
import { attachProtocol } from './protocol.mjs';
import { logger } from './utils/logger.mjs';
import { serializeGameState, updateGame } from './game/state.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const clientDir = path.resolve(__dirname, '../client');
const indexHtml = path.join(clientDir, 'index.html');

const app = express();
const server = http.createServer(app);

function originAllowed(origin) {
  if (config.allowedOrigins.length === 0) return true;
  if (!origin) return false;
  return config.allowedOrigins.includes(origin);
}

const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 4096,
  verifyClient: ({ origin }, done) => {
    if (originAllowed(origin)) return done(true);
    return done(false, 403, 'Forbidden origin');
  },
});

attachProtocol(wss);

app.disable('x-powered-by');
app.use(express.static(clientDir, { extensions: ['html'], fallthrough: true }));

app.get('/healthz', (_req, res) => {
  res.json({ ok: true, rooms: rooms.size, clients: wss.clients.size });
});

app.get('/join/:code', (req, res) => {
  res.sendFile(path.join(clientDir, 'join.html'), (err) => {
    if (err) {
      res.type('html').send(`<!doctype html><html><head><title>DefinitelyNotPong</title></head><body><main><h1>DefinitelyNotPong</h1><p>Join code: <strong>${String(req.params.code).toUpperCase()}</strong></p></main></body></html>`);
    }
  });
});

app.get('/', (_req, res) => {
  res.sendFile(indexHtml, (err) => {
    if (err) {
      res.type('html').send('<!doctype html><html><head><title>DefinitelyNotPong</title></head><body><main><h1>DefinitelyNotPong</h1><p>Server is running.</p></main></body></html>');
    }
  });
});

const heartbeatInterval = setInterval(() => {
  for (const socket of wss.clients) {
    const session = socket._dnpSession;
    if (session?.isAlive === false) {
      socket.terminate();
      continue;
    }
    if (session) session.isAlive = false;
    socket.ping();
  }
}, 30_000);

const cleanupInterval = setInterval(cleanupStaleRooms, config.roomCleanupMs);

let lastTickAt = Date.now();
const tickInterval = setInterval(() => {
  const timestamp = Date.now();
  const dtMs = Math.min(100, timestamp - lastTickAt);
  lastTickAt = timestamp;

  for (const room of rooms.values()) {
    if (room.status !== 'playing' || !room.game) continue;
    updateGame(room, dtMs);
    const game = serializeGameState(room);
    broadcast(room, { type: 'game_state', ...game, game });
  }
}, Math.max(1, Math.floor(1000 / config.tickRate)));

function shutdown(signal) {
  logger.info(`${signal} received, shutting down`);
  clearInterval(heartbeatInterval);
  clearInterval(cleanupInterval);
  clearInterval(tickInterval);
  wss.close(() => {
    server.close(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 5_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(config.port, config.host, () => {
  logger.info(`server listening on http://${config.host}:${config.port}`);
});
