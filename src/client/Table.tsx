import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { addChips, chipCount, chipValue, clean, hasChips, money, subChips, type Chips } from '../shared/chips';
import type { Denom, GameState, Hand, Player, Pot } from '../shared/types';
import { Chip, ChipStack } from './Chip';
import { Standings } from './Ended';
import { HandGuide, InfoButton } from './HandGuide';
import { MoneyInput, SeatArrows, SettingsSheet } from './Lobby';
import { buzz } from './device';
import type { ChipScene } from './scene';
import { sfx } from './sound';
import { useFold, type FoldPref } from './useFold';
import type { useRoom } from './useRoom';
import { Sheet } from './Sheet';

type Room = ReturnType<typeof useRoom>;

/** Pick chips from a stack that add up exactly to `amount`, biggest first. */
function pickExact(stack: Chips, amount: number): Chips | null {
  const out: Chips = {};
  let rem = amount;
  for (const d of Object.keys(stack).map(Number).sort((a, b) => b - a)) {
    const n = Math.min(stack[d], Math.floor(rem / d));
    if (n > 0) {
      out[d] = n;
      rem -= n * d;
    }
  }
  return rem === 0 ? out : null;
}

function chipList(chips: Chips, denoms: Denom[]) {
  const out: Denom[] = [];
  for (const d of [...denoms].sort((a, b) => b.value - a.value)) for (let i = 0; i < (chips[d.value] ?? 0); i++) out.push(d);
  return out;
}

/* ---------- flying chips ---------- */

interface Flight {
  id: number;
  chips: Denom[];
  from: DOMRect;
  to: DOMRect;
}

let flightId = 0;

function FlyLayer({ flights, done }: { flights: Flight[]; done: (id: number) => void }) {
  return (
    <div className="fly-layer">
      {flights.map((f) => (
        <FlightView key={f.id} f={f} done={() => done(f.id)} />
      ))}
    </div>
  );
}

function FlightView({ f, done }: { f: Flight; done: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const els = Array.from(ref.current?.children ?? []) as HTMLElement[];
    const anims = els.map((el, i) => {
      const sx = f.from.left + f.from.width / 2 - 20 + (Math.random() - 0.5) * 30;
      const sy = f.from.top + f.from.height / 2 - 20;
      const tx = f.to.left + f.to.width / 2 - 20 + (Math.random() - 0.5) * f.to.width * 0.4;
      const ty = f.to.top + f.to.height / 2 - 20 + (Math.random() - 0.5) * 30;
      const spin = (Math.random() - 0.5) * 720;
      return el.animate(
        [
          { transform: `translate(${sx}px, ${sy}px) scale(1) rotate(0deg)`, opacity: 1 },
          { transform: `translate(${(sx + tx) / 2}px, ${Math.min(sy, ty) - 60}px) scale(1.15) rotate(${spin / 2}deg)`, offset: 0.5 },
          { transform: `translate(${tx}px, ${ty}px) scale(0.75) rotate(${spin}deg)`, opacity: 0.9 },
        ],
        { duration: 520, delay: i * 45, easing: 'cubic-bezier(.3,.7,.4,1)', fill: 'both' },
      );
    });
    Promise.all(anims.map((a) => a.finished)).then(done, done);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div ref={ref}>
      {f.chips.slice(0, 12).map((d, i) => (
        <div key={i} className="flying">
          <Chip value={d.value} color={d.color} size={40} />
        </div>
      ))}
    </div>
  );
}

/* ---------- table ---------- */

