/**
 * COCKROACH POKER (Kakerlakenpoker) — Real-Time Multiplayer Server
 * Classic (64 Cards) & Royal Edition (65 Cards) (3–5 Players)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');

const HTML_CLIENT = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const HTML_GZIP = zlib.gzipSync(Buffer.from(HTML_CLIENT, 'utf8'));

function sanitizePfp(pfp) {
  if (!pfp || typeof pfp !== 'object') {
    return { kind: 'emoji', value: '🪳', bg: '#F2E2E2' };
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
    : '🪳';
  const bg = typeof pfp.bg === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(pfp.bg.trim())
    ? pfp.bg.trim()
    : '#F2E2E2';
  return { kind: 'emoji', value: val, bg };
}

const CRITTERS = [
  { id: 'COCKROACH', name: 'Cockroach', code: 'CKR', glyph: '🪳' },
  { id: 'RAT',       name: 'Rat',       code: 'RAT', glyph: '🐀' },
  { id: 'STINK_BUG', name: 'Stink Bug', code: 'STB', glyph: '🪲' },
  { id: 'BAT',       name: 'Bat',       code: 'BAT', glyph: '🦇' },
  { id: 'FLY',       name: 'Fly',       code: 'FLY', glyph: '🪰' },
  { id: 'TOAD',      name: 'Toad',      code: 'TOD', glyph: '🐸' },
  { id: 'SCORPION',  name: 'Scorpion',  code: 'SCP', glyph: '🦂' },
  { id: 'SPIDER',    name: 'Spider',    code: 'SPD', glyph: '🕷️' }
];

const CRITTER_BY_ID = Object.fromEntries(CRITTERS.map(c => [c.id, c]));

const MODE_SPEC = {
  CLASSIC: {
    name: 'Classic (64 Cards · 8 Critters)',
    speciesIds: ['COCKROACH', 'RAT', 'STINK_BUG', 'BAT', 'FLY', 'TOAD', 'SCORPION', 'SPIDER'],
    copiesPerSpecies: 8,
    includeRoyals: false,
    includeSpecials: false,
    penaltyDeckCount: 0,
    lossSameCount: 4
  },
  ROYAL: {
    name: 'Royal (65 Cards · Royals & Penalty Deck)',
    speciesIds: ['COCKROACH', 'RAT', 'STINK_BUG', 'BAT', 'FLY', 'TOAD', 'SCORPION'],
    copiesPerSpecies: 7,
    includeRoyals: true,
    includeSpecials: true,
    penaltyDeckCount: 7,
    lossSameCount: 4
  }
};

function shuffle(array) {
  const arr = [...array];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function buildDeck(modeKey) {
  const spec = MODE_SPEC[modeKey] || MODE_SPEC.CLASSIC;
  const deck = [];
  let seq = 1;

  for (const sId of spec.speciesIds) {
    const info = CRITTER_BY_ID[sId];
    for (let i = 0; i < spec.copiesPerSpecies; i++) {
      deck.push({
        id: `c_${seq++}`,
        kind: 'NORMAL',
        species: sId,
        isRoyal: false,
        name: info.name,
        glyph: info.glyph,
        short: `Standard ${info.name}`
      });
    }
    if (spec.includeRoyals) {
      deck.push({
        id: `c_${seq++}`,
        kind: 'ROYAL',
        species: sId,
        isRoyal: true,
        name: `Royal ${info.name}`,
        glyph: `${info.glyph}👑`,
        short: `Matches "${info.name}" OR "Royal". Costs +1 Penalty Deck card!`
      });
    }
  }

  if (spec.includeSpecials) {
    deck.push({
      id: `c_${seq++}`,
      kind: 'WILD_SPECIES',
      species: 'WILD',
      isRoyal: false,
      name: 'All-Species Wild',
      glyph: '🎭',
      short: 'True for ANY Critter species, but False for "Royal".'
    });
    deck.push({
      id: `c_${seq++}`,
      kind: 'BLANK_LIE',
      species: 'NONE',
      isRoyal: false,
      name: 'Nothing (Blank Lie)',
      glyph: '∅',
      short: 'Always FALSE for every claim!'
    });
  }

  return shuffle(deck);
}

function isClaimTrue(card, claimedType) {
  if (card.kind === 'BLANK_LIE') return false;
  if (card.kind === 'WILD_SPECIES') {
    return claimedType !== 'ROYAL';
  }
  if (claimedType === 'ROYAL') {
    return Boolean(card.isRoyal);
  }
  return card.species === claimedType;
}

function formatClaimLabel(claimedType) {
  if (claimedType === 'ROYAL') return '👑 Royal (Crowned)';
  const c = CRITTER_BY_ID[claimedType];
  return c ? `${c.glyph} ${c.name}` : claimedType;
}

function createCockroachRoom(opts = {}) {
  const notifyHub = typeof opts.onStateChange === 'function' ? opts.onStateChange : () => {};
  const wss = new WebSocketServer({ noServer: true });

  const game = {
    mode: 'CLASSIC',
    stage: 'LOBBY', // 'LOBBY' | 'START_CHAIN' | 'RESPOND_PASS' | 'GAME_OVER'
    players: [],    // { token, id, name, pfp, connected, hand, penalties }
    turnPlayerId: null,
    penaltyDeck: [],
    activePass: null,
    loserInfo: null,
    lastAnnouncement: 'Welcome to Cockroach Poker! 3–5 players required.'
  };

  const clientsByToken = new Map();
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
    const anyConnected = game.players.some(p => p.connected);
    if (!anyConnected && game.players.length > 0) {
      emptyRoomTimer = setTimeout(() => {
        if (!game.players.some(p => p.connected)) {
          game.stage = 'LOBBY';
          game.players = [];
          game.turnPlayerId = null;
          game.penaltyDeck = [];
          game.activePass = null;
          game.loserInfo = null;
          game.lastAnnouncement = 'Welcome to Cockroach Poker! 3–5 players required.';
          notifyHub();
        }
      }, 15000);
      emptyRoomTimer.unref?.();
    }
  }

  function setAnnouncement(text) {
    game.lastAnnouncement = text;
  }

  function resetToLobby() {
    game.stage = 'LOBBY';
    game.turnPlayerId = null;
    game.activePass = null;
    game.loserInfo = null;
    game.penaltyDeck = [];
    for (const p of game.players) {
      p.hand = [];
      p.penalties = [];
    }
  }

  function getValidClaimsForMode() {
    const spec = MODE_SPEC[game.mode];
    const claims = spec.speciesIds.map(id => ({
      id,
      label: `${CRITTER_BY_ID[id].glyph} ${CRITTER_BY_ID[id].name}`
    }));
    if (spec.includeRoyals) {
      claims.push({ id: 'ROYAL', label: '👑 Royal (Any Crowned)' });
    }
    return claims;
  }

  function checkPenaltyLossCondition(player) {
    const spec = MODE_SPEC[game.mode];
    const counts = {};
    for (const c of player.penalties) {
      if (c.species && c.species !== 'WILD' && c.species !== 'NONE') {
        counts[c.species] = (counts[c.species] || 0) + 1;
        if (counts[c.species] >= spec.lossSameCount) {
          return `Collected ${spec.lossSameCount} ${CRITTER_BY_ID[c.species].name} (${CRITTER_BY_ID[c.species].glyph}) penalty cards!`;
        }
      }
    }
    const uniqueSpeciesHeld = Object.keys(counts).length;
    if (uniqueSpeciesHeld >= spec.speciesIds.length) {
      return `Collected 1 of every single critter species (${spec.speciesIds.length}/${spec.speciesIds.length})!`;
    }
    return null;
  }

  function triggerGameOver(loserPlayer, reason) {
    game.stage = 'GAME_OVER';
    game.activePass = null;
    game.loserInfo = {
      loserId: loserPlayer.id,
      loserName: loserPlayer.name,
      reason
    };
    setAnnouncement(`💥 GAME OVER — ${loserPlayer.name} loses: ${reason}! Everyone else wins!`);
    broadcastState();
  }

  function startNewMatch() {
    if (game.players.length < 3 || game.players.length > 5) {
      setAnnouncement('Cannot start match: Need 3 to 5 players.');
      broadcastState();
      return;
    }

    const spec = MODE_SPEC[game.mode];
    const deck = buildDeck(game.mode);

    game.penaltyDeck = [];
    if (spec.penaltyDeckCount > 0) {
      for (let i = 0; i < spec.penaltyDeckCount; i++) {
        game.penaltyDeck.push(deck.pop());
      }
    }

    for (const p of game.players) {
      p.hand = [];
      p.penalties = [];
    }

    let pIdx = 0;
    while (deck.length > 0) {
      game.players[pIdx].hand.push(deck.pop());
      pIdx = (pIdx + 1) % game.players.length;
    }

    for (const p of game.players) {
      p.hand.sort((a, b) => a.name.localeCompare(b.name));
    }

    const starter = game.players[crypto.randomInt(0, game.players.length)];
    game.turnPlayerId = starter.id;
    game.activePass = null;
    game.loserInfo = null;
    game.stage = 'START_CHAIN';

    setAnnouncement(`🎲 Match started (${spec.name})! ${starter.name} slides the first face-down card.`);
    broadcastState();
  }

  function handleStartPass(player, payload) {
    if (game.stage !== 'START_CHAIN' || game.turnPlayerId !== player.id) return;

    const { cardId, targetId, claimedType } = payload;
    const cardIdx = player.hand.findIndex(c => c.id === cardId);
    if (cardIdx === -1) return;

    const target = game.players.find(p => p.id === targetId && p.id !== player.id);
    if (!target) return;

    const validClaimIds = getValidClaimsForMode().map(c => c.id);
    if (!validClaimIds.includes(claimedType)) return;

    const [card] = player.hand.splice(cardIdx, 1);

    game.activePass = {
      card,
      senderId: player.id,
      receiverId: target.id,
      claimedType,
      seenByIds: [player.id],
      hasPeeked: false,
      history: [
        {
          fromName: player.name,
          toName: target.name,
          claimedType
        }
      ]
    };

    game.stage = 'RESPOND_PASS';
    setAnnouncement(`🪳 ${player.name} slides a card face-down to ${target.name} claiming: "${formatClaimLabel(claimedType)}".`);
    broadcastState();
  }

  function handlePeekCard(player) {
    if (game.stage !== 'RESPOND_PASS' || !game.activePass) return;
    if (game.activePass.receiverId !== player.id || game.activePass.hasPeeked) return;

    const eligibleNext = game.players.filter(
      p => p.id !== player.id && !game.activePass.seenByIds.includes(p.id)
    );
    if (eligibleNext.length === 0) return;

    game.activePass.hasPeeked = true;
    game.activePass.seenByIds.push(player.id);

    setAnnouncement(`👁 ${player.name} secretly peeks at the face-down card and prepares to pass it forward...`);
    broadcastState();
  }

  function handleRelayPass(player, payload) {
    if (game.stage !== 'RESPOND_PASS' || !game.activePass) return;
    if (game.activePass.receiverId !== player.id || !game.activePass.hasPeeked) return;

    const { targetId, claimedType } = payload;
    const target = game.players.find(
      p => p.id === targetId && !game.activePass.seenByIds.includes(p.id)
    );
    if (!target) return;

    const validClaimIds = getValidClaimsForMode().map(c => c.id);
    if (!validClaimIds.includes(claimedType)) return;

    game.activePass.senderId = player.id;
    game.activePass.receiverId = target.id;
    game.activePass.claimedType = claimedType;
    game.activePass.hasPeeked = false;
    game.activePass.history.push({
      fromName: player.name,
      toName: target.name,
      claimedType
    });

    setAnnouncement(`↪ ${player.name} slides the card to ${target.name} claiming: "${formatClaimLabel(claimedType)}" (Chain step #${game.activePass.history.length}).`);
    broadcastState();
  }

  function handleCallChallenge(player, payload) {
    if (game.stage !== 'RESPOND_PASS' || !game.activePass) return;
    if (game.activePass.receiverId !== player.id || game.activePass.hasPeeked) return;

    const believeClaim = Boolean(payload.believeClaim);
    const { card, senderId, claimedType } = game.activePass;
    const sender = game.players.find(p => p.id === senderId);
    if (!sender) return;

    const actualTruth = isClaimTrue(card, claimedType);
    const receiverGuessedRight = believeClaim === actualTruth;
    const victim = receiverGuessedRight ? sender : player;

    const cardLabel = `[${card.glyph} ${card.name}]`;

    if (card.kind === 'WILD_SPECIES' || card.kind === 'BLANK_LIE') {
      if (game.penaltyDeck.length > 0) {
        const penCard = game.penaltyDeck.pop();
        victim.penalties.push(penCard);
        setAnnouncement(`${player.name} called "${believeClaim ? 'TRUE' : 'BLUFF'}": Revealed ${cardLabel}! Special card discarded; ${victim.name} drew [${penCard.glyph} ${penCard.name}] from Penalty Deck.`);
      } else if (victim.hand.length > 0) {
        const selfPen = victim.hand.pop();
        victim.penalties.push(selfPen);
        setAnnouncement(`${player.name} called "${believeClaim ? 'TRUE' : 'BLUFF'}": Revealed ${cardLabel}! Penalty Deck empty: ${victim.name} sacrificed [${selfPen.glyph} ${selfPen.name}] from hand.`);
      }
    } else {
      victim.penalties.push(card);
      let royalText = '';
      if (card.isRoyal && game.penaltyDeck.length > 0) {
        const bonusPenalty = game.penaltyDeck.pop();
        victim.penalties.push(bonusPenalty);
        royalText = ` + ROYAL PENALTY: also took [${bonusPenalty.glyph} ${bonusPenalty.name}]!`;
      }
      setAnnouncement(`${player.name} called "${believeClaim ? 'TRUE' : 'BLUFF'}": Revealed ${cardLabel}! ${receiverGuessedRight ? `${player.name} was RIGHT!` : `${player.name} was FOOLED!`} ${victim.name} takes the penalty${royalText}`);
    }

    const lossReason = checkPenaltyLossCondition(victim);
    if (lossReason) {
      triggerGameOver(victim, lossReason);
      return;
    }

    if (victim.hand.length === 0) {
      triggerGameOver(victim, 'Forced to start next bluff chain with 0 cards remaining in hand!');
      return;
    }

    game.activePass = null;
    game.turnPlayerId = victim.id;
    game.stage = 'START_CHAIN';

    broadcastState();
  }

  function sanitizeStateFor(viewerToken) {
    const viewer = game.players.find(p => p.token === viewerToken);
    const viewerId = viewer ? viewer.id : null;
    const revealAll = game.stage === 'GAME_OVER';

    let sanitizedPass = null;
    if (game.activePass) {
      const canSeeSecret =
        revealAll ||
        game.activePass.seenByIds.includes(viewerId);

      const eligibleTargets = game.players
        .filter(p => p.id !== game.activePass.receiverId && !game.activePass.seenByIds.includes(p.id))
        .map(p => p.id);

      sanitizedPass = {
        senderId: game.activePass.senderId,
        receiverId: game.activePass.receiverId,
        claimedType: game.activePass.claimedType,
        claimedLabel: formatClaimLabel(game.activePass.claimedType),
        seenByIds: game.activePass.seenByIds,
        hasPeeked: game.activePass.hasPeeked,
        eligibleTargetIds: eligibleTargets,
        history: game.activePass.history,
        secretCard: canSeeSecret ? game.activePass.card : '??'
      };
    }

    return {
      mode: game.mode,
      modeName: MODE_SPEC[game.mode].name,
      stage: game.stage,
      turnPlayerId: game.turnPlayerId,
      youId: viewerId,
      penaltyDeckCount: game.penaltyDeck.length,
      validClaims: getValidClaimsForMode(),
      critterMeta: CRITTERS.filter(c => MODE_SPEC[game.mode].speciesIds.includes(c.id)),
      activePass: sanitizedPass,
      loserInfo: game.loserInfo,
      lastAnnouncement: game.lastAnnouncement,
      players: game.players.map((p, idx) => {
        const isSelf = p.id === viewerId;
        return {
          id: p.id,
          seat: idx + 1,
          name: p.name,
          pfp: p.pfp,
          connected: p.connected,
          handCount: p.hand.length,
          hand: isSelf || revealAll ? p.hand : p.hand.map(() => '??'),
          penalties: p.penalties
        };
      })
    };
  }

  function broadcastState() {
    for (const [token, sockets] of clientsByToken.entries()) {
      const payload = JSON.stringify({
        type: 'STATE',
        state: sanitizeStateFor(token)
      });
      for (const ws of sockets) {
        if (ws.readyState === 1) ws.send(payload);
      }
    }
    notifyHub();
  }

  function removePlayerByIndex(targetIdx, kickerName = 'Admin') {
    if (targetIdx < 0 || targetIdx >= game.players.length) return false;
    const kicked = game.players[targetIdx];
    const tTimer = lobbyCleanupTimers.get(kicked.token);
    if (tTimer) {
      clearTimeout(tTimer);
      lobbyCleanupTimers.delete(kicked.token);
    }

    const socks = clientsByToken.get(kicked.token);
    if (socks) {
      clientsByToken.delete(kicked.token);
      const kickMsg = JSON.stringify({ type: 'KICKED', by: kickerName });
      for (const s of socks) {
        try {
          if (s.readyState === 1) s.send(kickMsg);
          s.close();
        } catch {}
      }
    }

    game.players.splice(targetIdx, 1);

    if (game.stage === 'LOBBY') {
      setAnnouncement(`${kickerName} removed ${kicked.name} from the room.`);
      scheduleEmptyCheck();
      broadcastState();
      return true;
    }

    if (game.players.length < 3) {
      resetToLobby();
      setAnnouncement(`${kicked.name} left — fewer than 3 players remain. Returned to lobby.`);
      scheduleEmptyCheck();
      broadcastState();
      return true;
    }

    if (game.stage === 'START_CHAIN' && game.turnPlayerId === kicked.id) {
      const nextWithCards =
        game.players[targetIdx % game.players.length]?.hand.length > 0
          ? game.players[targetIdx % game.players.length]
          : game.players.find(p => p.hand.length > 0);
      if (nextWithCards) {
        game.turnPlayerId = nextWithCards.id;
        setAnnouncement(`${kicked.name} was removed. ${nextWithCards.name} now starts the next pass!`);
      } else {
        resetToLobby();
      }
    } else if (game.stage === 'RESPOND_PASS' && game.activePass) {
      game.activePass.seenByIds = game.activePass.seenByIds.filter(id => id !== kicked.id);
      if (game.activePass.senderId === kicked.id || game.activePass.receiverId === kicked.id) {
        const survivorId = game.activePass.receiverId === kicked.id
          ? game.activePass.senderId
          : game.activePass.receiverId;
        const survivor = game.players.find(p => p.id === survivorId);
        if (survivor && game.activePass.senderId === survivor.id && game.activePass.card) {
          survivor.hand.push(game.activePass.card);
        }
        game.activePass = null;
        game.stage = 'START_CHAIN';
        const nextStarter = (survivor && survivor.hand.length > 0)
          ? survivor
          : game.players.find(p => p.hand.length > 0);
        if (nextStarter) {
          game.turnPlayerId = nextStarter.id;
          setAnnouncement(`${kicked.name} was removed mid-pass. ${nextStarter.name} starts a fresh bluff chain!`);
        } else {
          resetToLobby();
        }
      }
    }

    scheduleEmptyCheck();
    broadcastState();
    return true;
  }

  function kickByToken(targetToken, kickerName = 'Admin') {
    const idx = game.players.findIndex(p => p.token === targetToken);
    if (idx === -1) return false;
    return removePlayerByIndex(idx, kickerName);
  }

  function syncProfile(token, name, pfp) {
    const p = game.players.find(pl => pl.token === token);
    if (!p) return false;
    if (name && String(name).trim()) p.name = String(name).trim().slice(0, 16);
    if (pfp) p.pfp = sanitizePfp(pfp);
    broadcastState();
    return true;
  }

  function leaveLobbyIfDisconnected(token) {
    const idx = game.players.findIndex(p => p.token === token);
    if (idx === -1) return false;
    if (game.players[idx].connected) return false;
    if (game.stage === 'LOBBY') {
      game.players.splice(idx, 1);
      broadcastState();
      return true;
    }
    return false;
  }

  function getRoomSummary() {
    const anyConnected = game.players.some(p => p.connected);
    const activePlayers = anyConnected
      ? game.players
          .map((p, idx) => {
            if (game.stage === 'LOBBY' && !p.connected) return null;
            return {
              token: p.token,
              id: p.id,
              seat: idx + 1,
              name: p.name,
              pfp: p.pfp,
              connected: Boolean(p.connected)
            };
          })
          .filter(Boolean)
      : [];

    const inMatch = anyConnected && game.stage !== 'LOBBY';
    const statusLabel = !anyConnected || activePlayers.length === 0
      ? 'Empty Room'
      : (game.stage === 'LOBBY'
          ? 'Waiting in Lobby'
          : (game.stage === 'GAME_OVER' ? 'Match Finished' : 'In Match · Bluffing'));

    return {
      gameId: 'cockroach-poker',
      title: 'Cockroach Poker',
      path: '/cockroach',
      minPlayers: 3,
      maxPlayers: 5,
      stage: game.stage,
      inMatch,
      statusLabel,
      players: activePlayers
    };
  }

  wss.on('connection', (ws) => {
    let boundToken = null;

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === 'AUTH') {
        const token = String(msg.token || '').trim();
        if (!token) return;
        boundToken = token;
        clearEmptyTimer();
        const tTimer = lobbyCleanupTimers.get(token);
        if (tTimer) {
          clearTimeout(tTimer);
          lobbyCleanupTimers.delete(token);
        }

        if (!clientsByToken.has(token)) {
          clientsByToken.set(token, new Set());
        }
        clientsByToken.get(token).add(ws);

        let player = game.players.find(p => p.token === token);
        if (player) {
          player.connected = true;
          if (msg.name && msg.name.trim()) player.name = msg.name.trim().slice(0, 16);
          if (msg.pfp) player.pfp = sanitizePfp(msg.pfp);
        } else {
          if (game.stage !== 'LOBBY' && game.stage !== 'GAME_OVER') {
            // Join as spectator if match in progress
          } else if (game.players.length < 5) {
            const nextSeat = game.players.length + 1;
            player = {
              token,
              id: `p_${crypto.randomBytes(4).toString('hex')}`,
              name: msg.name && msg.name.trim() ? msg.name.trim().slice(0, 16) : `Player ${nextSeat}`,
              pfp: sanitizePfp(msg.pfp),
              connected: true,
              hand: [],
              penalties: []
            };
            game.players.push(player);
            setAnnouncement(`${player.name} joined the parlor (Seat ${nextSeat}).`);
          }
        }

        broadcastState();
        return;
      }

      const player = game.players.find(p => p.token === boundToken);
      if (!player) return;

      switch (msg.type) {
        case 'SET_NAME':
        case 'SET_PROFILE': {
          const name = String(msg.name || '').trim().slice(0, 16);
          if (name) player.name = name;
          if (msg.pfp) player.pfp = sanitizePfp(msg.pfp);
          broadcastState();
          break;
        }

        case 'SET_MODE': {
          if (game.stage === 'LOBBY') {
            const m = msg.mode === 'ROYAL' ? 'ROYAL' : 'CLASSIC';
            game.mode = m;
            setAnnouncement(`Game mode set to ${MODE_SPEC[m].name}.`);
            broadcastState();
          }
          break;
        }

        case 'KICK': {
          const targetId = msg.targetId || msg.targetPlayerId;
          if (!targetId || targetId === player.id) break;
          const targetIdx = game.players.findIndex(p => p.id === targetId);
          if (targetIdx !== -1) {
            removePlayerByIndex(targetIdx, player.name);
          }
          break;
        }

        case 'START_MATCH': {
          if (game.stage === 'LOBBY' || game.stage === 'GAME_OVER') {
            startNewMatch();
          }
          break;
        }

        case 'START_PASS': {
          handleStartPass(player, msg);
          break;
        }

        case 'PEEK_CARD': {
          handlePeekCard(player);
          break;
        }

        case 'RELAY_PASS': {
          handleRelayPass(player, msg);
          break;
        }

        case 'CALL_CHALLENGE': {
          handleCallChallenge(player, msg);
          break;
        }

        case 'RESET_MATCH': {
          if (game.players.length >= 3 && game.players.length <= 5) {
            startNewMatch();
          } else {
            resetToLobby();
            broadcastState();
          }
          break;
        }

        case 'RETURN_LOBBY': {
          resetToLobby();
          setAnnouncement('Returned to parlor lobby. Ready up to play!');
          broadcastState();
          break;
        }
      }
    });

    ws.on('close', () => {
      if (!boundToken) return;
      const set = clientsByToken.get(boundToken);
      if (set) {
        set.delete(ws);
        if (set.size === 0) {
          clientsByToken.delete(boundToken);
          const p = game.players.find(x => x.token === boundToken);
          if (p) {
            p.connected = false;
            if (game.stage === 'LOBBY') {
              const tok = boundToken;
              const t = setTimeout(() => {
                lobbyCleanupTimers.delete(tok);
                leaveLobbyIfDisconnected(tok);
              }, 20000);
              t.unref?.();
              lobbyCleanupTimers.set(tok, t);
            }
            scheduleEmptyCheck();
            broadcastState();
          }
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

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  const room = createCockroachRoom();
  const server = http.createServer((req, res) => {
    room.serveHtml(req, res);
  });
  server.on('upgrade', (req, socket, head) => {
    room.wss.handleUpgrade(req, socket, head, (ws) => {
      room.wss.emit('connection', ws, req);
    });
  });
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Cockroach Poker Server running at http://localhost:${PORT}`);
  });
}

module.exports = { createCockroachRoom };
