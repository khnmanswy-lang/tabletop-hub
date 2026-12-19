/**
 * TABLETOP HUB — Unified Parlor Game Lounge & Universal Presence Engine
 * Hosts Blind Heist, Love Letter, Thai Slave, Flip 7 & Cockroach Poker
 * on a single port & domain with real-time Lobby Presence, Universal Profile,
 * and Shared Admin Controls.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { URL } = require('url');
const { WebSocketServer } = require('ws');

const { createBlindHeistRoom } = require('./games/blind-heist/server');
const { createLoveLetterRoom } = require('./games/love-letter/server');
const { createSlaveRoom } = require('./games/slave-card-game/server');
const { createFlip7Room } = require('./games/flip-7/server');
const { createCockroachRoom } = require('./games/cockroach-poker/server');

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';

// 1. Preload & pre-compress landing page HTML in memory (zero disk I/O per request)
const LANDING_HTML = fs.readFileSync(path.join(__dirname, 'landing.html'), 'utf8');
const LANDING_GZIP = zlib.gzipSync(Buffer.from(LANDING_HTML, 'utf8'));

function sendHtml(req, res, rawHtml, gzipBuf) {
  const acceptEncoding = req.headers['accept-encoding'] || '';
  if (gzipBuf && acceptEncoding.includes('gzip')) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Vary': 'Accept-Encoding',
      'Cache-Control': 'no-cache'
    });
    return res.end(gzipBuf);
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache'
  });
  return res.end(rawHtml);
}

function sanitizePfp(pfp) {
  if (!pfp || typeof pfp !== 'object') {
    return { kind: 'emoji', value: '🦊', bg: '#F3E5DC' };
  }
  if (
    pfp.kind === 'image' &&
    typeof pfp.value === 'string' &&
    pfp.value.startsWith('data:image/') &&
    pfp.value.length <= 45000
  ) {
    return { kind: 'image', value: pfp.value, bg: '#E8E6DF' };
  }
  const val = typeof pfp.value === 'string' && pfp.value.trim()
    ? pfp.value.trim().slice(0, 8)
    : '🦊';
  const bg = typeof pfp.bg === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(pfp.bg.trim())
    ? pfp.bg.trim()
    : '#F3E5DC';
  return { kind: 'emoji', value: val, bg };
}

// 2. Universal Presence & Warm Profile Cache
const lobbyWss = new WebSocketServer({ noServer: true });
const loungeClientsByToken = new Map(); // token -> Set<ws>
const profilesByToken = new Map();      // token -> { name, pfp, updatedAt }

function rememberProfile(token, name, pfp) {
  if (!token) return null;
  const existing = profilesByToken.get(token);
  const cleanName = (name && String(name).trim())
    ? String(name).trim().slice(0, 20)
    : (existing ? existing.name : 'Guest');
  const cleanPfp = pfp ? sanitizePfp(pfp) : (existing ? existing.pfp : sanitizePfp(null));
  const record = { name: cleanName, pfp: cleanPfp, updatedAt: Date.now() };
  profilesByToken.set(token, record);

  if (profilesByToken.size > 250) {
    const oldestKey = profilesByToken.keys().next().value;
    if (oldestKey) profilesByToken.delete(oldestKey);
  }
  return record;
}

let broadcastScheduled = false;
function scheduleHubBroadcast() {
  if (broadcastScheduled) return;
  broadcastScheduled = true;
  setImmediate(() => {
    broadcastScheduled = false;
    broadcastHubState();
  });
}

// 3. Instantiate isolated game room engines hooked to Universal Hub Presence
const roomHooks = { onStateChange: scheduleHubBroadcast };
const blindHeist = createBlindHeistRoom(roomHooks);
const loveLetter = createLoveLetterRoom(roomHooks);
const slaveGame = createSlaveRoom(roomHooks);
const flip7Game = createFlip7Room(roomHooks);
const cockroachGame = createCockroachRoom(roomHooks);

const GAME_ROOMS = [
  blindHeist,
  loveLetter,
  slaveGame,
  flip7Game,
  cockroachGame
];

const ALL_WSS = [
  lobbyWss,
  blindHeist.wss,
  loveLetter.wss,
  slaveGame.wss,
  flip7Game.wss,
  cockroachGame.wss
];

function buildHubSnapshot() {
  const roomSummaries = GAME_ROOMS.map(r => r.getRoomSummary());
  const onlineMap = new Map();

  // First, collect all actively connected players inside game rooms
  for (const room of roomSummaries) {
    for (const p of room.players) {
      rememberProfile(p.token, p.name, p.pfp);
      if (p.connected) {
        onlineMap.set(p.token, {
          token: p.token,
          name: p.name,
          pfp: p.pfp,
          inGame: true,
          gameId: room.gameId,
          gameTitle: room.title,
          location: `${room.title} · ${room.inMatch ? 'In Match' : 'Lobby'}`,
          locationPath: room.path
        });
      }
    }
  }

  // Next, add everyone currently connected on the Main Lounge (/)
  for (const [token, sockets] of loungeClientsByToken.entries()) {
    let hasOpen = false;
    for (const s of sockets) {
      if (s.readyState === 1) {
        hasOpen = true;
        break;
      }
    }
    if (!hasOpen) continue;
    if (!onlineMap.has(token)) {
      const prof = profilesByToken.get(token) || {
        name: 'Guest',
        pfp: sanitizePfp(null)
      };
      onlineMap.set(token, {
        token,
        name: prof.name,
        pfp: prof.pfp,
        inGame: false,
        gameId: null,
        gameTitle: 'Lounge',
        location: 'In Lounge',
        locationPath: '/'
      });
    }
  }

  const roomsById = {};
  for (const r of roomSummaries) {
    roomsById[r.gameId] = r;
  }

  return {
    onlinePlayers: Array.from(onlineMap.values()),
    rooms: roomsById
  };
}

function broadcastHubState() {
  const snapshot = buildHubSnapshot();
  for (const [token, sockets] of loungeClientsByToken.entries()) {
    const savedProfile = profilesByToken.get(token) || null;
    const payload = JSON.stringify({
      type: 'HUB_STATE',
      youToken: token,
      savedProfile,
      onlinePlayers: snapshot.onlinePlayers,
      rooms: snapshot.rooms
    });
    for (const ws of sockets) {
      if (ws.readyState === 1) {
        ws.send(payload);
      }
    }
  }
}

lobbyWss.on('connection', (ws) => {
  let boundToken = null;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'AUTH' || msg.type === 'UPDATE_PROFILE') {
      const token = String(msg.token || boundToken || '').trim();
      if (!token) return;
      boundToken = token;

      if (!loungeClientsByToken.has(token)) {
        loungeClientsByToken.set(token, new Set());
      }
      loungeClientsByToken.get(token).add(ws);

      const prof = rememberProfile(token, msg.name, msg.pfp);

      // Clear stale disconnected pre-game lobby seats & sync updated profile across rooms
      for (const room of GAME_ROOMS) {
        room.leaveLobbyIfDisconnected(token);
        if (prof) {
          room.syncProfile(token, prof.name, prof.pfp);
        }
      }

      scheduleHubBroadcast();
      return;
    }

    if (!boundToken) return;

    if (msg.type === 'KICK_PLAYER') {
      const targetToken = String(msg.targetToken || '').trim();
      if (!targetToken || targetToken === boundToken) return;

      const kickerProf = profilesByToken.get(boundToken);
      const kickerName = kickerProf ? kickerProf.name : 'Friend';

      // Kick from any of the 5 game rooms
      for (const room of GAME_ROOMS) {
        room.kickByToken(targetToken, kickerName);
      }

      // Also disconnect ghost/AFK Lounge tabs for that target token
      const loungeSocks = loungeClientsByToken.get(targetToken);
      if (loungeSocks) {
        loungeClientsByToken.delete(targetToken);
        const kickPayload = JSON.stringify({
          type: 'LOUNGE_KICKED',
          by: kickerName
        });
        for (const s of loungeSocks) {
          try {
            if (s.readyState === 1) s.send(kickPayload);
            s.close();
          } catch {}
        }
      }

      scheduleHubBroadcast();
    }
  });

  ws.on('close', () => {
    if (!boundToken) return;
    const set = loungeClientsByToken.get(boundToken);
    if (set) {
      set.delete(ws);
      if (set.size === 0) {
        loungeClientsByToken.delete(boundToken);
      }
    }
    scheduleHubBroadcast();
  });
});

// 4. HTTP Server
const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname.replace(/\/+$/, '') || '/';

  // Landing Lounge
  if (pathname === '/' || pathname === '/index.html') {
    return sendHtml(req, res, LANDING_HTML, LANDING_GZIP);
  }

  // Live Hub Snapshot API
  if (pathname === '/api/hub-state') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache'
    });
    return res.end(JSON.stringify(buildHubSnapshot()));
  }

  // Health / Uptime ping endpoint (Render keep-alive & monitoring)
  if (pathname === '/health' || pathname === '/healthz' || pathname === '/ping') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache'
    });
    return res.end(JSON.stringify({
      status: 'ok',
      uptime: Math.floor(process.uptime()),
      games: ['blind-heist', 'love-letter', 'slave-card-game', 'flip-7', 'cockroach-poker'],
      timestamp: new Date().toISOString()
    }));
  }

  if (pathname === '/heist') return blindHeist.serveHtml(req, res);
  if (pathname === '/love-letter') return loveLetter.serveHtml(req, res);
  if (pathname === '/slave') return slaveGame.serveHtml(req, res);
  if (pathname === '/flip-7') return flip7Game.serveHtml(req, res);
  if (pathname === '/cockroach') return cockroachGame.serveHtml(req, res);

  // Fallback 404
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <title>404 Not Found — Tabletop Hub</title>
      <style>
        body { font-family: sans-serif; background: #FAF9F5; color: #141413; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
        .card { text-align: center; border: 1px solid #E5E2DC; background: #FFFFFF; padding: 32px 40px; border-radius: 8px; box-shadow: 0 4px 12px rgba(0,0,0,0.04); }
        a { color: #D97757; text-decoration: none; font-weight: bold; }
      </style>
    </head>
    <body>
      <div class="card">
        <h2>Room Not Found (404)</h2>
        <p style="margin: 12px 0 20px; color: #666560;">The requested parlor page does not exist.</p>
        <a href="/">← Return to Tabletop Lounge</a>
      </div>
    </body>
    </html>
  `);
});

// 5. WebSocket Upgrade Router + 30s Ping/Pong Keep-Alive Heartbeat
function bindHeartbeat(ws) {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
}

const heartbeatInterval = setInterval(() => {
  for (const wss of ALL_WSS) {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        try { ws.terminate(); } catch {}
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }
}, 30000);
heartbeatInterval.unref?.();

server.on('upgrade', (request, socket, head) => {
  const reqUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname.replace(/\/+$/, '') || '/';

  if (pathname === '/lobby/ws') {
    lobbyWss.handleUpgrade(request, socket, head, (ws) => {
      bindHeartbeat(ws);
      lobbyWss.emit('connection', ws, request);
    });
    return;
  }

  if (pathname === '/heist/ws') {
    blindHeist.wss.handleUpgrade(request, socket, head, (ws) => {
      bindHeartbeat(ws);
      blindHeist.wss.emit('connection', ws, request);
    });
    return;
  }

  if (pathname === '/love-letter/ws') {
    loveLetter.wss.handleUpgrade(request, socket, head, (ws) => {
      bindHeartbeat(ws);
      loveLetter.wss.emit('connection', ws, request);
    });
    return;
  }

  if (pathname === '/slave/ws') {
    slaveGame.wss.handleUpgrade(request, socket, head, (ws) => {
      bindHeartbeat(ws);
      slaveGame.wss.emit('connection', ws, request);
    });
    return;
  }

  if (pathname === '/flip-7/ws') {
    flip7Game.wss.handleUpgrade(request, socket, head, (ws) => {
      bindHeartbeat(ws);
      flip7Game.wss.emit('connection', ws, request);
    });
    return;
  }

  if (pathname === '/cockroach/ws') {
    cockroachGame.wss.handleUpgrade(request, socket, head, (ws) => {
      bindHeartbeat(ws);
      cockroachGame.wss.emit('connection', ws, request);
    });
    return;
  }

  socket.destroy();
});

// 6. Start Server
if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`====================================================`);
    console.log(`  TABLETOP HUB IS ONLINE (5 GAMES + LIVE LOBBY)`);
    console.log(`====================================================`);
    console.log(`  Port:            ${PORT}`);
    console.log(`  Lounge:          http://localhost:${PORT}/`);
    console.log(`  Blind Heist:     http://localhost:${PORT}/heist`);
    console.log(`  Love Letter:     http://localhost:${PORT}/love-letter`);
    console.log(`  Slave Game:      http://localhost:${PORT}/slave`);
    console.log(`  Flip 7:          http://localhost:${PORT}/flip-7`);
    console.log(`  Cockroach Poker: http://localhost:${PORT}/cockroach`);
    console.log(`  Health Check:    http://localhost:${PORT}/health`);
    console.log(`====================================================`);
  });
}

process.on('SIGTERM', () => {
  console.log('SIGTERM received. Shutting down gracefully...');
  server.close(() => process.exit(0));
});
process.on('SIGINT', () => {
  console.log('SIGINT received. Shutting down gracefully...');
  server.close(() => process.exit(0));
});

module.exports = { server };
