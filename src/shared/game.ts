import { addChips, chipValue, clean, greedy, hasChips, makeChange, money, pay, splitBuyIn, subChips, type Chips } from './chips';
import type { Action, GameState, Hand, Player, Pot, Settings, Street } from './types';

export class GameError extends Error {}

const fail = (message: string): never => {
  throw new GameError(message);
};

export const CHIP_COLORS = ['#f2f2f2', '#d63a3a', '#2f6fd6', '#2e9e5b', '#222222', '#8e44ad', '#e08a1e', '#e75480'];

export const DEFAULT_SETTINGS: Settings = {
  mode: 'strict',
  denoms: [
    { value: 50, color: CHIP_COLORS[0] },
    { value: 100, color: CHIP_COLORS[1] },
  ],
  defaultBuyIn: 2000,
  smallBlind: 50,
  bigBlind: 100,
};

/** Trim, collapse repeated spaces and cap the length of a display name. */
const cleanName = (name: unknown) => String(name ?? '').trim().replace(/\s+/g, ' ').slice(0, 16).trim();

/** Two players may not share a name: results and payments are written by name. */
const nameTaken = (s: GameState, name: string, exceptId?: string) =>
  s.players.some((p) => p.id !== exceptId && p.name.toLowerCase() === name.toLowerCase());

const newPlayer = (id: string, name: string, status: Player['status']): Player => ({
  id,
  name: cleanName(name) || 'Player',
  chips: {},
  buyIn: 0,
  planned: null,
  status,
  rebuyRequest: null,
});

export function createGame(code: string, hostId: string, hostName: string): GameState {
  return {
    code,
    hostId,
    phase: 'lobby',
    settings: structuredClone(DEFAULT_SETTINGS),
    players: [newPlayer(hostId, hostName, 'active')],
    hand: null,
    dealerId: null,
    handCount: 0,
    log: [],
  };
}

export function joinGame(state: GameState, id: string, name: string): GameState {
  const s = structuredClone(state);
  const existing = s.players.find((p) => p.id === id);
  if (existing) return s;
  if (s.phase === 'ended') fail('This game has ended');
  if (s.settings.locked) fail('The host has locked this game to new players');
  if (s.players.length >= 12) fail('Game is full');
  const wanted = cleanName(name) || 'Player';
  if (nameTaken(s, wanted)) fail(`Someone called "${wanted}" is already in this game. Pick a different name.`);
  const p = newPlayer(id, name, s.phase === 'lobby' ? 'active' : 'waiting');
  s.players.push(p);
  log(s, `${p.name} joined`);
  return s;
}

/* ---------- helpers ---------- */

const denomsOf = (s: GameState) => s.settings.denoms.map((d) => d.value);
const unitOf = (s: GameState) => Math.min(...denomsOf(s));
const stackOf = (p: Player) => chipValue(p.chips);
const nameOf = (s: GameState, id: string) => s.players.find((p) => p.id === id)?.name ?? '?';
const names = (s: GameState, ids: string[]) => ids.map((id) => nameOf(s, id)).join(' & ');

function log(s: GameState, text: string) {
  s.log.push(text);
  s.logSeq = (s.logSeq ?? 0) + 1;
  if (s.log.length > 40) s.log.shift();
}

function getPlayer(s: GameState, id: string): Player {
  return s.players.find((p) => p.id === id) ?? fail('Player not found');
}

export function validateSettings(st: Settings) {
  if (st.mode !== 'strict' && st.mode !== 'free') fail('Invalid mode');
  const vals = st.denoms.map((d) => d.value);
  if (vals.length < 1 || vals.length > 8) fail('Use 1 to 8 chip denominations');
  if (vals.some((v) => !Number.isInteger(v) || v <= 0)) fail('Chip values must be positive');
  if (new Set(vals).size !== vals.length) fail('Chip values must be different');
  const unit = Math.min(...vals);
  if (vals.some((v) => v % unit !== 0)) fail(`Every chip must be a multiple of the smallest (${money(unit)})`);
  for (const [label, v] of [
    ['Buy-in', st.defaultBuyIn],
    ['Small blind', st.smallBlind],
    ['Big blind', st.bigBlind],
  ] as const) {
    if (!Number.isInteger(v) || v <= 0 || v % unit !== 0) fail(`${label} must be a multiple of ${money(unit)}`);
  }
  if (st.bigBlind < st.smallBlind) fail('Big blind must be at least the small blind');
  if (st.defaultBuyIn > 100_000_00) fail('Buy-in too large');
  const every = st.blindUpEvery ?? 0;
  if (!Number.isInteger(every) || every < 0 || every > 500) fail('Blinds can go up every 1 to 500 hands, or 0 for never');
  if (st.locked !== undefined && typeof st.locked !== 'boolean') fail('Invalid lock setting');
  if (st.bigBlind > 100_000_00) fail('Blinds too large');
}

