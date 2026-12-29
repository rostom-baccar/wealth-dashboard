#!/usr/bin/env node
/**
 * Browser audit: opens the real page in Chrome with made-up data and clicks through it.
 * audit-checkin.mjs covers the sums. This covers unlock, tabs, charts, layout and page errors.
 * Your real vault, passphrase and API keys are never read.
 *
 * Run (needs Google Chrome):
 *   npm install --no-save playwright-core
 *   node scripts/audit-browser.mjs [folder for screenshots]
 */
import assert from 'node:assert/strict';
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright-core';

const html = fs.readFileSync(new URL('../index.html', import.meta.url));
const shots = process.argv[2];
if (shots) fs.mkdirSync(shots, { recursive: true });

const PASS = 'made-up-passphrase';
const NOW = new Date('2026-12-24T10:00:00+01:00');
const day = n => new Date(+NOW - n * 86400000).toISOString().slice(0, 10);
const tx = (date, amount, category, memo) => ({ date, amount, category, memo, type: amount > 0 ? 'Income' : 'Expense' });

/** Same shape as the real snapshot. One memo holds HTML, to prove it is shown as text. */
const snapshot = {
  lastSync: day(0) + 'T07:00:00Z',
  transactions: [
    ...Array.from({ length: 120 }, (_, i) => tx(day(i * 3), -(12 + (i % 7) * 5), i % 2 ? 'Food' : 'Groceries', 'Shop ' + i)),
    ...Array.from({ length: 12 }, (_, i) => tx(day(29 + i * 30), 2500, 'Salary', 'Salary')),
    tx(day(0), -9, 'Food', '<img src=x onerror="window.injected=1">'),
  ],
  balances: {
    updatedAt: day(0) + 'T08:00:00Z', pea: 12000, livretA: 8200, pee: 1000, checking: null, costBasis: 10000, peaMonthly: 700,
    peaAlloc: [{ name: 'Made-up World ETF', value: 12000, shares: 100, costBasis: 100 }],
    peaContributions: [{ date: '2026-01-10', amount: 4000 }, { date: '2026-06-10', amount: 6000 }],
    livretHistory: [{ from: '01-01-2026', to: '31-01-2026', balance: 9000 }],
    livretDaily: Array.from({ length: 13 }, (_, i) => ({ date: day((12 - i) * 30), balance: 5000 + i * 250 + (i === 12 ? 200 : 0) })),
    nwHistory: Array.from({ length: 24 }, (_, i) => ({ date: day((23 - i) * 15), nw: 15000 + i * 270 })),
  },
  budgets: [{ name: 'Food & Groceries', amount: 330, categories: ['Food', 'Groceries'] }],
};

