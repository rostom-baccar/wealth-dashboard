#!/usr/bin/env node
/**
 * Self-audit: runs the dashboard's own script from index.html against made-up data and a fixed clock.
 * Exit 0 = clean. Exit 1 = failures (printed as FAIL lines).
 *
 * Run: node scripts/audit-checkin.mjs
 */
process.env.TZ = 'Europe/Paris';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const html = read('index.html');
const script = html.match(/<script>([\s\S]*)<\/script>\s*<\/body>/)[1];
const start = script.lastIndexOf('/* ── Start ── */');
assert(start > 0, 'start marker missing');

/** The page's functions, with the clock at `now` and the given localStorage. */
function load(now, storage = {}) {
  const store = new Map(Object.entries(storage));
  class Clock extends Date {
    constructor(...a) { if (a.length) super(...a); else super(now); }
    static now() { return +new Date(now); }
  }
  const page = {
    console, Intl, Date: Clock, store,
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
  };
  vm.createContext(page);
  vm.runInContext(script.slice(0, start) + '\n;globalThis.STATE = STATE; globalThis.setLive = v => { live = v; };', page);
  return page;
}

const balances = {
  updatedAt: '2026-12-23T08:00:00Z', pea: 12000, livretA: 8200, pee: 1000, costBasis: 10000, peaMonthly: 700,
  peaContributions: [{ date: '2026-01-10', amount: 4000 }, { date: '2026-06-10', amount: 6000 }],
  livretHistory: [{ from: '01-01-2026', to: '31-01-2026', balance: 9000 }],
};
const tx = (date, amount, category, memo = '') => ({ date, amount, category, memo, type: amount > 0 ? 'Income' : 'Expense' });
const budgets = [{ name: 'Food & Groceries', amount: 330, categories: ['Food', 'Groceries'] }];