function checkAmount(s: GameState, amount: number) {
  const unit = unitOf(s);
  if (!Number.isInteger(amount) || amount <= 0 || amount % unit !== 0 || amount > 100_000_00)
    fail(`Amount must be a multiple of ${money(unit)}`);
}

function giveBuyIn(s: GameState, p: Player, amount: number) {
  checkAmount(s, amount);
  p.chips = addChips(p.chips, splitBuyIn(amount, denomsOf(s)));
  p.buyIn += amount;
  p.status = 'active';
  p.rebuyRequest = null;
}

function validChips(s: GameState, chips: Chips): Chips {
  const ok = new Set(denomsOf(s).map(String));
  if (typeof chips !== 'object' || chips === null) fail('Invalid chips');
  for (const [d, n] of Object.entries(chips)) {
    if (!ok.has(d) || !Number.isInteger(n) || n < 0) fail('Invalid chips');
  }
  return clean(chips);
}

/** First id in `candidates` sitting after `afterId`, going round the table. */
function nextSeat(order: string[], candidates: string[], afterId: string | null): string | null {
  if (candidates.length === 0) return null;
  const start = afterId ? order.indexOf(afterId) : -1;
  for (let i = 1; i <= order.length; i++) {
    const id = order[(start + i + order.length) % order.length];
    if (candidates.includes(id)) return id;
  }
  return candidates[0];
}

const potTotal = (h: Hand) => Object.values(h.contrib).reduce((a, b) => a + b, 0);
const liveIn = (h: Hand) => h.inHand.filter((id) => !h.folded.includes(id));

function emptyHand(s: GameState, street: Street): Hand {
  s.handCount += 1;
  return {
    number: s.handCount,
    street,
    dealer: null,
    inHand: [],
    folded: [],
    allIn: [],
    contrib: {},
    streetBet: {},
    currentBet: 0,
    minRaise: 0,
    toAct: null,
    acted: [],
    potChips: {},
    pots: [],
    throws: {},
  };
}

function put(s: GameState, h: Hand, p: Player, amount: number, chips?: Chips) {
  let paid: Chips;
  if (chips && chipValue(chips) === amount && hasChips(p.chips, chips)) {
    p.chips = subChips(p.chips, chips);
    paid = chips;
  } else {
    const r = pay(p.chips, amount, denomsOf(s));
    p.chips = r.stack;
    paid = r.paid;
  }
  h.potChips = addChips(h.potChips, paid);
  h.contrib[p.id] = (h.contrib[p.id] ?? 0) + amount;
  h.streetBet[p.id] = (h.streetBet[p.id] ?? 0) + amount;
  return paid;
}

/* ---------- pots & awards ---------- */

function computePots(h: Hand): Pot[] {
  const live = liveIn(h);
  const levels = [...new Set(live.map((id) => h.contrib[id] ?? 0))].filter((l) => l > 0).sort((a, b) => a - b);
  const pots: Pot[] = [];
  let prev = 0;
  for (const level of levels) {
    const amount = Object.values(h.contrib).reduce((sum, c) => sum + Math.min(c, level) - Math.min(c, prev), 0);
    const eligible = live.filter((id) => (h.contrib[id] ?? 0) >= level);
    const last = pots[pots.length - 1];
    if (last && last.eligible.join() === eligible.join()) last.amount += amount;
    else pots.push({ amount, eligible, voters: eligible, claimants: [], confirms: [], awarded: null });
    prev = level;
  }
  const leftover = potTotal(h) - pots.reduce((a, p) => a + p.amount, 0);
  if (leftover > 0 && pots.length) pots[pots.length - 1].amount += leftover;
  return pots;
}