/** Same encryption as seal_vault.py. */
function seal(data) {
  const salt = randomBytes(16), iv = randomBytes(12), iter = 250000;
  const cipher = createCipheriv('aes-256-gcm', pbkdf2Sync(PASS, salt, iter, 32, 'sha256'), iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
  const b64 = b => b.toString('base64');
  return JSON.stringify({ v: 1, iter, salt: b64(salt), iv: b64(iv), tag: b64(cipher.getAuthTag()), ct: b64(ct) });
}
const vault = seal(snapshot);

// Serves only the page and the made-up vault, so the real one cannot be opened by mistake.
const server = http.createServer((req, res) => {
  const name = req.url.split('?')[0];
  if (name === '/') res.writeHead(200, { 'content-type': 'text/html', 'last-modified': 'Thu, 24 Dec 2026 08:00:00 GMT' }).end(html);
  else if (name === '/data/wallet-snapshot.enc') res.writeHead(200).end(vault);
  else res.writeHead(name === '/favicon.ico' ? 204 : 404).end();
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({ channel: 'chrome' });

let failed = 0;
const running = [];
/** Each check has its own browser profile, so they run at the same time. */
const test = (...args) => running.push(run(...args));
async function run(name, viewport, fn) {
  const context = await browser.newContext({ viewport, timezoneId: 'Europe/Paris', locale: 'en-GB' });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  // The clock starts here and keeps running: charts need it to animate in.
  await page.clock.setSystemTime(NOW);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  try {
    await page.goto(url);
    await fn(page);
    assert.deepEqual(errors, [], 'errors on the page');
    console.log('OK  ' + name);
  } catch (e) {
    const n = ++failed;
    console.log(`FAIL ${name}: ${e.message}`);
    if (shots) await page.screenshot({ path: path.join(shots, `fail-${n}.png`) });
  }
  await context.close();
}
async function unlock(page, pass = PASS) {
  await page.getByLabel('Passphrase').fill(pass);
  await page.getByRole('button', { name: 'Unlock' }).click();
}
const drawn = (page, id) => page.waitForFunction(id => {
  const c = document.getElementById(id);
  return c?.width > 0 && c.getContext('2d').getImageData(0, 0, c.width, c.height).data.some(v => v);
}, id);

const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };

test('a wrong passphrase shows no figures', DESKTOP, async page => {
  await unlock(page, 'wrong');
  await page.getByText('Wrong passphrase').waitFor();
  assert.equal(await page.locator('#app-shell').count(), 0);
});

for (const [device, size] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  test(`${device}: every tab opens, draws its charts and fits the screen`, size, async page => {
    await unlock(page);
    const total = (await page.locator('#nw-hero-val').textContent()).replace(/\D/g, '');
    assert.equal(total, '21200');
    for (const [tab, charts] of [['Overview', ['wealthChart', 'savingsChart']], ['Spend', []], ['Target', ['targetChart']]]) {
      await page.getByRole('tab', { name: tab }).click();
      for (const id of charts) await drawn(page, id);
      const extra = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert(extra <= 0, `${tab} is ${extra}px wider than the screen`);
      if (shots) await page.screenshot({ path: path.join(shots, `${device}-${tab.toLowerCase()}.png`), fullPage: true });
    }
  });
}

for (const [device, size] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  test(`${device}: Smooth shows the growth and its parts, survives a reload and hides amounts`, size, async page => {
    await unlock(page);
    const smooth = page.getByRole('button', { name: 'Smooth' });
    const head = page.locator('#slope-head');
    assert.equal(await head.isVisible(), false);
    await smooth.click();
    await drawn(page, 'wealthChart');
    assert.equal(await smooth.getAttribute('aria-pressed'), 'true');
    const extra = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert(extra <= 0, `${extra}px wider than the screen`);
    const heads = new Set();
    for (const range of ['3M', 'Max', '1Y']) {
      await page.locator('#range-row').getByRole('button', { name: range }).click();
      const text = await head.textContent();
      const parts = text.match(/^([+−]€[\d\s]+) growth since \d+ \w+ \d{4} [+−]€[\d\s]+ a month ([+−]€[\d\s]+) saved, ([+−]€[\d\s]+) market gains, interest and PEE\.$/);
      assert(parts, text);
      const [gain, saved, rest] = parts.slice(1).map(v => (v[0] === '−' ? -1 : 1) * v.replace(/\D/g, ''));
      assert.equal(saved + rest, gain, 'the parts add up');
      heads.add(text);
    }
    assert.equal(heads.size, 2, 'the growth follows the range; this history is under a year, so 1Y and Max are the same');
    await page.locator('#wealthChart').hover({ position: { x: 200, y: 100 } });
    await page.waitForFunction(() => wealthChart.tooltip.body?.length);
    const tip = await page.evaluate(() => wealthChart.tooltip.body.flatMap(b => b.lines).join(' | '));
    assert.match(tip, /^Trend €[\d\s]+ \| Balance €[\d\s]+$/);
    if (shots) await page.screenshot({ path: path.join(shots, `${device}-smooth.png`), fullPage: true });
    await page.getByRole('button', { name: 'Projection' }).click();
    assert.equal(await head.isVisible(), false);
    assert.equal(await smooth.isVisible(), false);
    await page.getByRole('button', { name: 'History', exact: true }).click();
    await page.evaluate(() => { anonMode = true; drawWealthChart(); });
    await page.locator('#wealthChart').hover({ position: { x: 150, y: 90 } });
    await page.waitForFunction(() => wealthChart.tooltip.body?.length);
    assert.doesNotMatch(await page.evaluate(() => wealthChart.tooltip.body.flatMap(b => b.lines).join()), /\d/);
    await page.reload();
    await head.waitFor();
  });
}

test('text from a transaction is never run as HTML', DESKTOP, async page => {
  await unlock(page);
  await page.getByRole('tab', { name: 'Spend' }).click();
  await page.locator('#expense-list').getByText('<img src=x').waitFor();
  assert.equal(await page.evaluate(() => window.injected), undefined);
});

test('Remember this device survives a reload, and Lock forgets it', DESKTOP, async page => {
  await unlock(page);
  await page.locator('#app-shell').waitFor();
  await page.waitForFunction(() => localStorage.getItem('dashboard_vault_pass'));
  await page.reload();
  await page.locator('#app-shell').waitFor();
  await page.getByTitle('Lock', { exact: true }).click();
  assert.equal(await page.locator('#app-shell').count(), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem('dashboard_vault_pass')), null);
});

for (const [name, reply, label] of [
  ['loads the new Finary copy once it lands', { state: 'started', before: 'old' }, /ago|just now/],
  ['says when the copy could not start', { state: 'failed', message: 'the token is wrong or was replaced' }, /not updated/],
  ['still works with an Apps Script that cannot sync', undefined, /ago|just now/],
]) {
  test(`Refresh ${name}`, DESKTOP, async page => {
    await unlock(page);
    await page.locator('#app-shell').waitFor();
    await page.evaluate(({ reply, snapshot }) => {
      let polls = 0;
      window.fullLoads = 0;
      getExportWebAppUrl = () => 'https://made-up.invalid/exec';
      const instant = setTimeout;
      window.setTimeout = (fn, ms) => instant(fn, Math.min(ms, 50));
      jsonpRequest = async url => {
        if (url.includes('sync=1')) return { ok: true, finarySync: reply };
        if (url.includes('balances=1')) return { ok: true, finaryUpdatedAt: ++polls > 2 ? 'new' : 'old' };
        fullLoads++;
        const pea = polls > 2 ? 18000 : snapshot.balances.pea;
        return { ...snapshot, balances: { ...snapshot.balances, pea, updatedAt: new Date().toISOString() } };
      };
    }, { reply, snapshot });
    await page.locator('#refresh-btn').click();
    await page.waitForFunction(() => finarySync.state !== 'running' && live.state === 'ok');
    assert.match(await page.locator('[data-source=finary]').textContent(), label);
    const [loads, pea] = await page.evaluate(() => [fullLoads, STATE.pea]);
    assert.deepEqual([loads, pea === 18000], reply?.state === 'started' ? [2, true] : [1, false]);
  });
}

test('Coming back to an open page reloads old data, but not recent data', DESKTOP, async page => {
  await unlock(page);
  await page.locator('#app-shell').waitFor();
  const calls = await page.evaluate(() => {
    let n = 0;
    getExportWebAppUrl = () => 'made-up';
    refreshAll = () => { n++; };
    const back = minutes => {
      live = { state: 'ok', at: Date.now() - minutes * 60000 };
      n = 0;
      document.dispatchEvent(new Event('visibilitychange'));
      return n;
    };
    return [back(1), back(20)];
  });
  assert.deepEqual(calls, [0, 1]);
});

await Promise.all(running);
await browser.close();
server.close();
console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
