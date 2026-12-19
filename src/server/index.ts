import { DurableObject } from 'cloudflare:workers';
import { createGame, GameError, joinGame, reduce } from '../shared/game';
import type { ClientMsg, GameState, ServerMsg } from '../shared/types';

interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  ASSETS: Fetcher;
}

interface Attachment {
  playerId: string;
}

const CODE_RE = /^[A-Z]{4}$/;
const ROOM_TTL_MS = 3 * 24 * 60 * 60 * 1000;
/** How many actions the host can take back. */
const HISTORY_MAX = 12;
/** How long the host must be disconnected before another player can take over. */
const HOST_AWAY_MS = 20_000;
const MAX_MESSAGE_BYTES = 16 * 1024;

interface Snapshot {
  state: GameState;
  /** What the action did, for the host's undo button. */
  label: string;
}

/** One Durable Object per game room. Holds state and fans updates out over WebSockets. */
export class Room extends DurableObject<Env> {
  private state: GameState | null = null;
  private code = '';
  /** token -> playerId. Tokens stay server-side so ids can be shared safely. */
  private tokens: Record<string, string> = {};
  /** Earlier states, newest last, so the host can undo mistakes. */
  private history: Snapshot[] = [];
  /** When each player's last connection dropped (kept in memory only). */
  private offlineSince: Record<string, number> = {};
  private loaded = false;

  private async load() {
    if (this.loaded) return;
    this.state = (await this.ctx.storage.get<GameState>('state')) ?? null;
    this.tokens = (await this.ctx.storage.get<Record<string, string>>('tokens')) ?? {};
    this.history = (await this.ctx.storage.get<Snapshot[]>('history')) ?? [];
    this.loaded = true;
  }

  private async save() {
    await this.ctx.storage.put({ state: this.state, tokens: this.tokens, history: this.history });
    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
    this.state = null;
    this.tokens = {};
    this.history = [];
  }

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected websocket', { status: 426 });
    this.code = new URL(req.url).searchParams.get('code') ?? '';
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private send(ws: WebSocket, msg: ServerMsg) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* socket closing */
    }
  }

  private online(): string[] {
    const ids = this.ctx.getWebSockets().map((ws) => (ws.deserializeAttachment() as Attachment | null)?.playerId);
    return [...new Set(ids.filter(Boolean))] as string[];
  }

  private broadcast() {
    if (!this.state) return;
    const undo = this.history.length ? this.history[this.history.length - 1].label : null;
    const msg: ServerMsg = { t: 'state', state: this.state, online: this.online(), undo };
    for (const ws of this.ctx.getWebSockets()) if (ws.deserializeAttachment()) this.send(ws, msg);
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    await this.load();
    if ((typeof raw === 'string' ? raw.length : raw.byteLength) > MAX_MESSAGE_BYTES) return;
    let msg: ClientMsg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
    } catch {
      return;
    }
    try {
      if (msg.t === 'hello') {
        if (typeof msg.token !== 'string' || msg.token.length < 16) throw new GameError('Bad token');
        let id: string | undefined = this.tokens[msg.token];
        // A player the host removed is treated as a newcomer if they come back.
        if (id && this.state && !this.state.players.some((p) => p.id === id)) id = undefined;
        if (!this.state) {
          if (!msg.create) return this.send(ws, { t: 'error', message: 'Game not found', fatal: true });
          id = crypto.randomUUID();
          this.tokens[msg.token] = id;
          this.state = createGame(this.code, id, String(msg.name ?? ''));
        } else if (!id) {
          id = crypto.randomUUID();
          this.state = joinGame(this.state, id, String(msg.name ?? ''));
          this.tokens[msg.token] = id;
        }
        delete this.offlineSince[id];
        ws.serializeAttachment({ playerId: id } satisfies Attachment);
        this.send(ws, { t: 'welcome', you: id });
        await this.save();
        this.broadcast();
        return;
      }
      const att = ws.deserializeAttachment() as Attachment | null;
      if (!att || !this.state) return;
      if (!this.state.players.some((p) => p.id === att.playerId)) {
        return this.send(ws, { t: 'error', message: 'You were removed from this game', fatal: true });
      }
      if (msg.t === 'undo') {
        if (this.state.hostId !== att.playerId) throw new GameError('Only the host can undo');
        const last = this.history.pop();
        if (!last) throw new GameError('Nothing to undo');
        // The host role itself is never rolled back, or an undo could lock the new host out.
        this.state = { ...last.state, hostId: this.state.hostId, logSeq: (this.state.logSeq ?? 0) + 1 };
        this.state.log = [...last.state.log, `Host undid: ${last.label}`].slice(-40);
        await this.save();
        this.broadcast();
        return;
      }
      if (msg.t === 'action') {
        const before = this.state;
        const hostId = before.hostId;
        const away = this.offlineSince[hostId];
        const hostAway = !this.online().includes(hostId) && (away === undefined || Date.now() - away > HOST_AWAY_MS);
        const next = reduce(before, att.playerId, msg.action, { hostAway });
        // Remember the state before anything that changed the game, labelled by what happened.
        if ((next.logSeq ?? 0) !== (before.logSeq ?? 0)) {
          this.history.push({ state: before, label: next.log[next.log.length - 1] ?? msg.action.type });
          if (this.history.length > HISTORY_MAX) this.history.shift();
        }
        this.state = next;
        await this.save();
        this.broadcast();
      }
    } catch (e) {
      const fatal = msg.t === 'hello';
      const message = e instanceof GameError ? e.message : 'Something went wrong';
      if (!(e instanceof GameError)) console.error(e);
      this.send(ws, { t: 'error', message, fatal });
    }
  }

  async webSocketClose(ws: WebSocket) {
    const gone = (ws.deserializeAttachment() as Attachment | null)?.playerId;
    ws.serializeAttachment(null);
    await this.load();
    if (gone && !this.online().includes(gone)) this.offlineSince[gone] = Date.now();
    this.broadcast();
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/ws\/([A-Za-z]{4})$/);
    if (m) {
      const code = m[1].toUpperCase();
      if (!CODE_RE.test(code)) return new Response('Bad code', { status: 400 });
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      const fwd = new URL(req.url);
      fwd.searchParams.set('code', code);
      return stub.fetch(new Request(fwd, req));
    }
    return env.ASSETS.fetch(req);
  },
} satisfies ExportedHandler<Env>;