function awardPot(s: GameState, h: Hand, pot: Pot, winnersIn: string[]) {
  const winners = s.players.map((p) => p.id).filter((id) => winnersIn.includes(id));
  const denoms = denomsOf(s);
  const unit = unitOf(s);
  pot.awarded = winners;
  if (winners.length === 1 && pot.amount === chipValue(h.potChips)) {
    const w = getPlayer(s, winners[0]);
    w.chips = addChips(w.chips, h.potChips);
    h.potChips = {};
  } else {
    const base = Math.floor(pot.amount / winners.length / unit) * unit;
    let extra = (pot.amount - base * winners.length) / unit;
    for (const id of winners) {
      const share = base + (extra-- > 0 ? unit : 0);
      const w = getPlayer(s, id);
      w.chips = addChips(w.chips, greedy(share, denoms));
    }
    h.potChips = greedy(chipValue(h.potChips) - pot.amount, denoms);
  }
  log(s, `${names(s, winners)} ${winners.length > 1 ? 'split' : 'wins'} ${money(pot.amount)}`);
}

function settle(s: GameState, h: Hand) {
  for (const pot of h.pots) {
    if (pot.awarded || pot.claimants.length === 0) continue;
    const needed = pot.voters.filter((id) => !pot.claimants.includes(id));
    if (needed.length === 0 || needed.every((id) => pot.confirms.includes(id))) {
      awardPot(s, h, pot, pot.claimants);
    }
  }
  if (h.pots.length > 0 && h.pots.every((p) => p.awarded)) {
    s.hand = s.settings.mode === 'free' ? emptyHand(s, 'open') : null;
  }
}

/* ---------- strict mode flow ---------- */

function raiseBlinds(s: GameState) {
  s.settings.smallBlind *= 2;
  s.settings.bigBlind *= 2;
  log(s, `Blinds go up to ${money(s.settings.smallBlind)}/${money(s.settings.bigBlind)}`);
}

function deal(s: GameState) {
  const seated = s.players.filter((p) => p.status === 'active' && !p.sittingOut && stackOf(p) > 0).map((p) => p.id);
  if (seated.length < 2) fail('Need at least 2 players with chips who are not sitting out');
  const every = s.settings.blindUpEvery ?? 0;
  if (every > 0 && s.handCount > 0 && s.handCount % every === 0) raiseBlinds(s);
  const h = emptyHand(s, 'preflop');
  const table = s.players.map((p) => p.id);
  const dealer = nextSeat(table, seated, s.dealerId)!;
  s.dealerId = dealer;
  h.dealer = dealer;
  h.inHand = s.players.map((p) => p.id).filter((id) => seated.includes(id));
  const sb = seated.length === 2 ? dealer : nextSeat(table, seated, dealer)!;
  const bb = nextSeat(table, seated, sb)!;
  h.sb = sb;
  h.bb = bb;
  for (const [id, blind] of [
    [sb, s.settings.smallBlind],
    [bb, s.settings.bigBlind],
  ] as const) {
    const p = getPlayer(s, id);
    put(s, h, p, Math.min(blind, stackOf(p)));
    if (stackOf(p) === 0) h.allIn.push(id);
  }
  h.currentBet = s.settings.bigBlind;
  h.minRaise = s.settings.bigBlind;
  h.raiseBase = s.settings.bigBlind;
  h.noRaise = [];
  s.hand = h;
  log(s, `Hand ${h.number}: ${nameOf(s, dealer)} deals, blinds ${money(s.settings.smallBlind)}/${money(s.settings.bigBlind)}`);
  advance(s, h, bb);
}

