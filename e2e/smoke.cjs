/**
 * End-to-end smoke test: one real browser as the host plus players driven
 * straight over the websocket. Needs the dev server running and Playwright:
 *
 *   npm run dev            (in one terminal)
 *   npm run e2e            (in another)
 *
 * BASE_URL overrides the server address; SHOTS=<dir> saves screenshots.
 */
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5173';
const SHOTS = process.env.SHOTS || null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(name);
}
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(150);
  }
  return false;
}

/** A player without a browser: joins and, if `auto`, calls or checks on its turn. */
function bot(code, name, token, auto = true) {
  const b = { name, id: null, state: null, error: null, auto, ws: new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws/${code}`) };
  b.send = (action) => b.ws.send(JSON.stringify({ t: 'action', action }));
  b.ws.onopen = () => b.ws.send(JSON.stringify({ t: 'hello', token, name, create: false }));
  b.ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.t === 'welcome') b.id = m.you;
    if (m.t === 'error') b.error = m.message;
    if (m.t === 'state') {
      b.state = m.state;
      if (b.auto && m.state.hand && m.state.hand.toAct === b.id) setTimeout(() => b.send({ type: 'call' }), 250);
    }
  };
  return b;
}
const tok = (n) => `e2e-token-${n}-${'x'.repeat(24)}`;

(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true });
  const host = await ctx.newPage();
  const pageErrors = [];
  host.on('pageerror', (e) => pageErrors.push(e.message));
  host.on('dialog', (d) => d.accept());
  const shot = async (name) => SHOTS && host.screenshot({ path: `${SHOTS}/${name}.png` });

  await host.goto(BASE);
  await host.fill('input', 'Theon');
  await host.click('text=Create new game');
  await host.waitForSelector('.big-code');
  const code = await host.textContent('.big-code');
  const alice = bot(code, 'Alice', tok('a'));
  const bob = bot(code, 'Bob', tok('b'));
  let cara = bot(code, 'Cara', tok('c'));
  await host.waitForSelector('text=Players (4)');

  // --- a removed player who comes back is re-added instead of being stuck
  await host.locator('[aria-label="Remove Cara"]').click();
  await host.waitForSelector('text=Players (3)');
  cara.ws.close();
  cara = bot(code, 'Cara', tok('c'));
  check('removed player can rejoin', await until(() => host.locator('text=Players (4)').count()), 'same phone, same link');
  check('rejoined player is in the game state', await until(() => cara.state && cara.state.players.some((p) => p.id === cara.id)));

  await host.click('text=Start game');
  await host.waitForSelector('.pot-total');
  check('game starts with 4 players dealt in', await until(() => alice.state?.hand?.inHand.length === 4));

  // --- lock the room, then let a stranger in and remove them
  const hostBtn = 'button:has-text("Host")';
  await host.click(hostBtn);
  await host.click('.seg button:has-text("Locked")');
  await until(() => alice.state.settings.locked === true);
  const blocked = bot(code, 'Stranger', tok('s1'));
  check('locked game refuses newcomers', await until(() => /locked/.test(blocked.error || '')), blocked.error || 'no error');
  await host.click(`.seg button:has-text("Can join")`);
  await until(() => !alice.state.settings.locked);
  const stranger = bot(code, 'Stranger', tok('s2'));
  await until(() => alice.state.players.length === 5);
  await host.click('[aria-label="More for Stranger"]');
  await shot('host-panel');
  await host.click('.host-more button:has-text("Remove")');
  check('host can remove an unseated newcomer mid-game', await until(() => alice.state.players.length === 4));
  check('host panel offers hand-over and chip moves', (await host.locator('[aria-label^="More for"]').count()) === 4);
  await host.click('[aria-label="More for Alice"]');
  check('row menu shows Make host and Move chips', (await host.locator('.host-more button:has-text("Make host")').count()) === 1 && (await host.locator('.host-more button:has-text("Move chips")').count()) === 1);
  await host.locator('.sheet [aria-label="Close"]').click();

  // --- undo: the host folds by mistake and takes it back
  await host.waitForSelector('.actions button:has-text("Fold")', { timeout: 20000 });
  await host.click('.actions button:has-text("Fold")');
  check('fold registered', await until(() => alice.state.hand === null || alice.state.hand.folded.length === 1 || alice.state.log.some((l) => /Theon folds/.test(l))));
  for (const b of [alice, bob, cara]) b.auto = false; // freeze the table so the undo target is stable
  await sleep(600);
  await host.click(hostBtn);
  const undoText = await host.locator('.btn.undo small').textContent();
  await shot('undo');
  await host.click('.btn.undo');
  check('undo rolls the game back', await until(() => alice.state.log[alice.state.log.length - 1].startsWith('Host undid:')), `undid "${undoText}"`);
  await host.locator('.sheet [aria-label="Close"]').click();
  for (const b of [alice, bob, cara]) b.auto = true;

  // --- rename and sit out from Sound & display
  await host.click('[aria-label="Sound and display"]');
  await host.fill('.sheet .inline-field input', 'Theo');
  await host.click('.sheet button:has-text("Save")');
  check('rename reaches other players', await until(() => alice.state.players.some((p) => p.name === 'Theo')));
  await host.click('.sheet .seg button:has-text("Sit out")');
  check('sit out is recorded', await until(() => alice.state.players.find((p) => p.name === 'Theo')?.sittingOut === true));
  await shot('prefs');
  await host.locator('.sheet [aria-label="Close"]').click();

  // --- host take-over: refused while the host is connected, allowed once they are gone
  alice.error = null;
  alice.send({ type: 'claimHost' });
  check('take-over refused while host is online', await until(() => /still connected/.test(alice.error || '')));
  await ctx.close();
  await sleep(21000);
  alice.send({ type: 'claimHost' });
  check('take-over works after the host drops', await until(() => alice.state.hostId === alice.id));

  check('no script errors in the browser', pageErrors.length === 0, pageErrors.join(' | '));
  for (const b of [alice, bob, cara, stranger, blocked]) b.ws.close();
  await browser.close();
  console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nAll checks passed');
  process.exit(failures.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