export function Table({ room, state, you }: { room: Room; state: GameState; you: string }) {
  const me = state.players.find((p) => p.id === you)!;
  const isHost = state.hostId === you;
  const h = state.hand;
  const denoms = state.settings.denoms;
  const strict = state.settings.mode === 'strict';

  const [tray, setTray] = useState<Chips>({});
  const [flights, setFlights] = useState<Flight[]>([]);
  const [muted, setMuted] = useState(sfx.muted);
  /** Big on-table announcements (new hand, new street, winner), shown one at a time. */
  const [notices, setNotices] = useState<Notice[]>([]);
  useEffect(() => {
    if (notices.length === 0) return;
    const t = setTimeout(() => setNotices((n) => n.slice(1)), notices.length > 1 ? 1300 : 2200);
    return () => clearTimeout(t);
  }, [notices]);
  const [sheet, setSheet] = useState<'host' | 'settings' | 'rebuy' | 'log' | 'hands' | 'prefs' | null>(null);
  const fold = useFold();
  const potRef = useRef<HTMLDivElement>(null);
  const trayRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sceneRef = useRef<ChipScene | null>(null);
  /** 3D chips when WebGL is available, flat DOM chips otherwise. */
  const [mode, setMode] = useState<'loading' | '3d' | 'dom'>('loading');

  useEffect(() => {
    let dead = false;
    let sc: ChipScene | null = null;
    import('./scene').then(
      (m) => {
        if (dead) return;
        try {
          sc = new m.ChipScene(canvasRef.current!, rootRef.current!);
          sceneRef.current = sc;
          setMode('3d');
        } catch {
          setMode('dom');
        }
      },
      () => setMode('dom'),
    );
    return () => {
      dead = true;
      sc?.dispose();
      sceneRef.current = null;
    };
  }, []);

  // Chips just thrown but not yet confirmed by the server; hidden from my stack meanwhile.
  const chipsKey = JSON.stringify(me.chips);
  const [pendingRaw, setPending] = useState<{ key: string; chips: Chips }>({ key: '', chips: {} });
  const pending = pendingRaw.key === chipsKey ? pendingRaw.chips : {};
  useEffect(() => {
    if (!room.error) return;
    setPending({ key: '', chips: {} });
    sfx.error();
  }, [room.error]);

  // What is left in my stacks after the tray and pending throws.
  const avail = useMemo(() => {
    const out: Chips = {};
    for (const [d, n] of Object.entries(me.chips)) out[d] = Math.max(0, n - (tray[d] ?? 0) - (pending[d] ?? 0));
    return clean(out);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chipsKey, tray, pendingRaw]);
  useEffect(() => {
    if (!hasChips(me.chips, tray)) setTray({});
  }, [me.chips, tray]);

  const fly = (chips: Denom[], from: Element | null, to: Element | null) => {
    if (!from || !to || chips.length === 0) return;
    setFlights((f) => [...f, { id: ++flightId, chips, from: from.getBoundingClientRect(), to: to.getBoundingClientRect() }]);
  };
  /** Chips going into the pot from somewhere on screen. */
  const throwIn = (chips: Chips, from: Element | null) => {
    if (sceneRef.current) sceneRef.current.throwFrom(from, chips);
    else fly(chipList(chips, denoms), from, potRef.current);
  };
  /** Chips leaving the pot for a winner. */
  const payOut = (chips: Chips, to: Element | null) => {
    if (sceneRef.current) sceneRef.current.payout(chips, to);
    else fly(chipList(chips, denoms), potRef.current, to);
  };

  // Animate other players' throws and pot payouts.
  const prev = useRef<GameState>(state);
  const announcedMount = useRef(false);
  useEffect(() => {
    const before = prev.current;
    prev.current = state;
    const hb = before.hand;
    const ha = state.hand;
    const cardOf = (id: string) => document.querySelector(`[data-pid="${id}"]`);
    const scene = sceneRef.current;
    scene?.setDenoms(denoms);
    if (ha && hb && ha.number === hb.number) {
      for (const p of state.players) {
        if (p.id === you) continue;
        const delta = (ha.contrib[p.id] ?? 0) - (hb.contrib[p.id] ?? 0);
        if (delta > 0) {
          const gained = clean(Object.fromEntries(Object.entries(ha.potChips).map(([d, n]) => [d, n - (hb.potChips[d] ?? 0)])));
          throwIn(gained, cardOf(p.id));
        }
      }
    }
    // Winnings: whoever's stack grew without a buy-in.
    if (hb && chipValue(hb.potChips) > 0) {
      const sameHand = ha && ha.number === hb.number;
      const winners = state.players.filter((p) => {
        const old = before.players.find((x) => x.id === p.id);
        return old && p.buyIn === old.buyIn && chipValue(p.chips) > chipValue(old.chips);
      });
      // Whatever left the pot, shared out between the winners.
      const left = clean(Object.fromEntries(Object.entries(hb.potChips).map(([d, n]) => [d, n - ((sameHand ? ha.potChips[d] : 0) ?? 0)])));
      winners.forEach((p, i) => {
        const share = clean(Object.fromEntries(Object.entries(left).map(([d, n]) => [d, Math.floor(n / winners.length) + (i < n % winners.length ? 1 : 0)])));
        payOut(share, p.id === you ? trayRef.current : cardOf(p.id));
        if (p.id === you) buzz([30, 40, 30]);
      });
    }
    scene?.setPot(ha?.potChips ?? {});
    if (ha?.toAct === you && hb?.toAct !== you) {
      buzz(60);
      sfx.turn();
    }
    // Sounds for what just happened, read off the new log lines.
    let added = Math.min(state.log.length, (state.logSeq ?? 0) - (before.logSeq ?? 0));
    // Arriving at the table as a hand starts (e.g. the very first hand): announce it too.
    if (!announcedMount.current) {
      announcedMount.current = true;
      const start = state.log.findLastIndex((l) => /^Hand \d+:/.test(l));
      if (ha?.street === 'preflop' && start >= 0) added = state.log.length - start;
    }
    const fresh: Notice[] = [];
    const nm = (id?: string | null) => (id === you ? 'You' : state.players.find((p) => p.id === id)?.name ?? '?');
    for (const line of added > 0 ? state.log.slice(-added) : []) {
      const street = line.match(/^— (\w+) —$/)?.[1].toLowerCase();
      const win = line.match(/^(.*) (wins|split) (.*)$/);
      if (/^Hand \d+:/.test(line) && ha) {
        const sub = ha.dealer === ha.sb ? `Dealer & small blind: ${nm(ha.dealer)} · Big blind: ${nm(ha.bb)}` : `Dealer: ${nm(ha.dealer)} · Small blind: ${nm(ha.sb)} · Big blind: ${nm(ha.bb)}`;
        fresh.push({ id: ++noticeId, title: `Hand ${ha.number}`, sub, tone: 'hand' });
      } else if (street) {
        const info = STREETS.find((x) => x.key === street);
        if (info) fresh.push({ id: ++noticeId, title: info.label, sub: info.hint, tone: 'street' });
      } else if (win) {
        const mine = win[1].split(' & ').includes(me.name);
        const who = win[1] === me.name ? 'You' : win[1];
        const verb = win[2] === 'split' ? 'split' : who === 'You' ? 'win' : 'wins';
        fresh.push({ id: ++noticeId, title: `${who} ${verb} ${win[3]}`, sub: mine ? 'Nice hand!' : undefined, tone: 'win' });
      }
      if (/ checks$/.test(line)) sfx.knock();
      else if (/ folds$/.test(line)) sfx.fold();
      else if (/^Hand \d+:/.test(line)) sfx.deal();
      else if (/^— /.test(line)) sfx.flip();
      else if (/ is all-in /.test(line)) sfx.allIn();
      else if (/ (wins|split) /.test(line)) sfx.win(line.split(/ (wins|split) /)[0].split(' & ').includes(me.name));
      else if (/ (joined|buys in for) /.test(line) || / joined$/.test(line)) sfx.join();
    }
    if (fresh.length) setNotices((n) => [...n, ...fresh].slice(-4));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, mode]);

  useEffect(() => {
    sceneRef.current?.setOwn(
      denoms.map((d) => ({ denom: d.value, stack: me.status === 'active' ? (avail[d.value] ?? 0) : 0, tray: tray[d.value] ?? 0 })),
    );
  }, [avail, tray, mode, denoms, me.status]);

  const [dragPx, setDragPx] = useState<{ x: number; y: number } | null>(null);
  const onDrag = (dx: number, dy: number) => {
    if (sceneRef.current) sceneRef.current.setDrag(dx, dy, true);
    else setDragPx({ x: dx, y: dy });
  };
  const onRelease = (dx: number, dy: number, vx: number, vy: number) => {
    setDragPx(null);
    // A flick, or a slow carry most of the way to the pot, both count as a throw.
    const thrown = vy < -0.3 || dy < -110;
    const invalid = !!bet && !bet.ok;
    if (thrown && canThrow && !invalid && chipValue(tray) > 0) return throwTray(vx, Math.min(vy, -0.45));
    sceneRef.current?.setDrag(0, 0, false);
    if (thrown && (!canThrow || invalid)) {
      buzz([15, 40, 15]);
      sfx.error();
    }
    void dx;
  };
  const addChip = (denom: number) => {
    const limit = (me.chips[denom] ?? 0) - (pending[denom] ?? 0);
    if ((tray[denom] ?? 0) >= limit) return;
    sfx.pick();
    buzz(8);
    setTray(addChips(tray, { [denom]: 1 }));
  };
  /** True while a chip is being dragged from a stack toward the bet area. */
  const [dropping, setDropping] = useState(false);
  const onStackDrag = (denom: number, x: number, y: number) => {
    sceneRef.current?.setHeld(denom, x, y);
    if (!dropping) setDropping(true);
  };
  const onStackDrop = (denom: number, _x: number, y: number, cancelled: boolean) => {
    setDropping(false);
    sceneRef.current?.setHeld(null, 0, 0);
    // Anywhere level with the bet area or above it counts as dropping the chip in.
    const box = trayRef.current?.getBoundingClientRect();
    if (!cancelled && box && y < box.bottom + 8) addChip(denom);
  };
  const throwTray = (vx = 0, vy = -1) => {
    const amount = chipValue(tray);
    if (amount === 0) return;
    if (!canThrow) return;
    if (sceneRef.current) sceneRef.current.throwTray(vx, vy);
    else fly(chipList(tray, denoms), trayRef.current, potRef.current);
    sfx.whoosh(Math.min(1, Math.hypot(vx, vy) / 2));
    buzz(25);
    room.send({ type: 'bet', chips: tray });
    setPending({ key: chipsKey, chips: tray });
    setTray({});
  };
  const dom = mode === 'dom';

  const myTurn = !!h && h.toAct === you;
  const toCall = h && strict ? Math.max(0, h.currentBet - (h.streetBet[you] ?? 0)) : 0;
  const myStack = chipValue(me.chips);
  /** Facing only a short all-in after already acting: calling or folding are the only options. */
  const raiseLocked = strict && !!h?.noRaise?.includes(you) && toCall < myStack;
  const bet = strict && myTurn && h ? betInfo(h, you, chipValue(tray), myStack, raiseLocked) : null;
  const canThrow = me.status === 'active' && !!h && (strict ? myTurn : h.street === 'open');

  const rebuyCount = state.players.filter((p) => p.rebuyRequest || p.status === 'waiting').length;

  return (
    <div className={`table ${strict && myTurn ? 'my-turn' : ''} ${fold.layout ? `fold-${fold.layout}` : ''}`} ref={rootRef} style={{ '--n': denoms.length } as React.CSSProperties}>
      {strict && myTurn && <div className="turn-glow" aria-hidden="true" />}
      <canvas ref={canvasRef} className="scene" style={{ display: dom ? 'none' : undefined }} />
      <header className="table-top">
        <div>
          <b>{state.code}</b>
          <span className="muted small">
            {' '}
            · {strict ? (h ? `Hand ${h.number}` : `Hand ${state.handCount} done`) : 'Free-form'}
          </span>
        </div>
        <div className="top-actions">
          <button className="btn tiny" aria-label="Sound and display" onClick={() => setSheet('prefs')}>
            {muted ? '🔇' : '⚙︎'}
          </button>
          <button className="btn tiny" onClick={() => setSheet('log')}>
            Scores
          </button>
          {isHost ? (
            <button className="btn tiny" onClick={() => setSheet('host')}>
              Host{rebuyCount > 0 && <span className="badge">{rebuyCount}</span>}
            </button>
          ) : (
            <button className="btn tiny" onClick={() => setSheet('rebuy')}>
              Rebuy
            </button>
          )}
          <InfoButton onClick={() => setSheet('hands')} />
        </div>
      </header>

      <Players state={state} you={you} online={room.online} />

      <div className="felt">
        {strict && <StreetBar hand={h} />}
        {notices[0] && (
          <div key={notices[0].id} className={`announce ${notices[0].tone} ${notices.length > 1 ? 'quick-out' : ''}`} role="status">
            <div className="announce-title">{notices[0].title}</div>
            {notices[0].sub && <div className="announce-sub">{notices[0].sub}</div>}
          </div>
        )}
        <div className={`pot ${strict && !h ? 'idle' : ''}`} ref={potRef}>
          <div className="pot-label">{strict ? streetHint(h) : 'Pot'}</div>
          <div className="pot-total">{money(h ? chipValue(h.potChips) : 0)}</div>
          <div className="pile-area" data-anchor="pot">
            {dom &&
              h &&
              denoms.filter((d) => h.potChips[d.value]).map((d) => <ChipStack key={d.value} value={d.value} color={d.color} count={h.potChips[d.value]} size={34} />)}
          </div>
          <div className="pot-counts">
            {h && chipCount(h.potChips) > 0 ? (
              denoms
                .filter((d) => h.potChips[d.value])
                .map((d) => (
                  <span key={d.value}>
                    <i style={{ background: d.color }} />× {h.potChips[d.value]}
                  </span>
                ))
            ) : (
              <span className="muted">No chips yet</span>
            )}
          </div>
        </div>
        {h && <Claims state={state} hand={h} you={you} room={room} />}
        {strict && !h && (
          <div className="between">
            <div className="between-title">Hand {state.handCount} complete</div>
            {lastWins(state.log).map((l, i) => (
              <div key={i} className="between-win">
                {l}
              </div>
            ))}
            <button className="btn primary deal" disabled={me.status !== 'active'} onClick={() => room.send({ type: 'deal' })}>
              Deal hand {state.handCount + 1}
            </button>
            <div className="muted small">Collect the cards and pass the deck on. The dealer button moves one seat.</div>
          </div>
        )}
      </div>

      {me.status === 'waiting' && <div className="notice">Waiting for the host to give you chips…</div>}
      {me.status === 'out' && <div className="notice">You have cashed out.</div>}

      {me.status === 'active' && (
        <div className="hand-zone">
          {strict && h && h.street !== 'showdown' && (
            <div className="actions">
              {myTurn ? (
                <>
                  <button className="btn danger" onClick={() => room.send({ type: 'fold' })}>
                    Fold
                  </button>
                  <button
                    className="btn"
                    onClick={() => {
                      if (toCall > 0) throwIn(pickExact(me.chips, Math.min(toCall, myStack)) ?? {}, trayRef.current);
                      buzz(20);
                      room.send({ type: 'call' });
                    }}
                  >
                    {toCall === 0 ? 'Check' : toCall >= myStack ? `Call all-in ${money(myStack)}` : `Call ${money(toCall)}`}
                  </button>
                  <button
                    className="btn"
                    disabled={raiseLocked}
                    onClick={() => {
                      throwIn(me.chips, trayRef.current);
                      buzz([20, 30, 20]);
                      room.send({ type: 'allIn' });
                    }}
                  >
                    All-in
                  </button>
                </>
              ) : (
                <div className="muted center-text">
                  {h.folded.includes(you)
                    ? 'You folded'
                    : h.allIn.includes(you)
                      ? 'You are all-in'
                      : h.inHand.includes(you)
                        ? `Waiting for ${state.players.find((p) => p.id === h.toAct)?.name ?? '…'}`
                        : 'Sitting out this hand'}
                </div>
              )}
            </div>
          )}

          {strict && myTurn && raiseLocked && <div className="muted small center-text">The all-in was not a full raise: call or fold only.</div>}
          {strict && myTurn && !raiseLocked && (
            <QuickBets hand={h!} me={me} toCall={toCall} bb={state.settings.bigBlind} setTray={setTray} />
          )}

          <SwipeZone enabled={chipValue(tray) > 0} onDrag={onDrag} onRelease={onRelease} onStackDrag={onStackDrag} onStackDrop={onStackDrop}>
            <Tray
              dom={dom}
              tray={tray}
              denoms={denoms}
              trayRef={trayRef}
              canThrow={canThrow}
              dragPx={dragPx}
              dropping={dropping}
              onRemove={(d) => {
                sfx.pick();
                setTray((t) => (t[d] ? subChips(t, { [d]: 1 }) : t));
              }}
              bet={bet}
            />
            <div className="my-stacks">
              {denoms.map((d) => (
                <StackButton
                  key={d.value}
                  d={d}
                  dom={dom}
                  count={avail[d.value] ?? 0}
                  onAdd={() => addChip(d.value)}
                />
              ))}
            </div>
          </SwipeZone>
          <div className="my-total">
            <Roles hand={h} id={you} long />
            <span>Your stack</span> <b>{money(myStack)}</b>
            {!strict && h && (h.throws[you]?.length ?? 0) > 0 && (
              <button className="btn tiny" onClick={() => room.send({ type: 'undo' })}>
                Undo last throw
              </button>
            )}
            {chipValue(tray) > 0 && (
              <button className="btn tiny" onClick={() => setTray({})}>
                Clear
              </button>
            )}
          </div>
        </div>
      )}

      <FlyLayer flights={flights} done={(id) => setFlights((f) => f.filter((x) => x.id !== id))} />

      {sheet === 'host' && <HostSheet state={state} room={room} onClose={() => setSheet(null)} openSettings={() => setSheet('settings')} />}
      {sheet === 'settings' && <SettingsSheet state={state} room={room} onClose={() => setSheet(null)} />}
      {sheet === 'rebuy' && <RebuySheet state={state} me={me} room={room} onClose={() => setSheet(null)} />}
      {sheet === 'hands' && <HandGuide onClose={() => setSheet(null)} />}
      {sheet === 'prefs' && (
        <Sheet title="Your settings" onClose={() => setSheet(null)}>
          <NameField name={me.name} onSave={(name) => room.send({ type: 'rename', name })} />
          <div className="field">
            <span>Deal me in</span>
            <div className="seg">
              {[false, true].map((out) => (
                <button key={String(out)} className={!!me.sittingOut === out ? 'on' : ''} onClick={() => room.send({ type: 'sitOut', out })}>
                  {out ? 'Sit out' : 'Playing'}
                </button>
              ))}
            </div>
            <small className="muted">Sitting out skips you from the next hand on, so nobody has to fold for you while you step away.</small>
          </div>
          <div className="field">
            <span>Sound</span>
            <div className="seg">
              {[false, true].map((m) => (
                <button
                  key={String(m)}
                  className={muted === m ? 'on' : ''}
                  onClick={() => {
                    sfx.setMuted(m);
                    setMuted(m);
                  }}
                >
                  {m ? 'Off' : 'On'}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <span>Folding phone layout</span>
            <div className="seg seg4">
              {(
                [
                  ['auto', 'Auto'],
                  ['off', 'Flat'],
                  ['tabletop', 'Tabletop'],
                  ['book', 'Book'],
                ] as [FoldPref, string][]
              ).map(([k, label]) => (
                <button key={k} className={fold.pref === k ? 'on' : ''} onClick={() => fold.setPref(k)}>
                  {label}
                </button>
              ))}
            </div>
            <small className="muted">
              {fold.pref === 'auto'
                ? fold.detected
                  ? `Half-folded phone detected: using the ${fold.detected} layout.`
                  : 'Auto switches when your browser reports a half-folded screen. If yours does not, pick a layout by hand.'
                : fold.pref === 'tabletop'
                  ? 'Bottom half flat on the table: the pot is on the upright screen, your chips and buttons on the flat one. Flick chips up over the hinge.'
                  : fold.pref === 'book'
                    ? 'Held like a book: the table is on the left page, your chips and buttons on the right. Nothing sits on the fold.'
                    : 'One continuous table, ignoring the fold.'}
            </small>
          </div>
        </Sheet>
      )}
      {sheet === 'log' && (
        <Sheet title="Scores" onClose={() => setSheet(null)}>
          <Standings state={state} you={you} live />
          <h3>Hand history</h3>
          <ul className="log">
            {[...state.log].reverse().map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
        </Sheet>
      )}
    </div>
  );
}

/** How the chips in the bet area measure up against what the hand needs. */
interface BetInfo {
  /** The bet can be thrown as it stands. */
  ok: boolean;
  /** One line on what the bet does, or what is still missing. */
  status: string;
  /** Shown while the bet area is empty: what it costs to stay in or raise. */
  hint: string;
  /** Chips needed to call, and to reach the smallest raise (or the whole stack if that is less). */
  callAt: number;
  goal: number;
}

function betInfo(h: Hand, you: string, amount: number, stack: number, raiseLocked: boolean): BetInfo {
  const mine = h.streetBet[you] ?? 0;
  const toCall = Math.min(stack, Math.max(0, h.currentBet - mine));
  const minAdd = h.currentBet + h.minRaise - mine;
  const canRaise = !raiseLocked && stack > toCall;
  const opening = h.currentBet === 0;
  const goal = canRaise ? Math.min(minAdd, stack) : toCall;
  const hint =
    (toCall === 0 ? 'Check for free' : `${money(toCall)} to call`) + (canRaise ? ` · ${money(goal)} or more to ${opening ? 'bet' : 'raise'}` : '');
  let ok = true;
  let status: string;
  if (amount === stack) status = `All-in for ${money(amount)}`;
  else if (raiseLocked && amount > toCall) [ok, status] = [false, `Take back ${money(amount - toCall)}: call only`];
  else if (amount < toCall) [ok, status] = [false, `Add ${money(toCall - amount)} more to call`];
  else if (amount === toCall) status = `Calls ${money(toCall)}`;
  else if (amount < minAdd) [ok, status] = [false, `Add ${money(minAdd - amount)} more to ${opening ? 'bet' : 'raise'}`];
  else status = opening ? `Bets ${money(amount)}` : `Raises to ${money(mine + amount)}`;
  return { ok, status, hint, callAt: toCall, goal };
}

function QuickBets({ hand, me, toCall, bb, setTray }: { hand: Hand; me: Player; toCall: number; bb: number; setTray: (c: Chips) => void }) {
  const mine = hand.streetBet[me.id] ?? 0;
  const pot = chipValue(hand.potChips);
  const stack = chipValue(me.chips);
  const options: [string, number][] = [
    [hand.currentBet ? 'Min raise' : 'Min bet', hand.currentBet + Math.max(hand.minRaise, bb) - mine],
    ['½ pot', toCall + Math.round((pot + toCall) / 2 / 50) * 50],
    ['Pot', toCall + pot + toCall],
  ];
  return (
    <div className="quick">
      {options.map(([label, amt]) => {
        const chips = amt > 0 && amt < stack ? pickExact(me.chips, amt) : null;
        return (
          <button key={label} className="btn tiny" disabled={!chips} onClick={() => chips && setTray(chips)}>
            {label}
            {chips && <small> {money(amt)}</small>}
          </button>
        );
      })}
    </div>
  );
}

/* ---------- swipe tray ---------- */

/** Set while a swipe is in progress, so held stack buttons stop adding chips. */
let swiping = false;

/**
 * Wraps the tray and the stacks: once chips are picked up, an upward drag that
 * starts anywhere in here moves them with the finger, and a flick throws them.
 */
function SwipeZone({
  enabled,
  onDrag,
  onRelease,
  onStackDrag,
  onStackDrop,
  children,
}: {
  enabled: boolean;
  onDrag: (dx: number, dy: number) => void;
  /** Finger lifted after a drag: total travel in px and release velocity in px/ms. */
  onRelease: (dx: number, dy: number, vx: number, vy: number) => void;
  /** A chip is being dragged off one of the stacks; x/y is the finger position. */
  onStackDrag: (denom: number, x: number, y: number) => void;
  onStackDrop: (denom: number, x: number, y: number, cancelled: boolean) => void;
  children: React.ReactNode;
}) {
  const g = useRef<{ id: number; x: number; y: number; dragging: boolean; denom: number | null; samples: { x: number; y: number; t: number }[] } | null>(null);
  const suppressClick = useRef(false);

  const end = (e: RPointerEvent, cancelled: boolean) => {
    const d = g.current;
    if (!d || d.id !== e.pointerId) return;
    g.current = null;
    if (!d.dragging) return;
    swiping = false;
    if (d.denom !== null) return onStackDrop(d.denom, e.clientX, e.clientY, cancelled);
    // Velocity over the last ~90 ms of movement, which is what a flick feels like.
    const now = performance.now();
    const recent = d.samples.filter((s) => now - s.t < 90);
    const first = recent[0] ?? d.samples[d.samples.length - 1];
    const last = d.samples[d.samples.length - 1];
    const dt = Math.max(16, last.t - first.t);
    const vx = (last.x - first.x) / dt;
    const vy = (last.y - first.y) / dt;
    if (cancelled) onRelease(0, 0, 0, 0);
    else onRelease(last.x - d.x, last.y - d.y, vx, vy);
  };

  return (
    <div
      className="swipe-zone"
      onPointerDown={(e) => {
        suppressClick.current = false;
        if (g.current) return;
        // Starting on a stack drags one chip off it; starting anywhere else moves the bet.
        const stack = (e.target as Element).closest('[data-stack]:not(:disabled)');
        const denom = stack ? Number(stack.getAttribute('data-stack')) : null;
        if (denom === null && !enabled) return;
        g.current = { id: e.pointerId, x: e.clientX, y: e.clientY, dragging: false, denom, samples: [{ x: e.clientX, y: e.clientY, t: performance.now() }] };
      }}
      onPointerMove={(e) => {
        const d = g.current;
        if (!d || d.id !== e.pointerId) return;
        const dx = e.clientX - d.x;
        const dy = e.clientY - d.y;
        if (!d.dragging) {
          if (d.denom !== null ? Math.hypot(dx, dy) < 10 : dy > -8 || -dy < Math.abs(dx) * 0.6) return;
          d.dragging = true;
          swiping = true;
          suppressClick.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
        }
        d.samples.push({ x: e.clientX, y: e.clientY, t: performance.now() });
        if (d.samples.length > 12) d.samples.shift();
        if (d.denom !== null) onStackDrag(d.denom, e.clientX, e.clientY);
        else onDrag(dx, Math.min(dy, 12));
      }}
      onPointerUp={(e) => end(e, false)}
      onPointerCancel={(e) => end(e, true)}
      onClickCapture={(e) => {
        if (!suppressClick.current) return;
        suppressClick.current = false;
        e.stopPropagation();
        e.preventDefault();
      }}
    >
      {children}
    </div>
  );
}

/** One of my chip stacks: tap to pick up a chip, hold to keep picking. */
function StackButton({ d, count, dom, onAdd }: { d: Denom; count: number; dom: boolean; onAdd: () => void }) {
  const timers = useRef<{ wait?: ReturnType<typeof setTimeout>; rep?: ReturnType<typeof setInterval>; held: boolean }>({ held: false });
  const add = useRef(onAdd);
  add.current = onAdd;
  const stop = () => {
    clearTimeout(timers.current.wait);
    clearInterval(timers.current.rep);
  };
  useEffect(() => stop, []);
  return (
    <button
      className="my-stack"
      data-stack={d.value}
      disabled={count === 0}
      onPointerDown={() => {
        stop();
        timers.current.held = false;
        timers.current.wait = setTimeout(() => {
          timers.current.held = true;
          timers.current.rep = setInterval(() => (swiping ? stop() : add.current()), 85);
        }, 350);
      }}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onClick={() => {
        if (!timers.current.held) onAdd();
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {dom ? <ChipStack value={d.value} color={d.color} count={count} size={46} /> : <div className="stack-space" data-anchor={`stack:${d.value}`} />}
      <span>× {count}</span>
    </button>
  );
}

function Tray({
  dom,
  tray,
  denoms,
  trayRef,
  canThrow,
  onRemove,
  bet,
  dragPx,
  dropping,
}: {
  dom: boolean;
  tray: Chips;
  denoms: Denom[];
  trayRef: React.RefObject<HTMLDivElement | null>;
  canThrow: boolean;
  onRemove: (d: number) => void;
  /** Set on your turn in turn-order mode: how the bet compares with the call and the minimum raise. */
  bet: BetInfo | null;
  /** Flat-chip fallback only: how far the chips are being dragged. */
  dragPx: { x: number; y: number } | null;
  /** A chip is being dragged over from a stack. */
  dropping: boolean;
}) {
  const amount = chipValue(tray);
  const state = bet && amount > 0 ? (bet.ok ? 'bet-ok' : 'bet-short') : '';
  const pct = (v: number) => `${Math.min(100, bet && bet.goal > 0 ? (v / bet.goal) * 100 : 100)}%`;
  return (
    <div ref={trayRef} className={`tray ${amount ? 'filled' : ''} ${canThrow ? '' : 'locked'} ${dropping ? 'drop' : ''} ${state}`}>
      {amount === 0 ? (
        <>
          {bet && !dropping && <b className="bet-need">{bet.hint}</b>}
          <span className="muted small">{dropping ? 'Drop the chip here' : 'Tap or drag your chips here · hold to pick faster'}</span>
        </>
      ) : (
        <>
          <div className="tray-chips" style={dragPx ? { transform: `translate(${dragPx.x}px, ${dragPx.y}px)`, transition: 'none' } : undefined}>
            {denoms
              .filter((d) => tray[d.value])
              .map((d) => (
                <button key={d.value} className="tray-group" aria-label={`Put back one ${money(d.value)} chip`} onClick={() => onRemove(d.value)}>
                  <div className="tray-spot" data-anchor={`tray:${d.value}`}>
                    {dom && <ChipStack value={d.value} color={d.color} count={tray[d.value]} size={40} />}
                  </div>
                  <span>× {tray[d.value]}</span>
                </button>
              ))}
          </div>
          {/* The running total of what is in the bet area, and whether it is enough. */}
          <div className="bet-line" aria-live="polite">
            <span className="bet-amt">
              <small>Your bet</small>
              {money(amount)}
            </span>
            <span className="bet-status">
              {bet ? `${bet.ok ? '✓ ' : ''}${bet.status}` : canThrow ? '↑ Flick up to throw' : 'Wait for your turn'}
              {bet?.ok && <span className="bet-flick"> · ↑ flick up</span>}
            </span>
          </div>
          {bet && bet.goal > 0 && (
            <div className="bet-bar" role="progressbar" aria-label="Progress toward the minimum" aria-valuemin={0} aria-valuemax={bet.goal} aria-valuenow={Math.min(amount, bet.goal)}>
              <i style={{ width: pct(amount) }} />
              {bet.callAt > 0 && bet.callAt < bet.goal && <em style={{ left: pct(bet.callAt) }} title="Call" />}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/* ---------- rounds, roles and announcements ---------- */

interface Notice {
  id: number;
  title: string;
  sub?: string;
  tone: 'hand' | 'street' | 'win';
}
let noticeId = 0;

const STREETS = [
  { key: 'preflop', label: 'Pre-flop', hint: 'Two cards each' },
  { key: 'flop', label: 'Flop', hint: 'Deal 3 cards face up' },
  { key: 'turn', label: 'Turn', hint: 'Deal the 4th card' },
  { key: 'river', label: 'River', hint: 'Deal the 5th card' },
  { key: 'showdown', label: 'Showdown', hint: 'Show your cards' },
] as const;

/** The five stages of a hand, with the current one lit up. */
function StreetBar({ hand }: { hand: Hand | null }) {
  const idx = hand ? STREETS.findIndex((s) => s.key === hand.street) : -1;
  return (
    <div className="street-wrap">
      <ol className="streets" aria-label="Stage of the hand">
        {STREETS.map((s, i) => (
          <li key={s.key} className={i === idx ? 'now' : i < idx ? 'done' : ''} aria-current={i === idx ? 'step' : undefined}>
            {s.label}
          </li>
        ))}
      </ol>
    </div>
  );
}

const streetHint = (hand: Hand | null) => STREETS.find((s) => s.key === hand?.street)?.hint ?? 'Waiting for the next hand';

/** Dealer button and blind markers for one player. */
function Roles({ hand, id, long }: { hand: Hand | null; id: string; long?: boolean }) {
  if (!hand || hand.street === 'open') return null;
  if (long && [hand.dealer, hand.sb, hand.bb].filter((x) => x === id).length > 1) long = false;
  return (
    <span className="roles">
      {hand.dealer === id && (
        <span className="role dealer" title="Dealer">
          {long ? 'Dealer' : 'D'}
        </span>
      )}
      {hand.sb === id && (
        <span className="role sb" title="Small blind">
          {long ? 'Small blind' : 'SB'}
        </span>
      )}
      {hand.bb === id && (
        <span className="role bb" title="Big blind">
          {long ? 'Big blind' : 'BB'}
        </span>
      )}
    </span>
  );
}

/** The "X wins $Y" lines from the hand that just finished. */
function lastWins(log: string[]): string[] {
  let start = -1;
  log.forEach((l, i) => {
    if (/^Hand \d+:/.test(l)) start = i;
  });
  return log.slice(start + 1).filter((l) => / (wins|split) /.test(l));
}

/* ---------- players ---------- */

/** Everyone else, in seating order starting with the player who acts after `you`. */
function seatedAfter(players: Player[], you: string): Player[] {
  const i = players.findIndex((p) => p.id === you);
  return i < 0 ? players : [...players.slice(i + 1), ...players.slice(0, i)];
}

function Players({ state, you, online }: { state: GameState; you: string; online: string[] }) {
  const h = state.hand;
  const strip = useRef<HTMLDivElement>(null);
  // You first, then everyone else in the order they act after you.
  const me = state.players.find((p) => p.id === you);
  const shown = [...(me ? [me] : []), ...seatedAfter(state.players, you)].filter((p) => p.status !== 'out');
  const toAct = h?.toAct ?? null;

  // With a big table the strip scrolls sideways: keep whoever is acting in view.
  useEffect(() => {
    const box = strip.current;
    const card = toAct && box?.querySelector<HTMLElement>(`[data-pid="${toAct}"]`);
    if (!box || !card) return;
    const left = card.offsetLeft - (box.clientWidth - card.offsetWidth) / 2;
    box.scrollTo({ left: Math.max(0, left), behavior: 'smooth' });
  }, [toAct, shown.length]);

  return (
    <div className={`players ${shown.length > 4 ? 'many' : ''}`} ref={strip}>
      {shown.map((p) => {
        const folded = h?.folded.includes(p.id);
        const bet = h ? (h.street === 'open' ? h.contrib[p.id] : h.streetBet[p.id]) ?? 0 : 0;
        const mine = p.id === you;
        return (
          <div key={p.id} data-pid={p.id} className={`player ${mine ? 'me' : ''} ${toAct === p.id ? 'turn' : ''} ${folded ? 'folded' : ''}`}>
            <div className="pname">
              <span className={`dot ${online.includes(p.id) ? 'on' : ''}`} />
              <span className="pname-text">{mine ? 'You' : p.name}</span>
              <Roles hand={h} id={p.id} />
            </div>
            <div className="pline">
              <span className="pstack">{p.status === 'waiting' ? 'waiting' : money(chipValue(p.chips))}</span>
              <span className="pbet">
                {folded ? 'folded' : h?.allIn.includes(p.id) ? 'all-in' : bet ? `bet ${money(bet)}` : p.sittingOut ? 'sitting out' : ''}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ---------- claims ---------- */

function Claims({ state, hand, you, room }: { state: GameState; hand: Hand; you: string; room: Room }) {
  const isHost = state.hostId === you;
  const nm = (id: string) => (id === you ? 'You' : state.players.find((p) => p.id === id)?.name ?? '?');
  if (hand.street !== 'showdown' && hand.street !== 'open') return null;
  return (
    <div className="claims">
      {hand.pots.map((pot: Pot, i) => {
        if (pot.awarded) return null;
        const title = hand.pots.length > 1 ? (i === 0 ? 'Main pot' : `Side pot ${i}`) : 'Pot';
        const claiming = pot.claimants.includes(you);
        const canClaim = pot.eligible.includes(you);
        const canVote = pot.voters.includes(you) && !claiming;
        const waiting = pot.voters.filter((id) => !pot.claimants.includes(id) && !pot.confirms.includes(id));
        return (
          <div className="claim" key={i}>
            <div>
              <b>{title}</b> {money(pot.amount)}
              {hand.street === 'showdown' && pot.eligible.length < state.players.length && (
                <div className="muted small">Between {pot.eligible.map(nm).join(', ')}</div>
              )}
            </div>
            {pot.claimants.length === 0 ? (
              hand.street === 'showdown' || pot.amount > 0 ? (
                canClaim && (
                  <button className="btn primary small" onClick={() => room.send({ type: 'claim', pot: i })}>
                    I won this
                  </button>
                )
              ) : null
            ) : (
              <div className="claim-status">
                <div>
                  <b>{pot.claimants.map(nm).join(' & ')}</b> {pot.claimants.length > 1 ? 'split' : pot.claimants[0] === you ? 'claim' : 'claims'} it
                </div>
                {waiting.length > 0 && <div className="muted small">Waiting on {waiting.map(nm).join(', ')}</div>}
                <div className="claim-btns">
                  {canVote && !pot.confirms.includes(you) && (
                    <button className="btn primary small" onClick={() => room.send({ type: 'confirm', pot: i })}>
                      Confirm
                    </button>
                  )}
                  {isHost && !canVote && !claiming && (
                    <button className="btn primary small" onClick={() => room.send({ type: 'confirm', pot: i })}>
                      Confirm for all
                    </button>
                  )}
                  {canClaim && !claiming && (
                    <button className="btn small" onClick={() => room.send({ type: 'claim', pot: i })}>
                      Split
                    </button>
                  )}
                  {claiming ? (
                    <button className="btn small" onClick={() => room.send({ type: 'claim', pot: i })}>
                      Withdraw
                    </button>
                  ) : (
                    (canVote || isHost) && (
                      <button className="btn danger small" onClick={() => room.send({ type: 'dispute', pot: i })}>
                        Dispute
                      </button>
                    )
                  )}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ---------- sheets ---------- */

function HostSheet({ state, room, onClose, openSettings }: { state: GameState; room: Room; onClose: () => void; openSettings: () => void }) {
  const h = state.hand;
  const strict = state.settings.mode === 'strict';
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Sheet title="Host" onClose={onClose}>

      {room.undo && (
        <button className="btn undo" onClick={() => confirm(`Undo "${room.undo}"? The game goes back to just before it.`) && room.sendUndo()}>
          <span className="undo-icon" aria-hidden="true">
            ↶
          </span>
          <span className="undo-text">
            Undo last action
            <small>{room.undo}</small>
          </span>
        </button>
      )}

      <div className="field">
        <span>New players</span>
        <div className="seg">
          {[false, true].map((locked) => (
            <button key={String(locked)} className={!!state.settings.locked === locked ? 'on' : ''} onClick={() => room.send({ type: 'updateSettings', settings: { locked } })}>
              {locked ? 'Locked' : `Can join with ${state.code}`}
            </button>
          ))}
        </div>
      </div>

      <p className="muted small">
        Arrows change the seating order{h && strict ? ' from the next hand' : ''}. Tap ⋯ for more on a player.
      </p>
      <ul className="list host-list">
        {state.players.map((p, i) => (
          <HostRow key={p.id} p={p} index={i} state={state} room={room} open={open === p.id} toggle={() => setOpen(open === p.id ? null : p.id)} />
        ))}
      </ul>

      {strict && h?.toAct && (
        <button className="btn" onClick={() => room.send({ type: 'forceFold' })}>
          Fold {state.players.find((p) => p.id === h.toAct)?.name} (away)
        </button>
      )}
      {strict && (
        <button
          className="btn"
          onClick={() =>
            confirm(`Double the blinds to ${money(state.settings.smallBlind * 2)}/${money(state.settings.bigBlind * 2)} from the next hand?`) && room.send({ type: 'blindsUp' })
          }
        >
          Blinds up · now {money(state.settings.smallBlind)}/{money(state.settings.bigBlind)}
        </button>
      )}
      <div className="row2">
        <button className="btn" onClick={openSettings}>
          Settings
        </button>
        <button
          className="btn danger"
          onClick={() => {
            if (confirm('End the game and show the final ledger?')) room.send({ type: 'endGame' });
          }}
        >
          End game
        </button>
      </div>
    </Sheet>
  );
}

function HostRow({ p, index, state, room, open, toggle }: { p: Player; index: number; state: GameState; room: Room; open: boolean; toggle: () => void }) {
  const [amt, setAmt] = useState(p.rebuyRequest ?? state.settings.defaultBuyIn);
  const others = state.players.filter((x) => x.id !== p.id && x.status !== 'out');
  const [to, setTo] = useState('');
  const target = others.find((x) => x.id === to) ?? others[0];
  useEffect(() => {
    if (p.rebuyRequest) setAmt(p.rebuyRequest);
  }, [p.rebuyRequest]);
  const newcomer = p.status === 'waiting' && p.buyIn === 0;
  return (
    <li className={p.rebuyRequest || p.status === 'waiting' ? 'highlight' : ''}>
      <SeatArrows state={state} room={room} index={index} />
      <div className="host-info">
        <div className="host-name">
          {p.name}
          {p.id === state.hostId && <span className="tag">host</span>}
        </div>
        <div className="muted small">
          {p.status === 'out' ? 'Cashed out' : p.status === 'waiting' ? 'New player' : money(chipValue(p.chips))} · in {money(p.buyIn)}
          {p.rebuyRequest ? ` · wants ${money(p.rebuyRequest)}` : ''}
          {p.sittingOut ? ' · sitting out' : ''}
        </div>
      </div>
      <div className="host-ctl">
        <MoneyInput value={amt} onCommit={setAmt} />
        <button className="btn small primary" onClick={() => room.send({ type: 'addChips', playerId: p.id, amount: amt })}>
          {p.status === 'waiting' ? 'Seat' : 'Add'}
        </button>
        <button className="icon-btn more" aria-label={`More for ${p.name}`} aria-expanded={open} onClick={toggle}>
          ⋯
        </button>
      </div>
      {open && (
        <div className="host-more">
          {p.status === 'active' && (
            <button className="btn small" onClick={() => confirm(`Cash out ${p.name} with ${money(chipValue(p.chips))}?`) && room.send({ type: 'cashOut', playerId: p.id })}>
              Cash out
            </button>
          )}
          {p.id !== state.hostId && p.status !== 'waiting' && (
            <button className="btn small" onClick={() => confirm(`Make ${p.name} the host? You will lose the host controls.`) && room.send({ type: 'setHost', playerId: p.id })}>
              Make host
            </button>
          )}
          {newcomer && (
            <button className="btn small danger" onClick={() => room.send({ type: 'kick', playerId: p.id })}>
              Remove
            </button>
          )}
          {p.status === 'active' && target && (
            <div className="host-send">
              <span className="muted small">Fix a mistake: move {money(amt)} of {p.name}'s chips to</span>
              <select value={target.id} onChange={(e) => setTo(e.target.value)} aria-label="Player to receive the chips">
                {others.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </select>
              <button
                className="btn small"
                onClick={() => confirm(`Move ${money(amt)} from ${p.name} to ${target.name}?`) && room.send({ type: 'transfer', from: p.id, to: target.id, amount: amt })}
              >
                Move chips
              </button>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/** Edit your own display name. */
function NameField({ name, onSave }: { name: string; onSave: (name: string) => void }) {
  const [text, setText] = useState(name);
  useEffect(() => setText(name), [name]);
  const changed = text.trim() !== name && text.trim().length > 0;
  return (
    <div className="field">
      <span>Your name</span>
      <span className="inline-field">
        <input value={text} maxLength={16} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && changed && onSave(text.trim())} />
        <button className="btn small primary" disabled={!changed} onClick={() => onSave(text.trim())}>
          Save
        </button>
      </span>
    </div>
  );
}

function RebuySheet({ state, me, room, onClose }: { state: GameState; me: Player; room: Room; onClose: () => void }) {
  const [amt, setAmt] = useState(me.rebuyRequest ?? state.settings.defaultBuyIn);
  return (
    <Sheet title="Buy more chips" onClose={onClose}>
      <p className="muted small">The host will approve and hand you the chips.</p>
      <label className="field">
        <span>Amount</span>
        <MoneyInput value={amt} onCommit={setAmt} />
      </label>
      <div className="row2">
        {me.rebuyRequest ? (
          <button
            className="btn"
            onClick={() => {
              room.send({ type: 'requestRebuy', amount: 0 });
              onClose();
            }}
          >
            Cancel request
          </button>
        ) : (
          <button className="btn" onClick={onClose}>
            Close
          </button>
        )}
        <button
          className="btn primary"
          onClick={() => {
            room.send({ type: 'requestRebuy', amount: amt });
            onClose();
          }}
        >
          Request {money(amt)}
        </button>
      </div>
    </Sheet>
  );
}