function advance(s: GameState, h: Hand, lastId: string) {
  const live = liveIn(h);
  if (live.length === 1) {
    h.toAct = null;
    h.street = 'showdown';
    h.pots = [{ amount: potTotal(h), eligible: live, voters: live, claimants: [], confirms: [], awarded: null }];
    awardPot(s, h, h.pots[0], live);
    settle(s, h);
    return;
  }
  const canAct = live.filter((id) => !h.allIn.includes(id));
  const pending = canAct.filter((id) => !h.acted.includes(id) || (h.streetBet[id] ?? 0) < h.currentBet);
  // Nobody left to bet against: skip the remaining betting.
  const noContest = canAct.length === 1 && (h.streetBet[canAct[0]] ?? 0) >= h.currentBet;
  if (pending.length > 0 && !noContest) {
    h.toAct = nextSeat(h.inHand, pending, lastId);
    return;
  }
  const order: Street[] = ['preflop', 'flop', 'turn', 'river'];
  while (h.street !== 'river') {
    h.street = order[order.indexOf(h.street) + 1];
    h.streetBet = {};
    h.raiseBase = 0;
    h.noRaise = [];
    h.currentBet = 0;
    h.minRaise = s.settings.bigBlind;
    h.acted = [];
    if (canAct.length >= 2) {
      h.toAct = nextSeat(h.inHand, canAct, h.dealer);
      log(s, `— ${h.street[0].toUpperCase()}${h.street.slice(1)} —`);
      return;
    }
  }
  h.street = 'showdown';
  h.toAct = null;
  h.pots = computePots(h);
  log(s, '— Showdown —');
  for (const pot of h.pots) if (pot.eligible.length === 1) awardPot(s, h, pot, pot.eligible);
  settle(s, h);
}

function strictBet(s: GameState, h: Hand, p: Player, amount: number, chips?: Chips) {
  if (h.toAct !== p.id) fail('Not your turn');
  const stack = stackOf(p);
  const mine = h.streetBet[p.id] ?? 0;
  const toCall = h.currentBet - mine;
  if (amount > stack) fail('Not enough chips');
  if (amount > toCall && (h.noRaise ?? []).includes(p.id)) fail('The all-in was not a full raise, so you can only call or fold');
  const allIn = amount === stack;
  if (!allIn) {
    if (amount < toCall) fail(`${money(toCall)} to call`);
    if (amount > toCall && mine + amount - h.currentBet < h.minRaise)
      fail(`Minimum ${h.currentBet === 0 ? 'bet is' : 'raise is to'} ${money(h.currentBet + h.minRaise)}`);
  }
  if (amount > 0) put(s, h, p, amount, chips);
  const total = mine + amount;
  const verb =
    amount === 0 ? 'checks' : allIn ? `is all-in for ${money(amount)}` : total === h.currentBet ? `calls ${money(amount)}` : h.currentBet === 0 ? `bets ${money(amount)}` : `raises to ${money(total)}`;
  log(s, `${p.name} ${verb}`);
  if (total > h.currentBet) {
    const inc = total - h.currentBet;
    if (inc >= h.minRaise || total - (h.raiseBase ?? 0) >= h.minRaise) {
      // A full raise (or short all-ins that add up to one) reopens the betting for everyone.
      if (inc >= h.minRaise) h.minRaise = inc;
      h.raiseBase = total;
      h.noRaise = [];
    } else {
      // A short all-in: players who already acted must still match it, but may not raise again.
      h.noRaise = [...new Set([...(h.noRaise ?? []), ...h.acted])];
    }
    h.currentBet = total;
    h.acted = [p.id];
  } else {
    h.acted.push(p.id);
  }
  if (allIn) h.allIn.push(p.id);
  advance(s, h, p.id);
}

/* ---------- free mode ---------- */

function syncFreePot(s: GameState, h: Hand) {
  const amount = potTotal(h);
  const seated = s.players.filter((p) => p.status === 'active').map((p) => p.id);
  const contributors = Object.keys(h.contrib).filter((id) => h.contrib[id] > 0);
  h.pots = amount === 0 ? [] : [{ amount, eligible: seated, voters: contributors, claimants: [], confirms: [], awarded: null }];
}

/* ---------- reducer ---------- */

const inLiveHand = (s: GameState, id: string) => {
  const h = s.hand;
  if (!h) return false;
  return h.street === 'open' ? (h.contrib[id] ?? 0) > 0 : h.inHand.includes(id) && !h.folded.includes(id);
};

const handBusy = (s: GameState) => !!s.hand && potTotal(s.hand) > 0;

/** Facts only the server knows. */
export interface ReduceContext {
  /** The host has been disconnected long enough for someone else to take over. */
  hostAway?: boolean;
}

