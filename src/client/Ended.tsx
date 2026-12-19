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

/** The results as a chat message, with ways to send it. */
export function ShareResults({ state }: { state: GameState }) {
  const text = resultsText(state);
  const [copied, setCopied] = useState(false);
  const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Older browsers and insecure pages: fall back to a hidden text box.
      const box = document.createElement('textarea');
      box.value = text;
      box.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(box);
      box.select();
      document.execCommand('copy');
      box.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  const share = async () => {
    try {
      await navigator.share({ text });
    } catch {
      /* cancelled */
    }
  };
  const encoded = encodeURIComponent(text);
  return (
    <section className="share">
      <h3>Send to the group</h3>
      <pre className="share-text" aria-label="Message that will be sent">
        {text}
      </pre>
      <div className="share-btns">
        {canShare && (
          <button className="btn primary" onClick={share}>
            Share…
          </button>
        )}
        <button className={`btn ${canShare ? '' : 'primary'}`} onClick={copy}>
          {copied ? 'Copied ✓' : 'Copy text'}
        </button>
        <a className="btn" href={`https://wa.me/?text=${encoded}`} target="_blank" rel="noreferrer">
          WhatsApp
        </a>
        <a className="btn" href={`https://t.me/share/url?url=${encodeURIComponent(location.origin)}&text=${encoded}`} target="_blank" rel="noreferrer">
          Telegram
        </a>
      </div>
    </section>
  );
}

export function Ended({ state, you }: { state: GameState; you?: string | null }) {
  return (
    <div className="screen ended">
      <h2>Game over</h2>
      <p className="muted">Final tally for game {state.code}.</p>
      <Standings state={state} you={you} />
      <ShareResults state={state} />
      <a className="btn new-game" href="/">
        New game
      </a>
    </div>
  );
}