let failed = 0;
function test(name, fn) {
  try { fn(); console.log('OK  ' + name); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}
const days = (p, c) => [p.toISODateLocal(c.start), p.toISODateLocal(c.end)].join(' ');

test('pay cycle rolls over after the last known payslip', () => {
  const p = load('2026-12-24T10:00:00');
  assert.equal(days(p, p.resolveSpendCycle(new Date('2027-01-10'))), '2026-12-26 2027-01-26');
});
test('the December cycle starts on the 26th every year, unless you enter a date', () => {
  const p = load('2026-12-24T10:00:00');
  assert.equal(days(p, p.resolveSpendCycle()), '2026-11-25 2026-12-26');
  assert.equal(days(p, p.resolveSpendCycle(new Date('2026-12-26T00:30:00'))), '2026-12-26 2027-01-26');
  assert.equal(days(p, p.resolveSpendCycle(new Date('2025-12-25'))), '2025-11-26 2025-12-26');
  assert.equal(p.toISODateLocal(p.resolveSpendCycle(new Date('2027-12-28')).start), '2027-12-26');
  const q = load('2026-12-24T10:00:00', { dashboard_paydays_extra: '["2026-12-23"]' });
  assert.equal(days(q, q.resolveSpendCycle()), '2026-12-23 2027-01-26');
});
test('an early December salary counts in the cycle that starts on the 26th', () => {
  const p = load('2026-12-24T10:00:00');
  p.applySnapshotData({ transactions: [tx('12/22/2026, 09:00', 3000, 'Salary'), tx('12/22/2026, 10:00', 50, 'Reimbursement'), tx('12/01/2026, 09:00', 2900, 'Salary')], balances });
  assert.equal(p.cycleTotals(p.STATE.transactions).inc, 2950);
  assert.equal(p.cycleIncomeDetail(p.STATE.transactions, new Date('2026-12-28')).inc, 3000);
});
test('left to spend and the PEA amount follow their own budgets', () => {
  const p = load('2026-12-10T10:00:00');
  const own = [
    { name: 'Overall Budget', amount: 1000, categories: ['Rent', 'Food', 'Subscriptions'] },
    { name: 'Boursobank Budget', amount: 300, categories: ['Food'] },
  ];
  const txs = food => [tx('12/02/2026, 09:00', -500, 'Rent'), tx('12/03/2026, 09:00', -food, 'Food'), tx('12/04/2026, 09:00', -400, 'Out of budget', 'Coat')];
  p.applySnapshotData({ transactions: txs(200), balances, budgets: own });
  assert.equal(p.leftToSpend(p.STATE.transactions).left, 300);
  const pea = p.expectedForPea(p.STATE.transactions);
  assert.equal(pea.amount, 500, 'the bill leaves it alone, the one-off does not');
  assert.match(p.peaMoneyNote(pea), /400.* out of budget \(Coat\)/);
  p.applySnapshotData({ transactions: txs(350), balances, budgets: own });
  assert.equal(p.expectedForPea(p.STATE.transactions).amount, 450);
  p.store.set('dashboard_pea_sent', '500');
  assert.equal(p.expectedForPea(p.STATE.transactions).amount, 50);
  p.STATE.budgets = [];
  assert.equal(p.leftToSpend([]), null);
  assert.equal(p.expectedForPea([]), null);
});
test('the PEA amount starts from the buffer logged this cycle', () => {
  const p = load('2026-12-24T10:00:00');
  const own = [{ name: 'Boursobank Budget', amount: 300, categories: ['Food'] }];
  const pea = history => {
    p.applySnapshotData({ transactions: [], balances, budgets: own, savingsProfile: history && { boursoLdds: 0, history } });
    const { sent, source } = p.expectedForPea(p.STATE.transactions);
    return `${sent} ${source}`;
  };
  const row = (date, delta) => ({ date: date + 'T11:00:00', delta });
  assert.equal(pea([row('2026-10-28', 700), row('2026-11-26', 640)]), '640 logged', 'an edited entry, without the cycle before');
  assert.equal(pea([row('2026-11-26', 600), row('2026-12-23', 40)]), '640 logged', 'a separate top-up');
  assert.equal(pea([row('2026-11-26', 600), row('2026-11-27', -700)]), '600 logged', 'money moved out');
  assert.equal(pea([row('2026-10-28', 700)]), '900 usual');
  assert.match(p.peaMoneyNote(p.expectedForPea([])), /no buffer logged/);
  assert.equal(pea([]), '900 usual');
  assert.equal(pea(null), '900 unread');
  const q = load('2026-12-27T10:00:00');
  q.applySnapshotData({ transactions: [], balances, budgets: own, savingsProfile: { history: [row('2026-11-26', 640), row('2026-12-26', 610)] } });
  assert.equal(q.expectedForPea([]).sent, 610);
  const late = load('2026-12-24T10:00:00', { dashboard_spend_cycle: '{"start":"2026-11-27","end":"2026-12-26"}', dashboard_paydays_extra: '["2026-11-27","2026-12-26"]' });
  late.applySnapshotData({ transactions: [], balances, budgets: own, savingsProfile: { history: [row('2026-10-28', 700), row('2026-11-26', 640)] } });
  assert.equal(late.expectedForPea([]).sent, 640, 'cycle dates entered a little after payday');
});
test('payday itself starts the new cycle', () => {
  const p = load(0);
  assert.equal(days(p, p.resolveSpendCycle(new Date('2026-11-24T23:00:00'))), '2026-10-27 2026-11-25');
  assert.equal(days(p, p.resolveSpendCycle(new Date('2026-11-25T01:00:00'))), '2026-11-25 2026-12-26');
});
test('manual dates do not leak into the previous cycle', () => {
  const p = load('2026-12-24T10:00:00', { dashboard_spend_cycle: '{"start":"2026-12-23","end":"2027-01-27"}' });
  const cycle = p.resolveSpendCycle();
  assert.equal(days(p, cycle), '2026-12-23 2027-01-27');
  assert.equal(p.toISODateLocal(p.resolveSpendCycle(new Date(+cycle.start - 1)).end), '2026-12-26');
  assert.equal(p.toISODateLocal(p.resolveSpendCycle(new Date('2026-12-21')).start), '2026-11-25');
});
test('dates you entered are pointed out while they change the cycle', () => {
  const at = (now, start, end) => load(now, start && {
    dashboard_spend_cycle: JSON.stringify({ start, end }), dashboard_paydays_extra: JSON.stringify([start, end]) }).enteredDatesNote();
  assert.equal(at('2026-12-24T10:00:00'), '');
  assert.equal(at('2026-12-24T10:00:00', '2026-11-25', '2026-12-26'), '', 'same as automatic');
  assert.match(at('2026-12-24T10:00:00', '2026-11-30', '2026-12-26'), /30 Nov .*Automatic dates: 25 Nov/);
  assert.equal(at('2026-12-27T10:00:00', '2026-11-30', '2026-12-26'), '', 'no effect on the next cycle');
  assert.match(at('2026-12-30T10:00:00', '2026-11-30', '2026-12-28'), /28 Dec .*Automatic dates: 26 Dec/, 'still in effect in the next cycle');
});
test('clock change does not lose a day', () => {
  const p = load('2027-04-05T10:00:00', { dashboard_spend_cycle: '{"start":"2027-03-25","end":"2027-04-27"}' });
  assert.equal(p.cycleTotals([]).daysLeft, 22);
  assert.equal(p.dayDiff(p.parseISODateLocal('2027-03-25'), p.parseISODateLocal('2027-04-05')), 11);
});
test('expected salary counts until the real one is booked, and only in the running cycle', () => {
  const p = load('2026-12-28T10:00:00');
  const past = [tx('12/01/2026, 09:00', 3000, 'Salary'), tx('11/01/2026, 09:00', 3000, 'Salary')];
  p.applySnapshotData({ transactions: past, balances });
  assert.equal(p.cycleTotals(p.STATE.transactions).inc, 3000);
  assert.equal(p.cycleTotals(p.STATE.transactions).expected, true);
  p.applySnapshotData({ transactions: [], balances: { ...balances, monthlyNetIncome: 2500 } });
  assert.equal(p.cycleIncomeDetail([], new Date('2026-12-01')).inc, 0);
  const q = load('2027-01-02T10:00:00');
  q.applySnapshotData({ transactions: [tx('01/01/2027, 09:00', 3100, 'Salary'), ...past], balances });
  assert.equal(q.cycleTotals(q.STATE.transactions).inc, 3100);
  assert.equal(q.cycleTotals(q.STATE.transactions).expected, false);
});
test('Food & Groceries per day', () => {
  const p = load('2026-12-28T10:00:00');
  p.applySnapshotData({
    transactions: [tx('12/28/2026, 09:00', -10, 'Food'), tx('12/26/2026, 09:00', -40, 'Groceries'), tx('12/21/2026, 09:00', -99, 'Food')],
    balances, budgets,
  });
  const f = p.computeFoodGroceries(p.STATE.transactions);
  assert.equal(f.spent, 50);
  assert.equal(f.spentToday, 10);
  assert.equal(f.daysLeft, 29);
  assert.equal(f.perDay, 10);
});
test('saved balances only win over the vault when newer', () => {
  const p = load(0);
  assert.equal(p.isNewerBalance({ date: '2026-12-23' }, { updatedAt: '2026-11-19' }), true);
  assert.equal(p.isNewerBalance({ date: '2026-11-19' }, { updatedAt: '2026-12-23' }), false);
  assert.equal(p.isNewerBalance({}, { updatedAt: '2026-12-23' }), false);
});
test('cleared staging replaces an old value', () => {
  const p = load(0);
  p.applyBalancesPayload({ boursoLdds: 900 });
  p.applyBalancesPayload({ pea: 1 });
  assert.equal(p.STATE.boursoLdds, 900);
  p.applyBalancesPayload({ boursoLdds: null });
  assert.equal(p.STATE.boursoLdds, null);
});
test('history marks estimates and never logs them as real', () => {
  const p = load('2026-12-24T10:00:00');
  p.applySnapshotData({ transactions: [], balances });
  p.recordNwSnapshot();
  const log = p.readNwLog();
  assert.deepEqual(Array.from(log, e => p.localDayStr(new p.Date(e.at)) + ' ' + e.nw), ['2026-12-23 21200']);
  const h = p.wealthHistorySeries();
  assert.deepEqual(Array.from(h, x => x.real), [false, false, false, true, true]);
  assert.equal(h[0].pea, 4800);
  assert(h[2].nw > 12000 + 8200 + 1000 && h[2].nw < 12000 + 9000 + 1000);
  assert.equal(load('2026-12-24T10:00:00').computeHeroNwBoost(), null);
  p.store.clear();
  assert.equal(p.computeHeroNwBoost(), null, 'an estimate is never a comparison');
});
test('Finary history drives the change and beats the browser log', () => {
  const at = s => +new Date(s + 'T00:00:00');
  const p = load('2026-12-24T10:00:00', { dashboard_nw_log: JSON.stringify([{ at: at('2026-11-24'), nw: 1 }]) });
  p.applySnapshotData({
    transactions: [],
    balances: { ...balances, nwHistory: [{ date: '2026-11-24', nw: 20200 }, { date: '2026-12-24', nw: 21100 }] },
  });
  const h = p.computeHeroNwBoost();
  assert.equal(h.amount, 1000);
  assert.equal(h.baseline.when, '24 Nov 2026');
});
test('PEA gain matches Finary: shares against their cost, cash left out', () => {
  const p = load(0);
  const peaAlloc = [{ name: 'A', value: 1100, shares: 100, costBasis: 10 }];
  p.applyBalancesPayload({ ...balances, peaAlloc });
  assert.equal(p.peaGain().gain, 100);
  p.applyBalancesPayload({ ...balances, peaAlloc, costBasisFinaryShares: 1002 });
  assert.equal(p.peaGain().gain, 98);
  p.applyBalancesPayload({ ...balances, costBasis: 9966 });
  assert.equal(p.STATE.monthlyCostBasis, 10000);
});
test('statement history replaces estimates, and marks the gap before Finary starts', () => {
  const p = load('2026-12-24T10:00:00');
  p.applySnapshotData({ transactions: [], balances: { ...balances, nwHistory: [
    { date: '2025-12-20', nw: 9000, src: 'statement' }, { date: '2026-01-31', nw: 0, src: 'statement' },
    { date: '2026-07-31', nw: 19000, src: 'statement' }, { date: '2026-10-10', nw: 20000 }, { date: '2026-12-23', nw: 21000 }] } });
  const series = p.wealthHistorySeries();
  assert(series.every(x => x.real), 'no estimate once history is recorded');
  assert.equal(series.length, 6);
  assert.deepEqual(Array.from(series.filter(x => x.gap), x => x.nw), [20000]);
  assert.equal(p.heroCompareBaseline('1y').nw, 9000);
  const note = p.historyNote(series.map(x => ({ ...x, x: x.at })));
  assert.match(note, /31 Jul 2026.*10 Oct 2026/);

  p.applySnapshotData({ transactions: [], balances: { ...balances, nwHistory: [
    { date: '2026-10-09', nw: 19900, src: 'statement' }, { date: '2026-10-10', nw: 20000 }] } });
  assert(p.wealthHistorySeries().every(x => !x.gap), 'statements that run up to Finary leave no gap');
});
test('old estimated log entries are removed once, real ones stay', () => {
  const at = s => +new Date(s + 'T00:00:00');
  const p = load('2026-12-24T10:00:00', {
    dashboard_nw_log: JSON.stringify([{ at: at('2026-06-10'), nw: 5 }, { at: at('2026-11-20'), nw: 20000, pea: 11000 }]),
  });
  p.applySnapshotData({ transactions: [], balances });
  p.dropReconstructedLogEntries();
  assert.deepEqual(Array.from(p.readNwLog(), e => e.nw), [20000]);
  assert.equal(p.computeHeroNwBoost().amount, 1200);
});
test('negative axis values keep their sign', () => assert.match(load(0).fmtAxis(-500), /^−€500$/));
test('wallet text is escaped', () => assert.equal(load(0).esc('<b>&"'), '&lt;b&gt;&amp;&quot;'));
test('dates parse as MM/dd local days', () => {
  const p = load(0);
  assert.equal(p.localDayStr('11/15/2026, 01:18'), '2026-11-15');
  assert.equal(p.localDayStr('2026-01-01'), '2026-01-01');
  assert.match(read('WalletExport.gs'), /'Europe\/Paris',\s*'MM\/dd\/yyyy/);
});
test('chart ticks are evenly spaced calendar dates that fit', () => {
  const p = load(0);
  const ticks = (a, b, n) => Array.from(p.timeTicks(+new Date(a + 'T00:00:00'), +new Date(b + 'T00:00:00'), n), t => p.localDayStr(new p.Date(t)));
  assert.deepEqual(ticks('2026-10-20', '2026-12-24', 6), ['2026-11-01', '2026-11-15', '2026-12-01', '2026-12-15']);
  assert.deepEqual(ticks('2025-12-24', '2026-12-24', 6), ['2026-01-01', '2026-03-01', '2026-05-01', '2026-07-01', '2026-09-01', '2026-11-01']);
  assert.deepEqual(ticks('2020-06-01', '2026-12-24', 4), ['2022-01-01', '2024-01-01', '2026-01-01']);
  assert.deepEqual(ticks('2026-12-20', '2026-12-24', 6), ['2026-12-20', '2026-12-24']);
});
test('amounts keep a readable thousands space', () => assert.equal(load(0).fmt(12650), '€12\u00a0650'));
test('projection uses the chosen yearly rate', () => {
  const p = load(0);
  p.STATE.pea = 1000;
  assert.equal(Math.round(p.projectWealth(1, 0.1, 0)[1].nw), 1100);
});
test('check-in covers surplus, memos and the PEA split', () => {
  const p = load('2026-12-24T10:00:00', {
    dashboard_nw_log: JSON.stringify([{ at: +new Date('2026-11-20T00:00:00'), nw: 20000, pea: 11000, livret: 8000 }]),
  });
  p.applySnapshotData({ transactions: [tx('12/23/2026, 09:00', -60, 'Out of budget', 'Luggage')], balances, budgets });
  const ctx = p.buildCheckinDossier(p.STATE.transactions);
  assert.equal(ctx.labeledAnchors[0].memo, 'Luggage');
  assert.equal(ctx.unbudgetedCats[0].name, 'Out of budget');
  const w = ctx.wealthDecomposition;
  assert.equal(w.peaDeltaEur, 1000);
  assert.equal(w.peaMarkToMarketEur, 1000);
  assert.match(p.localCheckinText(ctx), /Luggage/);
  assert.match(p.buildCheckinPrompt(ctx), /controllablePerfEur/);
});
test('model thoughts are never shown', () => {
  assert.equal(load(0).extractGeminiText({ candidates: [{ content: { parts: [{ text: 'hm', thought: true }, { text: 'Answer' }] } }] }), 'Answer');
});
test('source labels tell apart working, old and failed', () => {
  const url = { wallet_export_webapp_url: 'https://example.com/exec' };
  const p = load('2026-12-24T10:00:00+01:00', url);
  const names = ['Overall Budget', 'Boursobank Budget', 'Food & Groceries'];
  const good = {
    transactions: [tx('12/23/2026, 09:00', -10, 'Food')], refreshMeta: { walletUpdatedAt: '2026-12-24T07:00:00Z' },
    budgets: names.map(name => ({ name, amount: 100, categories: ['Food'] })),
    balances: { ...balances, balanceDate: '2026-12-23T05:00:00Z', nwHistory: [{ date: '2026-12-23', nw: 21000 }] },
    savingsProfile: { history: [] },
  };
  const tones = () => Object.fromEntries(p.dataSources().map(s => [s.id, s.tone]));
  const all = { drive: 'ok', finary: 'ok', banks: 'ok', spending: 'ok', budgets: 'ok', history: 'ok' };
  p.setLive({ state: 'ok', at: +new Date('2026-12-24T10:00:00+01:00') });
  p.applySnapshotData(good);
  assert.deepEqual(tones(), all);
  p.applySnapshotData({ ...good, savingsProfile: null });
  assert.deepEqual(tones(), { ...all, spending: 'warn' }, 'the PEA buffer could not be read');
  p.applySnapshotData({ ...good, refreshMeta: { walletUpdatedAt: '2026-12-20T07:00:00Z' }, budgets: good.budgets.slice(1),
    balances: { ...good.balances, updatedAt: '2026-12-22T08:00:00Z', balanceDate: '2026-12-19T05:00:00Z', nwHistory: [{ date: '2026-12-20', nw: 1 }] } });
  assert.deepEqual(tones(), { drive: 'ok', finary: 'warn', banks: 'warn', spending: 'warn', budgets: 'warn', history: 'warn' });

  const q = load('2026-12-24T10:00:00+01:00');
  q.applySnapshotData({ transactions: [], balances: {} });
  assert.deepEqual(Array.from(q.dataSources(), s => s.id + ' ' + s.tone), ['drive err', 'finary err', 'spending err', 'budgets err', 'history err']);

  p.applySnapshotData(good);
  p.setLive({ state: 'idle' });
  assert.deepEqual(tones(), { ...all, drive: 'warn' });
  p.setLive({ state: 'failed', message: 'the address could not be loaded', fromScript: false });
  assert.deepEqual(tones(), { ...all, drive: 'err' });
  p.setLive({ state: 'failed', message: 'wallet-database not found in x', fromScript: true });
  assert.deepEqual(tones(), { ...all, drive: 'err', spending: 'err' });
});
test('a reload without balances keeps the date of the ones still shown', () => {
  const p = load(0);
  p.applyBalancesPayload(balances);
  p.applySnapshotData({ transactions: [], balances: {} });
  assert.equal(p.STATE.pea, 12000);
  assert.equal(p.STATE.balanceDate, balances.updatedAt);
  assert.equal(p.STATE.finaryMissing, true);
});
test('inline handlers and looked-up ids exist', () => {
  for (const [, fn] of html.matchAll(/ on\w+="(?:if\([^)]*\))?(\w+)\(/g)) assert(script.includes(`function ${fn}(`), fn);
  const ids = new Set([...html.matchAll(/ id="([\w-]+)"/g)].map(m => m[1]));
  for (const [, id] of script.matchAll(/getElementById\('([\w-]+)'\)/g)) assert(ids.has(id), id);
});

console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
