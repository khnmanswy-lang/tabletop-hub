/**
 * FLIP 7 — Real-Time Multiplayer Server (3–6 Players)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');

const HTML_CLIENT = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const HTML_GZIP = zlib.gzipSync(Buffer.from(HTML_CLIENT, 'utf8'));

const WINNING_SCORE = 200;
const MIN_PLAYERS = 3;
const MAX_PLAYERS = 6;

function sanitizePfp(pfp) {
  if (!pfp || typeof pfp !== 'object') {
    return { kind: 'emoji', value: '🎲', bg: '#E4EFE7' };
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
    : '🎲';
  const bg = typeof pfp.bg === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(pfp.bg.trim())
    ? pfp.bg.trim()
    : '#E4EFE7';
  return { kind: 'emoji', value: val, bg };
}

function createFullDeck() {
  const cards = [];
  let idCounter = 1;

  cards.push({
    id: `c_${idCounter++}`,
    category: 'NUMBER',
    value: 0,
    label: '0',
    sub: 'Counts toward Flip 7 (0 pts)'
  });

  for (let n = 1; n <= 12; n++) {
    for (let copy = 0; copy < n; copy++) {
      cards.push({
        id: `c_${idCounter++}`,
        category: 'NUMBER',
        value: n,
        label: String(n),
        sub: `${n} copy count in deck`
      });
    }
  }

  const addMods = [2, 4, 6, 8, 10];
  for (const mod of addMods) {
    cards.push({
      id: `c_${idCounter++}`,
      category: 'MODIFIER',
      modType: 'ADD',
      value: mod,
      label: `+${mod}`,
      sub: `Adds +${mod} to round score`
    });
  }
  cards.push({
    id: `c_${idCounter++}`,
    category: 'MODIFIER',
    modType: 'MULT',
    value: 2,
    label: '×2',
    sub: 'Doubles Number card sum'
  });

  const actions = [
    { actionType: 'FREEZE', label: 'Freeze', sub: 'Target banks points & exits hand' },
    { actionType: 'FLIP_THREE', label: 'Flip Three', sub: 'Target flips 3 cards one by one' },
    { actionType: 'SECOND_CHANCE', label: 'Second Chance', sub: 'Cancels 1 duplicate number bust' }
  ];

  for (const act of actions) {
    for (let i = 0; i < 3; i++) {
      cards.push({
        id: `c_${idCounter++}`,
        category: 'ACTION',
        actionType: act.actionType,
        label: act.label,
        sub: act.sub
      });
    }
  }

  return shuffle(cards);
}

function shuffle(array) {
  const arr = [...array];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function calculatePlayerRoundScore(player) {
  if (player.status === 'BUSTED') return 0;
  const numSum = player.numbers.reduce((acc, c) => acc + c.value, 0);
  const hasDouble = player.modifiers.some(m => m.modType === 'MULT');
  const addSum = player.modifiers
    .filter(m => m.modType === 'ADD')
    .reduce((acc, m) => acc + m.value, 0);
  const flip7Bonus = player.numbers.length >= 7 ? 15 : 0;

  const multipliedNumbers = hasDouble ? numSum * 2 : numSum;
  return multipliedNumbers + addSum + flip7Bonus;
}

function hasAnyTableauCards(player) {
  return (
    player.numbers.length > 0 ||
    player.modifiers.length > 0 ||
    player.secondChance !== null
  );
}

function createFlip7Room(opts = {}) {
  const notifyHub = typeof opts.onStateChange === 'function' ? opts.onStateChange : () => {};

  const game = {
    stage: 'LOBBY', // 'LOBBY' | 'PLAYER_TURN' | 'AWAIT_TARGET' | 'ROUND_OVER' | 'GAME_OVER'
    roundNumber: 0,
    dealerIndex: 0,
    turnIndex: 0,
    players: [],
    drawPile: [],
    setAsidePile: [],
    executionStack: [],
    pendingChoice: null,
    lastAnnouncement: null,
    roundSummary: null
  };

  const wss = new WebSocketServer({ noServer: true });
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
          game.roundNumber = 0;
          game.dealerIndex = 0;
          game.turnIndex = 0;
          game.players = [];
          game.drawPile = [];
          game.setAsidePile = [];
          game.executionStack = [];
          game.pendingChoice = null;
          game.lastAnnouncement = null;
          game.roundSummary = null;
          notifyHub();
        }
      }, 15000);
      emptyRoomTimer.unref?.();
    }
  }

  function setAnnouncement(text) {
    game.lastAnnouncement = text;
  }

  function drawOneCard() {
    if (game.drawPile.length === 0) {
      if (game.setAsidePile.length === 0) {
        game.drawPile = createFullDeck();
      } else {
        game.drawPile = shuffle(game.setAsidePile);
        game.setAsidePile = [];
        setAnnouncement(`Draw shoe exhausted! Shuffled ${game.drawPile.length} set-aside cards into a new draw shoe.`);
      }
    }
    return game.drawPile.pop();
  }

  function activePlayersInRound() {
    return game.players.filter(p => p.status === 'ACTIVE');
  }

  function collectPlayerCardsToSetAside(player) {
    while (player.numbers.length > 0) game.setAsidePile.push(player.numbers.pop());
    while (player.modifiers.length > 0) game.setAsidePile.push(player.modifiers.pop());
    while (player.resolvedActions.length > 0) game.setAsidePile.push(player.resolvedActions.pop());
    if (player.secondChance) {
      game.setAsidePile.push(player.secondChance);
      player.secondChance = null;
    }
  }

  function resetToLobby() {
    game.stage = 'LOBBY';
    game.roundNumber = 0;
    game.executionStack = [];
    game.pendingChoice = null;
    for (const p of game.players) {
      p.status = 'ACTIVE';
      p.totalScore = 0;
      p.roundScore = 0;
      p.numbers = [];
      p.modifiers = [];
      p.resolvedActions = [];
      p.secondChance = null;
    }
  }

  function startNewMatch() {
    if (game.players.length < MIN_PLAYERS || game.players.length > MAX_PLAYERS) return;
    game.roundNumber = 0;
    game.dealerIndex = 0;
    game.drawPile = createFullDeck();
    game.setAsidePile = [];
    for (const p of game.players) {
      p.totalScore = 0;
      p.roundScore = 0;
      p.status = 'ACTIVE';
      p.numbers = [];
      p.modifiers = [];
      p.resolvedActions = [];
      p.secondChance = null;
    }
    setAnnouncement(`Match started! First to ${WINNING_SCORE} points claims victory.`);
    startNewRound();
  }

  function startNewRound() {
    for (const p of game.players) {
      collectPlayerCardsToSetAside(p);
      p.status = 'ACTIVE';
      p.roundScore = 0;
    }

    game.roundNumber += 1;
    if (game.roundNumber > 1) {
      game.dealerIndex = (game.dealerIndex + 1) % game.players.length;
    }
    game.roundSummary = null;
    game.pendingChoice = null;
    game.executionStack = [];

    const dealOrder = [];
    for (let offset = 1; offset <= game.players.length; offset++) {
      const idx = (game.dealerIndex + offset) % game.players.length;
      dealOrder.push(game.players[idx].id);
    }

    game.turnIndex = (game.dealerIndex + 1) % game.players.length;
    setAnnouncement(`Round ${game.roundNumber} begins! Dealing initial cards...`);

    game.executionStack.push({
      type: 'INITIAL_DEAL',
      queue: dealOrder
    });

    processExecutionStack();
  }

  function flipCardForPlayer(recipientPlayer, context = {}) {
    if (recipientPlayer.status !== 'ACTIVE') return false;

    const card = drawOneCard();

    if (card.category === 'NUMBER') {
      const duplicate = recipientPlayer.numbers.some(c => c.value === card.value);

      if (duplicate) {
        if (recipientPlayer.secondChance) {
          const usedShield = recipientPlayer.secondChance;
          recipientPlayer.secondChance = null;
          game.setAsidePile.push(usedShield, card);
          setAnnouncement(`${recipientPlayer.name} flipped duplicate [${card.label}], but discarded SECOND CHANCE to survive!`);
          return false;
        } else {
          recipientPlayer.numbers.push(card);
          recipientPlayer.status = 'BUSTED';
          recipientPlayer.roundScore = 0;
          setAnnouncement(`💥 BUST! ${recipientPlayer.name} flipped duplicate [${card.label}] and is out of the round with 0 pts!`);
          if (context.flipThreeTask) {
            context.flipThreeTask.remaining = 0;
            context.flipThreeTask.queuedActions = [];
          }
          return false;
        }
      } else {
        recipientPlayer.numbers.push(card);
        recipientPlayer.roundScore = calculatePlayerRoundScore(recipientPlayer);
        setAnnouncement(`${recipientPlayer.name} flipped [${card.label}] (${recipientPlayer.numbers.length}/7 unique numbers, ${recipientPlayer.roundScore} pts).`);

        if (recipientPlayer.numbers.length >= 7) {
          setAnnouncement(`🎉 FLIP 7!! ${recipientPlayer.name} collected 7 unique numbers (+15 bonus) and ended the round!`);
          endRound(`FLIP 7 achieved by ${recipientPlayer.name}!`);
          return true;
        }
        return false;
      }
    }

    if (card.category === 'MODIFIER') {
      recipientPlayer.modifiers.push(card);
      recipientPlayer.roundScore = calculatePlayerRoundScore(recipientPlayer);
      setAnnouncement(`${recipientPlayer.name} flipped Modifier [${card.label}] (now at ${recipientPlayer.roundScore} pts).`);
      return false;
    }

    if (card.category === 'ACTION') {
      if (card.actionType === 'SECOND_CHANCE') {
        if (!recipientPlayer.secondChance) {
          recipientPlayer.secondChance = card;
          setAnnouncement(`${recipientPlayer.name} flipped [Second Chance] and holds it as a bust shield!`);
          return false;
        } else {
          const eligibleOthers = activePlayersInRound().filter(
            p => p.id !== recipientPlayer.id && !p.secondChance
          );
          if (eligibleOthers.length === 0) {
            game.setAsidePile.push(card);
            setAnnouncement(`${recipientPlayer.name} flipped duplicate [Second Chance], but no other active player can take it.`);
            return false;
          } else if (eligibleOthers.length === 1) {
            eligibleOthers[0].secondChance = card;
            setAnnouncement(`${recipientPlayer.name} gifted [Second Chance] to ${eligibleOthers[0].name}.`);
            return false;
          } else {
            game.stage = 'AWAIT_TARGET';
            game.pendingChoice = {
              chooserId: recipientPlayer.id,
              actionType: 'SECOND_CHANCE_GIFT',
              card,
              validTargetIds: eligibleOthers.map(p => p.id),
              reason: 'You already hold a Second Chance! Choose an active player to receive this shield.'
            };
            setAnnouncement(`${recipientPlayer.name} flipped a second [Second Chance] and must choose a recipient.`);
            return false;
          }
        }
      }

      if (context.insideFlipThree && context.flipThreeTask) {
        context.flipThreeTask.queuedActions.push(card);
        setAnnouncement(`${recipientPlayer.name} flipped [${card.label}] during Flip Three! Queued until flips finish.`);
        return false;
      }

      promptOrAutoResolveAction(recipientPlayer, card);
      return false;
    }

    return false;
  }

  function promptOrAutoResolveAction(actingPlayer, card) {
    const actives = activePlayersInRound();
    if (actives.length === 0) {
      game.setAsidePile.push(card);
      return;
    }

    if (actives.length === 1) {
      const soleTarget = actives[0];
      setAnnouncement(`${actingPlayer.name} drew [${card.label}] — targets ${soleTarget.name} automatically.`);
      applyActionToTarget(actingPlayer, soleTarget, card);
      return;
    }

    game.stage = 'AWAIT_TARGET';
    game.pendingChoice = {
      chooserId: actingPlayer.id,
      actionType: card.actionType,
      card,
      validTargetIds: actives.map(p => p.id),
      reason:
        card.actionType === 'FREEZE'
          ? 'Choose an active player (including yourself) to FREEZE (banks points and stays).'
          : 'Choose an active player (including yourself) to FLIP THREE cards one by one!'
    };
    setAnnouncement(`${actingPlayer.name} flipped [${card.label}]! Selecting target...`);
  }

  function applyActionToTarget(actingPlayer, targetPlayer, card) {
    targetPlayer.resolvedActions.push(card);

    if (card.actionType === 'FREEZE') {
      targetPlayer.roundScore = calculatePlayerRoundScore(targetPlayer);
      targetPlayer.status = 'STAYED';
      setAnnouncement(`❄️ ${actingPlayer.name} froze ${targetPlayer.name}! ${targetPlayer.name} banks ${targetPlayer.roundScore} pts.`);
      return;
    }

    if (card.actionType === 'FLIP_THREE') {
      setAnnouncement(`🎲 ${actingPlayer.name} targeted ${targetPlayer.name} with [Flip Three]!`);
      game.executionStack.push({
        type: 'FLIP_THREE',
        targetId: targetPlayer.id,
        remaining: 3,
        queuedActions: []
      });
    }
  }

  function processExecutionStack() {
    while (game.executionStack.length > 0) {
      if (game.stage === 'AWAIT_TARGET' || game.stage === 'ROUND_OVER' || game.stage === 'GAME_OVER') {
        broadcastState();
        return;
      }

      const topTask = game.executionStack[game.executionStack.length - 1];

      if (topTask.type === 'INITIAL_DEAL') {
        if (topTask.queue.length === 0) {
          game.executionStack.pop();
          continue;
        }
        const nextPlayerId = topTask.queue.shift();
        const player = game.players.find(p => p.id === nextPlayerId);
        if (!player || player.status !== 'ACTIVE') continue;

        const ended = flipCardForPlayer(player, { insideFlipThree: false });
        if (ended) return;
        continue;
      }

      if (topTask.type === 'FLIP_THREE') {
        const target = game.players.find(p => p.id === topTask.targetId);
        if (!target || target.status !== 'ACTIVE' || topTask.remaining <= 0) {
          game.executionStack.pop();
          if (target && topTask.queuedActions && topTask.queuedActions.length > 0) {
            for (let i = topTask.queuedActions.length - 1; i >= 0; i--) {
              game.executionStack.push({
                type: 'QUEUED_ACTION',
                actorId: target.id,
                card: topTask.queuedActions[i]
              });
            }
          }
          continue;
        }

        topTask.remaining -= 1;
        const flipNumber = 3 - topTask.remaining;
        setAnnouncement(`Flip Three (${flipNumber}/3) for ${target.name}...`);
        const ended = flipCardForPlayer(target, {
          insideFlipThree: true,
          flipThreeTask: topTask
        });
        if (ended) return;
        continue;
      }

      if (topTask.type === 'QUEUED_ACTION') {
        game.executionStack.pop();
        const actor = game.players.find(p => p.id === topTask.actorId);
        if (!actor) continue;
        promptOrAutoResolveAction(actor, topTask.card);
        continue;
      }
    }

    const actives = activePlayersInRound();
    if (actives.length === 0) {
      endRound('All players have either Stayed or Busted.');
      return;
    }

    if (game.turnIndex >= game.players.length) game.turnIndex = 0;
    while (game.players[game.turnIndex].status !== 'ACTIVE') {
      game.turnIndex = (game.turnIndex + 1) % game.players.length;
    }

    game.stage = 'PLAYER_TURN';
    broadcastState();
  }

  function advanceToNextActivePlayer() {
    const actives = activePlayersInRound();
    if (actives.length === 0) {
      endRound('All players have either Stayed or Busted.');
      return;
    }
    game.turnIndex = (game.turnIndex + 1) % game.players.length;
    while (game.players[game.turnIndex].status !== 'ACTIVE') {
      game.turnIndex = (game.turnIndex + 1) % game.players.length;
    }
    processExecutionStack();
  }

  function endRound(reasonText) {
    game.executionStack = [];
    game.pendingChoice = null;

    const roundBreakdown = [];
    for (const p of game.players) {
      if (p.status === 'BUSTED') {
        p.roundScore = 0;
      } else {
        p.roundScore = calculatePlayerRoundScore(p);
        p.totalScore += p.roundScore;
      }
      roundBreakdown.push({
        id: p.id,
        name: p.name,
        pfp: p.pfp,
        status: p.status,
        roundScore: p.roundScore,
        totalScore: p.totalScore
      });
    }

    setAnnouncement(`Round ${game.roundNumber} Over — ${reasonText}`);

    const contenders = game.players.filter(p => p.totalScore >= WINNING_SCORE);
    let winner = null;
    if (contenders.length > 0) {
      const maxScore = Math.max(...contenders.map(p => p.totalScore));
      const topTied = contenders.filter(p => p.totalScore === maxScore);
      if (topTied.length === 1) {
        winner = topTied[0];
      } else {
        setAnnouncement(`Tie at ${maxScore} points! Playing overtime round!`);
      }
    }

    if (winner) {
      game.stage = 'GAME_OVER';
      setAnnouncement(`🏆 CHAMPION: ${winner.name} wins the match with ${winner.totalScore} points!`);
    } else {
      game.stage = 'ROUND_OVER';
    }

    game.roundSummary = {
      reason: reasonText,
      winnerId: winner ? winner.id : null,
      breakdown: roundBreakdown
    };

    broadcastState();
  }

  function handlePlayerHit(player) {
    if (game.stage !== 'PLAYER_TURN') return;
    const current = game.players[game.turnIndex];
    if (!current || current.id !== player.id || player.status !== 'ACTIVE') return;

    const ended = flipCardForPlayer(player, { insideFlipThree: false });
    if (ended) return;

    if (game.stage === 'AWAIT_TARGET') {
      game.pendingChoice.advanceTurnAfter = true;
      broadcastState();
      return;
    }

    if (game.executionStack.length > 0) {
      game.executionStack.unshift({ type: 'ADVANCE_TURN_MARKER' });
      runStackWithTurnAdvance();
      return;
    }

    advanceToNextActivePlayer();
  }

  function runStackWithTurnAdvance() {
    game.executionStack = game.executionStack.filter(t => t.type !== 'ADVANCE_TURN_MARKER');
    processExecutionStack();
    if (game.stage === 'PLAYER_TURN') {
      advanceToNextActivePlayer();
    }
  }

  function handlePlayerStay(player) {
    if (game.stage !== 'PLAYER_TURN') return;
    const current = game.players[game.turnIndex];
    if (!current || current.id !== player.id || player.status !== 'ACTIVE') return;

    if (!hasAnyTableauCards(player)) return;

    player.roundScore = calculatePlayerRoundScore(player);
    player.status = 'STAYED';
    setAnnouncement(`${player.name} STAYED and banked ${player.roundScore} points.`);
    advanceToNextActivePlayer();
  }

  function handleTargetSelection(player, targetId) {
    if (game.stage !== 'AWAIT_TARGET' || !game.pendingChoice) return;
    if (game.pendingChoice.chooserId !== player.id) return;
    if (!game.pendingChoice.validTargetIds.includes(targetId)) return;

    const target = game.players.find(p => p.id === targetId);
    if (!target) return;

    const choice = game.pendingChoice;
    game.pendingChoice = null;
    game.stage = 'PLAYER_TURN';

    if (choice.actionType === 'SECOND_CHANCE_GIFT') {
      target.secondChance = choice.card;
      setAnnouncement(`${player.name} gave their extra [Second Chance] to ${target.name}.`);
    } else {
      applyActionToTarget(player, target, choice.card);
    }

    const shouldAdvance = Boolean(choice.advanceTurnAfter);
    processExecutionStack();

    if (shouldAdvance && game.stage === 'PLAYER_TURN') {
      advanceToNextActivePlayer();
    }
  }

  function computeUnseenCounts() {
    const counts = {};
    for (let n = 0; n <= 12; n++) counts[n] = 0;
    let modifiersLeft = 0;
    let actionsLeft = 0;

    for (const c of game.drawPile) {
      if (c.category === 'NUMBER') counts[c.value] = (counts[c.value] || 0) + 1;
      else if (c.category === 'MODIFIER') modifiersLeft++;
      else if (c.category === 'ACTION') actionsLeft++;
    }

    return {
      totalDrawPile: game.drawPile.length,
      totalSetAside: game.setAsidePile.length,
      numberCounts: counts,
      modifiersLeft,
      actionsLeft
    };
  }

  function sanitizeStateFor(viewerToken) {
    const viewer = game.players.find(p => p.token === viewerToken);
    const shoeStats = computeUnseenCounts();

    return {
      stage: game.stage,
      roundNumber: game.roundNumber,
      winningScore: WINNING_SCORE,
      minPlayers: MIN_PLAYERS,
      maxPlayers: MAX_PLAYERS,
      dealerId: game.players[game.dealerIndex]?.id || null,
      turnPlayerId: game.players[game.turnIndex]?.id || null,
      youId: viewer ? viewer.id : null,
      lastAnnouncement: game.lastAnnouncement,
      shoeStats,
      pendingChoice: game.pendingChoice
        ? {
            chooserId: game.pendingChoice.chooserId,
            actionType: game.pendingChoice.actionType,
            cardLabel: game.pendingChoice.card.label,
            validTargetIds: game.pendingChoice.validTargetIds,
            reason: game.pendingChoice.reason
          }
        : null,
      roundSummary: game.roundSummary,
      players: game.players.map((p, idx) => {
        const heldValues = new Set(p.numbers.map(c => c.value));
        let duplicateCardsInShoe = 0;
        for (const val of heldValues) {
          duplicateCardsInShoe += shoeStats.numberCounts[val] || 0;
        }
        const rawBustPct =
          shoeStats.totalDrawPile > 0
            ? Math.round((duplicateCardsInShoe / shoeStats.totalDrawPile) * 100)
            : 0;

        return {
          id: p.id,
          seat: idx + 1,
          name: p.name,
          pfp: p.pfp,
          connected: p.connected,
          status: p.status,
          totalScore: p.totalScore,
          roundScore: calculatePlayerRoundScore(p),
          canStay: hasAnyTableauCards(p),
          numbers: p.numbers,
          modifiers: p.modifiers,
          resolvedActions: p.resolvedActions,
          secondChance: p.secondChance,
          bustRiskPct: p.secondChance ? 0 : rawBustPct,
          rawDuplicateOddsPct: rawBustPct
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

  function removePlayerByIndex(idx, kickerName = 'Admin') {
    if (idx < 0 || idx >= game.players.length) return false;
    const removed = game.players[idx];
    const tTimer = lobbyCleanupTimers.get(removed.token);
    if (tTimer) {
      clearTimeout(tTimer);
      lobbyCleanupTimers.delete(removed.token);
    }

    const socks = clientsByToken.get(removed.token);
    if (socks) {
      clientsByToken.delete(removed.token);
      const kickMsg = JSON.stringify({ type: 'KICKED', by: kickerName });
      for (const s of socks) {
        try {
          if (s.readyState === 1) s.send(kickMsg);
          s.close();
        } catch {}
      }
    }

    const prevTurnPlayerId = game.players[game.turnIndex]?.id || null;
    const prevDealerId = game.players[game.dealerIndex]?.id || null;
    const wasTheirTurn = prevTurnPlayerId === removed.id;

    if (game.stage !== 'LOBBY') {
      collectPlayerCardsToSetAside(removed);
    }
    game.players.splice(idx, 1);
    setAnnouncement(`${removed.name} was removed from the table.`);

    if (game.stage !== 'LOBBY' && game.players.length < MIN_PLAYERS) {
      resetToLobby();
      scheduleEmptyCheck();
      broadcastState();
      return true;
    }

    if (game.stage !== 'LOBBY') {
      const newDealerIdx = game.players.findIndex(p => p.id === prevDealerId);
      game.dealerIndex = newDealerIdx >= 0 ? newDealerIdx : 0;

      if (!wasTheirTurn) {
        const newTurnIdx = game.players.findIndex(p => p.id === prevTurnPlayerId);
        game.turnIndex = newTurnIdx >= 0 ? newTurnIdx : 0;
      } else {
        game.turnIndex = idx >= game.players.length ? 0 : idx;
      }

      if (game.stage === 'AWAIT_TARGET' && game.pendingChoice) {
        if (game.pendingChoice.chooserId === removed.id) {
          if (game.pendingChoice.card) game.setAsidePile.push(game.pendingChoice.card);
          const shouldAdv = Boolean(game.pendingChoice.advanceTurnAfter);
          game.pendingChoice = null;
          game.stage = 'PLAYER_TURN';
          processExecutionStack();
          if (shouldAdv && !wasTheirTurn && game.stage === 'PLAYER_TURN') {
            advanceToNextActivePlayer();
          }
          scheduleEmptyCheck();
          return true;
        } else {
          game.pendingChoice.validTargetIds = game.pendingChoice.validTargetIds.filter(id => id !== removed.id);
          if (game.pendingChoice.validTargetIds.length === 0) {
            if (game.pendingChoice.card) game.setAsidePile.push(game.pendingChoice.card);
            game.pendingChoice = null;
            game.stage = 'PLAYER_TURN';
            processExecutionStack();
            scheduleEmptyCheck();
            return true;
          }
        }
      } else if (game.stage === 'PLAYER_TURN') {
        processExecutionStack();
        scheduleEmptyCheck();
        return true;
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
    if (name && String(name).trim()) p.name = String(name).trim().slice(0, 20);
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
          : `In Match · Round ${game.roundNumber}`);

    return {
      gameId: 'flip-7',
      title: 'Flip 7',
      path: '/flip-7',
      minPlayers: MIN_PLAYERS,
      maxPlayers: MAX_PLAYERS,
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
          if (msg.name && String(msg.name).trim()) {
            player.name = String(msg.name).trim().slice(0, 20);
          }
          if (msg.pfp) {
            player.pfp = sanitizePfp(msg.pfp);
          }
        } else if (game.stage === 'LOBBY' && game.players.length < MAX_PLAYERS) {
          const seatNum = game.players.length + 1;
          const cleanName =
            msg.name && String(msg.name).trim()
              ? String(msg.name).trim().slice(0, 20)
              : `Player ${seatNum}`;
          player = {
            token,
            id: `p_${crypto.randomBytes(4).toString('hex')}`,
            name: cleanName,
            pfp: sanitizePfp(msg.pfp),
            connected: true,
            status: 'ACTIVE',
            totalScore: 0,
            roundScore: 0,
            numbers: [],
            modifiers: [],
            resolvedActions: [],
            secondChance: null
          };
          game.players.push(player);
          setAnnouncement(`${player.name} joined Seat ${seatNum}.`);
        }

        broadcastState();
        return;
      }

      if (!boundToken) return;
      const player = game.players.find(p => p.token === boundToken);
      if (!player) return;

      switch (msg.type) {
        case 'SET_NAME':
        case 'SET_PROFILE': {
          const newName = String(msg.name || '').trim().slice(0, 20);
          if (newName) player.name = newName;
          if (msg.pfp) player.pfp = sanitizePfp(msg.pfp);
          broadcastState();
          break;
        }

        case 'KICK': {
          const targetId = msg.targetPlayerId || msg.targetId;
          if (!targetId || targetId === player.id) break;
          const idx = game.players.findIndex(p => p.id === targetId);
          if (idx !== -1) {
            removePlayerByIndex(idx, player.name);
          }
          break;
        }

        case 'START_MATCH': {
          if ((game.stage === 'LOBBY' || game.stage === 'GAME_OVER') && game.players.length >= MIN_PLAYERS && game.players.length <= MAX_PLAYERS) {
            startNewMatch();
          }
          break;
        }

        case 'RESET_MATCH': {
          if (game.players.length >= MIN_PLAYERS && game.players.length <= MAX_PLAYERS) {
            startNewMatch();
          } else {
            resetToLobby();
            broadcastState();
          }
          break;
        }

        case 'NEXT_ROUND': {
          if (game.stage === 'ROUND_OVER') {
            startNewRound();
          }
          break;
        }

        case 'RETURN_LOBBY': {
          resetToLobby();
          setAnnouncement('Returned to table lobby.');
          broadcastState();
          break;
        }

        case 'HIT': {
          handlePlayerHit(player);
          break;
        }

        case 'STAY': {
          handlePlayerStay(player);
          break;
        }

        case 'SELECT_TARGET': {
          handleTargetSelection(player, String(msg.targetId || ''));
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
          const player = game.players.find(p => p.token === boundToken);
          if (player) {
            player.connected = false;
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
  const room = createFlip7Room();
  const server = http.createServer((req, res) => {
    room.serveHtml(req, res);
  });
  server.on('upgrade', (req, socket, head) => {
    room.wss.handleUpgrade(req, socket, head, (ws) => {
      room.wss.emit('connection', ws, req);
    });
  });
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Flip 7 Server running at http://localhost:${PORT}`);
  });
}

module.exports = { createFlip7Room };