export function reduce(state: GameState, actorId: string, action: Action, ctx: ReduceContext = {}): GameState {
  const s = structuredClone(state);
  const actor = getPlayer(s, actorId);
  const isHost = s.hostId === actorId;
  const hostOnly = () => isHost || fail('Only the host can do that');
  const playing = () => s.phase === 'playing' || fail('Game is not running');

  switch (action.type) {
    case 'updateSettings': {
      hostOnly();
      if (s.phase === 'ended') fail('Game has ended');
      const next = { ...s.settings, ...action.settings };
      if (s.phase === 'playing') {
        next.denoms = s.settings.denoms; // chips are locked once the game starts
        if (next.mode !== s.settings.mode) {
          if (handBusy(s)) fail('Finish the current hand first');
          s.hand = null;
          if (next.mode === 'free') {
            s.settings = next;
            s.hand = emptyHand(s, 'open');
          }
          log(s, `Mode: ${next.mode === 'free' ? 'free-form' : 'turn order'}`);
        }
      }
      validateSettings(next);
      s.settings = next;
      break;
    }
    case 'setPlanned': {
      hostOnly();
      if (s.phase !== 'lobby') fail('Game already started');
      if (action.amount !== null) checkAmount(s, action.amount);
      getPlayer(s, action.playerId).planned = action.amount;
      break;
    }
    case 'kick': {
      hostOnly();
      if (action.playerId === s.hostId) fail('Host cannot be removed');
      const target = getPlayer(s, action.playerId);
      // Once play has started only newcomers who were never given chips can be removed.
      if (s.phase !== 'lobby' && !(target.status === 'waiting' && target.buyIn === 0)) fail('Cash this player out instead');
      s.players = s.players.filter((p) => p.id !== target.id);
      if (s.hand?.street === 'open') syncFreePot(s, s.hand);
      log(s, `${target.name} was removed`);
      break;
    }
    case 'setHost': {
      hostOnly();
      const target = getPlayer(s, action.playerId);
      s.hostId = target.id;
      log(s, `${target.name} is now the host`);
      break;
    }
    case 'claimHost': {
      if (isHost) break;
      if (!ctx.hostAway) fail('The host is still connected or only just dropped. Try again in a moment');
      if (actor.status === 'waiting') fail('Only seated players can take over');
      s.hostId = actor.id;
      log(s, `${actor.name} took over as host`);
      break;
    }
    case 'transfer': {
      hostOnly();
      playing();
      const from = getPlayer(s, action.from);
      const to = getPlayer(s, action.to);
      if (from.id === to.id) fail('Pick two different players');
      checkAmount(s, action.amount);
      if (action.amount > stackOf(from)) fail(`${from.name} only has ${money(stackOf(from))}`);
      if (s.settings.mode === 'strict' && (inLiveHand(s, from.id) || inLiveHand(s, to.id))) fail('Wait until the hand ends');
      from.chips = pay(from.chips, action.amount, denomsOf(s)).stack;
      to.chips = addChips(to.chips, greedy(action.amount, denomsOf(s)));
      if (to.status === 'waiting') to.status = 'active';
      log(s, `Host moved ${money(action.amount)} from ${from.name} to ${to.name}`);
      break;
    }
    case 'blindsUp': {
      hostOnly();
      playing();
      raiseBlinds(s);
      break;
    }
    case 'rename': {
      const name = cleanName(action.name);
      if (!name) fail('Enter a name');
      if (nameTaken(s, name, actor.id)) fail(`Someone called "${name}" is already in this game`);
      if (name !== actor.name) {
        log(s, `${actor.name} is now ${name}`);
        actor.name = name;
      }
      break;
    }
    case 'sitOut': {
      playing();
      actor.sittingOut = !!action.out;
      log(s, `${actor.name} ${actor.sittingOut ? 'is sitting out' : 'is back'}`);
      break;
    }
    case 'moveSeat': {
      hostOnly();
      if (s.phase === 'ended') fail('Game has ended');
      const from = s.players.findIndex((p) => p.id === action.playerId);
      if (from < 0) fail('Player not found');
      if (!Number.isInteger(action.to)) fail('Invalid seat');
      const to = Math.max(0, Math.min(s.players.length - 1, action.to));
      // A hand in progress keeps the seating it was dealt with; this takes effect at the next deal.
      const [p] = s.players.splice(from, 1);
      s.players.splice(to, 0, p);
      break;
    }
    case 'startGame': {
      hostOnly();
      if (s.phase !== 'lobby') fail('Game already started');
      if (s.players.length < 2) fail('Need at least 2 players');
      validateSettings(s.settings);
      for (const p of s.players) giveBuyIn(s, p, p.planned ?? s.settings.defaultBuyIn);
      s.phase = 'playing';
      log(s, 'Game started');
      if (s.settings.mode === 'free') s.hand = emptyHand(s, 'open');
      else deal(s);
      break;
    }
    case 'addChips': {
      hostOnly();
      playing();
      const p = getPlayer(s, action.playerId);
      if (s.settings.mode === 'strict' && inLiveHand(s, p.id)) fail('Wait until the hand ends');
      giveBuyIn(s, p, action.amount);
      if (s.hand?.street === 'open') syncFreePot(s, s.hand);
      log(s, `${p.name} buys in for ${money(action.amount)}`);
      break;
    }
    case 'requestRebuy': {
      playing();
      if (action.amount !== 0) checkAmount(s, action.amount);
      actor.rebuyRequest = action.amount || null;
      break;
    }
    case 'cashOut': {
      hostOnly();
      playing();
      const p = getPlayer(s, action.playerId);
      if (inLiveHand(s, p.id)) fail('Wait until the hand ends');
      p.status = 'out';
      log(s, `${p.name} cashes out with ${money(stackOf(p))}`);
      break;
    }
    case 'endGame': {
      hostOnly();
      playing();
      if (handBusy(s)) fail('Finish the current hand first');
      s.phase = 'ended';
      s.hand = null;
      log(s, 'Game ended');
      break;
    }
    case 'deal': {
      playing();
      if (s.settings.mode !== 'strict') fail('Not needed in free-form mode');
      if (s.hand) fail('Hand in progress');
      if (actor.status !== 'active') fail('You are not seated');
      deal(s);
      break;
    }
    case 'bet': {
      playing();
      const h = s.hand ?? fail('No hand in progress');
      if (actor.status !== 'active') fail('You are not seated');
      const chips = validChips(s, action.chips);
      if (!hasChips(actor.chips, chips)) fail('Not enough chips');
      const amount = chipValue(chips);
      if (h.street === 'open') {
        if (amount === 0) fail('Throw at least one chip');
        put(s, h, actor, amount, chips);
        (h.throws[actor.id] ??= []).push(chips);
        syncFreePot(s, h);
        log(s, `${actor.name} puts in ${money(amount)}`);
      } else {
        strictBet(s, h, actor, amount, chips);
      }
      break;
    }
    case 'call':
    case 'allIn': {
      playing();
      const h = s.hand ?? fail('No hand in progress');
      if (h.street === 'open') fail('Not available in free-form mode');
      const toCall = h.currentBet - (h.streetBet[actor.id] ?? 0);
      const stack = stackOf(actor);
      strictBet(s, h, actor, action.type === 'allIn' ? stack : Math.min(toCall, stack));
      break;
    }
    case 'fold':
    case 'forceFold': {
      playing();
      const h = s.hand ?? fail('No hand in progress');
      if (h.street === 'open' || !h.toAct) fail('Nobody to fold');
      if (action.type === 'forceFold') hostOnly();
      else if (h.toAct !== actorId) fail('Not your turn');
      const id = h.toAct!;
      h.folded.push(id);
      log(s, `${nameOf(s, id)} folds`);
      advance(s, h, id);
      break;
    }
    case 'undo': {
      playing();
      const h = s.hand;
      if (!h || h.street !== 'open') fail('Nothing to undo');
      const last = h!.throws[actorId]?.pop() ?? fail('Nothing to undo');
      const amount = chipValue(last);
      actor.chips = addChips(actor.chips, last);
      h!.potChips = subChips(h!.potChips, last);
      h!.contrib[actorId] -= amount;
      syncFreePot(s, h!);
      log(s, `${actor.name} takes back ${money(amount)}`);
      break;
    }
    case 'claim':
    case 'confirm':
    case 'dispute': {
      playing();
      const h = s.hand ?? fail('No pot to claim');
      const pot = h.pots[action.pot] ?? fail('No pot to claim');
      if (pot.awarded) fail('Pot already awarded');
      if (h.street !== 'open' && h.street !== 'showdown') fail('Hand is still being played');
      const eligible = pot.eligible.includes(actorId);
      if (action.type === 'claim') {
        if (!eligible) fail('You are not in this pot');
        const claiming = !pot.claimants.includes(actorId);
        pot.claimants = claiming ? [...pot.claimants, actorId] : pot.claimants.filter((id) => id !== actorId);
        pot.confirms = [];
        log(s, `${actor.name} ${claiming ? 'claims the pot' : 'withdraws the claim'}`);
      } else if (action.type === 'confirm') {
        if (pot.claimants.length === 0) fail('Nobody has claimed this pot');
        if (pot.claimants.includes(actorId)) fail('Someone else must confirm your claim');
        if (isHost) pot.confirms = [...pot.voters];
        else if (!pot.voters.includes(actorId)) fail('Only players with chips in the pot can confirm');
        else if (!pot.confirms.includes(actorId)) pot.confirms.push(actorId);
      } else {
        if (!pot.voters.includes(actorId) && !eligible && !isHost) fail('Only players in the pot can dispute');
        pot.claimants = [];
        pot.confirms = [];
        log(s, `${actor.name} disputes the claim`);
      }
      settle(s, h);
      break;
    }
    default:
      fail('Unknown action');
  }
  // Keep every seated player supplied with small chips by breaking bigger ones.
  if (s.phase === 'playing') {
    const denoms = denomsOf(s);
    for (const p of s.players) if (p.status === 'active') p.chips = makeChange(p.chips, denoms);
  }
  return s;
}

