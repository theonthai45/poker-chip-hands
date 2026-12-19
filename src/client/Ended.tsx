import { useState } from 'react';
import { money } from '../shared/chips';
import { ledger, resultsText, settlements } from '../shared/game';
import type { GameState } from '../shared/types';

const signed = (c: number) => `${c > 0 ? '+' : ''}${money(c)}`;
const MEDALS = ['🥇', '🥈', '🥉'];

/** Leaderboard of who won how much, then who owes whom. */
export function Standings({ state, you, live }: { state: GameState; you?: string | null; live?: boolean }) {
  const rows = ledger(state).sort((a, b) => b.net - a.net);
  const pays = settlements(rows);
  const mine = state.players.find((p) => p.id === you)?.name;
  return (
    <>
      <h3>{live ? 'Leaderboard so far' : 'Leaderboard'}</h3>
      <ol className="board">
        {rows.map((r, i) => (
          <li key={r.id} className={r.id === you ? 'me' : ''}>
            <span className="board-rank">{r.net > 0 && MEDALS[i] ? MEDALS[i] : i + 1}</span>
            <span className="board-who">
              <b>{r.name}</b>
              <small>
                In {money(r.buyIn)} · {live ? 'now' : 'out'} {money(r.stack)}
              </small>
            </span>
            <b className={`board-net ${r.net > 0 ? 'pos' : r.net < 0 ? 'neg' : ''}`}>{signed(r.net)}</b>
          </li>
        ))}
      </ol>

      <h3>{live ? 'If the game ended now' : 'Who pays who'}</h3>
      {pays.length === 0 ? (
        <p className="muted">Everyone is even. Nobody owes anything.</p>
      ) : (
        <ul className="pays">
          {pays.map((p, i) => (
            <li key={i} className={p.from === mine || p.to === mine ? 'me' : ''}>
              <span>
                <b>{p.from}</b> <span className="muted">pays</span> <b>{p.to}</b>
              </span>
              <b>{money(p.amount)}</b>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/**
 * One button that copies the results as a chat message, with the message shown
 * underneath. Class names here avoid words like "share", which ad blockers hide.
 */
export function CopyResults({ state }: { state: GameState }) {
  const text = resultsText(state);
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = async () => {
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      // Older browsers and pages without clipboard permission: copy from a hidden text box.
      const box = document.createElement('textarea');
      box.value = text;
      box.setAttribute('readonly', '');
      box.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      document.body.appendChild(box);
      box.select();
      box.setSelectionRange(0, text.length);
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      box.remove();
    }
    setStatus(ok ? 'copied' : 'failed');
    setTimeout(() => setStatus('idle'), 3000);
  };
  return (
    <section className="tally">
      <button className={`btn primary tally-copy ${status === 'copied' ? 'done' : ''}`} onClick={copy}>
        {status === 'copied' ? 'Copied ✓ — paste it into any chat' : 'Copy results'}
      </button>
      <span className="tally-live" role="status" aria-live="polite">
        {status === 'failed' ? 'Could not copy automatically. Press and hold the text below to copy it.' : ''}
      </span>
      <pre className="tally-msg" aria-label="The text that gets copied">
        {text}
      </pre>
    </section>
  );
}

export function Ended({ state, you }: { state: GameState; you?: string | null }) {
  return (
    <div className="screen ended">
      <h2>Game over</h2>
      <p className="muted">Final tally for game {state.code}.</p>
      <Standings state={state} you={you} />
      <CopyResults state={state} />
      <a className="btn new-game" href="/">
        New game
      </a>
    </div>
  );
}
