const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');
const { Hand } = require('pokersolver');

const MIN_PLAYERS = 3;
const MAX_PLAYERS = 5;
const STAGES = ['WAITING', 'PRE-FLOP', 'FLOP', 'TURN', 'RIVER', 'SHOWDOWN'];
const SUITS = ['s', 'h', 'd', 'c'];
const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'];

const HTML_CLIENT = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const HTML_GZIP = zlib.gzipSync(Buffer.from(HTML_CLIENT, 'utf8'));

function sanitizePfp(pfp) {
  if (!pfp || typeof pfp !== 'object') {
    return { kind: 'emoji', value: '🕵️', bg: '#F3E5DC' };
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
    : '🕵️';
  const bg = typeof pfp.bg === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(pfp.bg.trim())
    ? pfp.bg.trim()
    : '#F3E5DC';
  return { kind: 'emoji', value: val, bg };
}

function createBlindHeistRoom(opts = {}) {
  const notifyHub = typeof opts.onStateChange === 'function' ? opts.onStateChange : () => {};

  let state = {
    stageIdx: 0,
    deck: [],
    community: [],
    players: {},
    seatOrder: [],
    result: null
  };

  const wss = new WebSocketServer({ noServer: true });
  const clients = new Map();
  let emptyRoomTimer = null;
  const lobbyCleanupTimers = new Map();

  function clearEmptyTimer() {
    if (emptyRoomTimer) {
      clearTimeout(emptyRoomTimer);
      emptyRoomTimer = null;
    }
  }

  function scheduleEmptyCheck() {
    clearEmptyTimer();
    const anyConnected = state.seatOrder.some(t => state.players[t] && state.players[t].connected);
    if (!anyConnected && state.seatOrder.length > 0) {
      emptyRoomTimer = setTimeout(() => {
        const stillAny = state.seatOrder.some(t => state.players[t] && state.players[t].connected);
        if (!stillAny) {
          state.stageIdx = 0;
          state.deck = [];
          state.community = [];
          state.players = {};
          state.seatOrder = [];
          state.result = null;
          notifyHub();
        }
      }, 15000);
      emptyRoomTimer.unref?.();
    }
  }

  function createDeck() {
    const d = [];
    for (const s of SUITS) for (const r of RANKS) d.push(r + s);
    for (let i = d.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [d[i], d[j]] = [d[j], d[i]];
    }
    return d;
  }

  function startNewGame() {
    if (state.seatOrder.length < MIN_PLAYERS) {
      state.stageIdx = 0;
      state.deck = [];
      state.community = [];
      state.result = null;
      for (const token of state.seatOrder) {
        const p = state.players[token];
        if (!p) continue;
        p.hand = [];
        p.ranks = [null, null, null, null];
        p.currentRank = null;
        p.locked = false;
      }
      return;
    }

    state.deck = createDeck();
    state.community = [];
    state.stageIdx = 1;
    state.result = null;
    for (const token of state.seatOrder) {
      const p = state.players[token];
      p.hand = [state.deck.pop(), state.deck.pop()];
      p.ranks = [null, null, null, null];
      p.currentRank = null;
      p.locked = false;
    }
  }

  function advanceStage() {
    const histIdx = state.stageIdx - 1;
    for (const token of state.seatOrder) {
      const p = state.players[token];
      p.ranks[histIdx] = p.currentRank;
      p.locked = false;
    }

    state.stageIdx++;
    const stage = STAGES[state.stageIdx];

    if (stage === 'FLOP') state.community.push(state.deck.pop(), state.deck.pop(), state.deck.pop());
    else if (stage === 'TURN' || stage === 'RIVER') state.community.push(state.deck.pop());
    else if (stage === 'SHOWDOWN') evaluateShowdown();
  }

  function evaluateShowdown() {
    const solved = state.seatOrder.map(token => {
      const p = state.players[token];
      const solvedHand = Hand.solve([...p.hand, ...state.community]);
      return {
        token,
        name: p.name,
        pfp: p.pfp,
        hand: p.hand,
        claimedRank: p.ranks[3],
        descr: solvedHand.descr,
        solvedObj: solvedHand
      };
    });

    solved.sort((a, b) => a.claimedRank - b.claimedRank);

    let isWin = true;
    for (let i = 0; i < solved.length - 1; i++) {
      const curr = solved[i].solvedObj;
      const next = solved[i + 1].solvedObj;
      const winners = Hand.winners([curr, next]);
      if (winners.length === 1 && winners[0] === curr) {
        isWin = false;
        break;
      }
    }

    state.result = {
      isWin,
      breakdown: solved.map(s => ({
        name: s.name,
        pfp: s.pfp,
        hand: s.hand,
        claimedRank: s.claimedRank,
        descr: s.descr
      }))
    };
  }

  function getSanitizedState(viewerToken) {
    const stage = STAGES[state.stageIdx];
    const isShowdown = stage === 'SHOWDOWN';
    return {
      stage,
      stageIdx: state.stageIdx,
      community: state.community,
      playerCount: state.seatOrder.length,
      minPlayers: MIN_PLAYERS,
      maxPlayers: MAX_PLAYERS,
      result: state.result,
      players: state.seatOrder.map((token, idx) => {
        const p = state.players[token];
        const isMe = token === viewerToken;
        let myHint = null;
        if ((isMe || isShowdown) && p.hand.length === 2) {
          myHint = Hand.solve([...p.hand, ...state.community]).descr;
        }
        return {
          token,
          seat: idx + 1,
          isMe,
          name: p.name,
          pfp: p.pfp,
          connected: p.connected,
          hand: (isMe || isShowdown) ? p.hand : (p.hand.length === 2 ? ['??', '??'] : []),
          myHint,
          ranks: p.ranks,
          currentRank: p.currentRank,
          locked: p.locked
        };
      })
    };
  }

  function broadcast() {
    for (const [ws, token] of clients.entries()) {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify(getSanitizedState(token)));
      }
    }
    notifyHub();
  }

  function kickByToken(targetToken, kickerName = 'Admin') {
    if (!targetToken || !state.players[targetToken]) return false;
    const timer = lobbyCleanupTimers.get(targetToken);
    if (timer) {
      clearTimeout(timer);
      lobbyCleanupTimers.delete(targetToken);
    }

    for (const [sock, tok] of [...clients.entries()]) {
      if (tok === targetToken) {
        clients.delete(sock);
        try {
          if (sock.readyState === 1) {
            sock.send(JSON.stringify({ type: 'KICKED', by: kickerName }));
          }
          sock.close();
        } catch {}
      }
    }

    state.seatOrder = state.seatOrder.filter(t => t !== targetToken);
    delete state.players[targetToken];
    startNewGame();
    scheduleEmptyCheck();
    broadcast();
    return true;
  }

  function syncProfile(token, name, pfp) {
    const p = state.players[token];
    if (!p) return false;
    if (name && String(name).trim()) p.name = String(name).trim().slice(0, 20);
    if (pfp) p.pfp = sanitizePfp(pfp);
    broadcast();
    return true;
  }

  function leaveLobbyIfDisconnected(token) {
    const p = state.players[token];
    if (!p || p.connected) return false;
    if (state.stageIdx === 0) {
      state.seatOrder = state.seatOrder.filter(t => t !== token);
      delete state.players[token];
      broadcast();
      return true;
    }
    return false;
  }

  function getRoomSummary() {
    const anyConnected = state.seatOrder.some(t => state.players[t] && state.players[t].connected);
    const activePlayers = anyConnected
      ? state.seatOrder
          .map((token, idx) => {
            const p = state.players[token];
            if (!p) return null;
            if (state.stageIdx === 0 && !p.connected) return null;
            return {
              token,
              id: token,
              seat: idx + 1,
              name: p.name,
              pfp: p.pfp,
              connected: Boolean(p.connected)
            };
          })
          .filter(Boolean)
      : [];

    const stage = STAGES[state.stageIdx] || 'WAITING';
    const inMatch = anyConnected && state.stageIdx >= 1 && state.stageIdx <= 4;
    const statusLabel = !anyConnected || activePlayers.length === 0
      ? 'Empty Room'
      : (state.stageIdx === 0
          ? 'Waiting in Lobby'
          : (stage === 'SHOWDOWN' ? 'Showdown' : `In Match · ${stage}`));

    return {
      gameId: 'blind-heist',
      title: 'Blind Heist',
      path: '/heist',
      minPlayers: MIN_PLAYERS,
      maxPlayers: MAX_PLAYERS,
      stage,
      inMatch,
      statusLabel,
      players: activePlayers
    };
  }

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg.type === 'JOIN') {
          const token = String(msg.token || '').trim();
          if (!token) return;
          clearEmptyTimer();
          const pendingTimer = lobbyCleanupTimers.get(token);
          if (pendingTimer) {
            clearTimeout(pendingTimer);
            lobbyCleanupTimers.delete(token);
          }

          clients.set(ws, token);
          const cleanName = msg.name && String(msg.name).trim()
            ? String(msg.name).trim().slice(0, 20)
            : '';

          if (!state.players[token]) {
            if (state.seatOrder.length >= MAX_PLAYERS) return;
            state.seatOrder.push(token);
            state.players[token] = {
              name: cleanName || `Agent ${state.seatOrder.length}`,
              pfp: sanitizePfp(msg.pfp),
              hand: [],
              ranks: [null, null, null, null],
              currentRank: null,
              locked: false,
              connected: true
            };
            if (state.seatOrder.length >= MIN_PLAYERS && state.stageIdx <= 1) {
              startNewGame();
            }
          } else {
            state.players[token].connected = true;
            if (cleanName) state.players[token].name = cleanName;
            if (msg.pfp) state.players[token].pfp = sanitizePfp(msg.pfp);
          }
          broadcast();
          return;
        }

        const token = clients.get(ws);
        const player = state.players[token];
        if (!player) return;

        if (msg.type === 'SET_PROFILE') {
          if (msg.name && String(msg.name).trim()) {
            player.name = String(msg.name).trim().slice(0, 20);
          }
          if (msg.pfp) {
            player.pfp = sanitizePfp(msg.pfp);
          }
          broadcast();
          return;
        }

        if (msg.type === 'CLAIM_RANK' && state.stageIdx >= 1 && state.stageIdx <= 4) {
          const r = Number(msg.rank);
          if (r < 1 || r > state.seatOrder.length) return;
          if (player.currentRank !== r) {
            player.locked = false;
          }
          player.currentRank = r;
          broadcast();
        }

        if (msg.type === 'TOGGLE_LOCK' && state.stageIdx >= 1 && state.stageIdx <= 4) {
          if (!player.currentRank) return;
          if (!player.locked) {
            const rankToLock = player.currentRank;
            for (const t of state.seatOrder) {
              if (t !== token && state.players[t].currentRank === rankToLock) {
                state.players[t].currentRank = null;
                state.players[t].locked = false;
              }
            }
            player.locked = true;
          } else {
            player.locked = false;
          }

          const allLocked = state.seatOrder.length >= MIN_PLAYERS &&
            state.seatOrder.every(t => state.players[t].locked && state.players[t].currentRank !== null);
          if (allLocked) advanceStage();
          broadcast();
        }

        if (msg.type === 'NEW_GAME') {
          startNewGame();
          broadcast();
        }

        if (msg.type === 'KICK' && msg.targetToken && msg.targetToken !== token) {
          kickByToken(msg.targetToken, player.name);
        }
      } catch (e) {
        console.error(e);
      }
    });

    ws.on('close', () => {
      const token = clients.get(ws);
      clients.delete(ws);
      if (token && state.players[token]) {
        const stillHasSocket = [...clients.values()].includes(token);
        if (!stillHasSocket) {
          state.players[token].connected = false;
          if (state.stageIdx === 0) {
            const t = setTimeout(() => {
              lobbyCleanupTimers.delete(token);
              leaveLobbyIfDisconnected(token);
            }, 20000);
            t.unref?.();
            lobbyCleanupTimers.set(token, t);
          }
          scheduleEmptyCheck();
          broadcast();
        }
      }
    });
  });

  return {
    wss,
    getRoomSummary,
    kickByToken,
    syncProfile,
    leaveLobbyIfDisconnected,
    serveHtml: (req, res) => {
      const acceptEncoding = (req && req.headers && req.headers['accept-encoding']) || '';
      if (acceptEncoding.includes('gzip')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-cache' });
        res.end(HTML_GZIP);
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(HTML_CLIENT);
      }
    }
  };
}

module.exports = { createBlindHeistRoom };