/* ---------- ledger ---------- */

export interface LedgerRow {
  id: string;
  name: string;
  buyIn: number;
  stack: number;
  net: number;
}

export function ledger(s: GameState): LedgerRow[] {
  return s.players
    .filter((p) => p.buyIn > 0)
    .map((p) => {
      const stack = chipValue(p.chips) + (s.hand?.contrib[p.id] ?? 0);
      return { id: p.id, name: p.name, buyIn: p.buyIn, stack, net: stack - p.buyIn };
    });
}

/** Who pays whom to square up, in as few payments as a greedy match gives. */
export function settlements(rows: LedgerRow[]): { from: string; to: string; amount: number }[] {
  const debt = rows.filter((r) => r.net < 0).map((r) => ({ name: r.name, amt: -r.net })).sort((a, b) => b.amt - a.amt);
  const cred = rows.filter((r) => r.net > 0).map((r) => ({ name: r.name, amt: r.net })).sort((a, b) => b.amt - a.amt);
  const out: { from: string; to: string; amount: number }[] = [];
  let i = 0;
  let j = 0;
  while (i < debt.length && j < cred.length) {
    const amount = Math.min(debt[i].amt, cred[j].amt);
    out.push({ from: debt[i].name, to: cred[j].name, amount });
    debt[i].amt -= amount;
    cred[j].amt -= amount;
    if (debt[i].amt === 0) i++;
    if (cred[j].amt === 0) j++;
  }
  return out;
}

const signed = (cents: number) => (cents > 0 ? `+${money(cents)}` : money(cents));

/**
 * The final tally as plain text for a group chat: a ranked leaderboard, then
 * one line per payment. No markup, so it reads the same in WhatsApp and Telegram.
 */
export function resultsText(s: GameState): string {
  const rows = ledger(s).sort((a, b) => b.net - a.net);
  const pays = settlements(rows);
  const medals = ['🥇', '🥈', '🥉'];
  const lines = ['🃏 Poker results', '', '🏆 Leaderboard'];
  rows.forEach((r, i) => {
    // Medals are for players who finished ahead; everyone else just gets their place.
    const medal = r.net > 0 && medals[i] ? `${medals[i]} ` : '';
    lines.push(`${i + 1}. ${medal}${r.name}: ${signed(r.net)}`);
  });
  lines.push('', '💸 Who pays who');
  if (pays.length === 0) lines.push('Everyone is even. Nobody owes anything.');
  for (const p of pays) lines.push(`${p.from} pays ${p.to} ${money(p.amount)}`);
  const pot = rows.reduce((a, r) => a + r.buyIn, 0);
  lines.push('', `${rows.length} players · ${money(pot)} bought in`);
  return lines.join('\n');
}
