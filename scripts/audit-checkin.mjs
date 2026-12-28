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
test('the PEA amount is the balance logged this cycle, with nothing taken off', () => {
  const row = (date, delta) => ({ date: date + 'T11:00:00', delta });
  const spent = [tx('12/04/2026, 09:00', -400, 'Out of budget', 'Coat')];
  const pea = (history, now = '2026-12-24T10:00:00', storage) => {
    const p = load(now, storage);
    p.applySnapshotData({ transactions: spent, balances, budgets, savingsProfile: history && { history } });
    return { amount: p.peaBuffer(), note: p.peaBufferNote(p.peaBuffer()) };
  };
  assert.equal(pea([row('2026-10-28', 700), row('2026-11-26', 640)]).amount, 640, 'an edited entry, without the cycle before');
  assert.equal(pea([row('2026-11-26', 600), row('2026-12-07', -50), row('2026-12-23', 40)]).amount, 590, 'separate withdrawal and top-up');
  const next = '2026-12-28T10:00:00';
  assert.equal(pea([row('2026-11-26', 640), row('2026-12-26', 610)], next).amount, 610);
  assert.equal(pea([row('2026-11-26', 640), row('2026-12-26', 610), row('2026-12-27', -640)], next).amount, 610, 'last money moved to the PEA');
  const none = pea([row('2026-11-26', 640)], next);
  assert.equal(none.amount, null);
  assert.match(none.note, /No buffer logged this cycle yet.*640.*26 Nov/);
  assert.equal(pea([]).amount, null);
  assert.match(pea(null).note, /could not be read/);
  const late = { dashboard_spend_cycle: '{"start":"2026-11-27","end":"2026-12-26"}', dashboard_paydays_extra: '["2026-11-27","2026-12-26"]' };
  assert.equal(pea([row('2026-10-28', 700), row('2026-11-26', 640)], undefined, late).amount, 640, 'cycle dates entered a little after payday');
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
  assert.equal(Math.round(p.projectWealth(1, 10, 0)[1].nw), 1100);
  p.STATE.livretA = 1000;
  assert.equal(p.projectWealth(2, 0, 100)[2].nw.toFixed(2), (1000 + 2400 + 1000 * 1.017 ** 2).toFixed(2));
});
test('savings per month count deposits, not transfers between accounts, gains or interest', () => {
  const p = load('2026-03-10T10:00:00');
  p.applyBalancesPayload({
    ...balances, livretA: 4800, updatedAt: '2026-03-10T07:00:00Z', balanceDate: '2026-03-09T18:00:00Z',
    peaContributions: [{ date: '2026-01-28', amount: 500 }, { date: '2026-02-25', amount: 3000 }],
    livretDaily: [
      { date: '2025-11-20', balance: 7000 }, { date: '2025-12-31', balance: 7300, interest: 200 },
      { date: '2026-01-05', balance: 7000 }, { date: '2026-02-25', balance: 4500 },
    ],
  });
  const months = p.monthlySavings();
  assert.equal(months.map(m => `${p.toISODateLocal(new p.Date(m.at)).slice(0, 7)} ${m.total}${m.partial ? ' partial' : ''}`).join(', '),
    '2025-12 100, 2026-01 200, 2026-02 500, 2026-03 300 partial');
  assert.equal(Math.round(p.savingsSummary('1y').average), 267);
  p.STATE.bankSyncedAt = '2026-02-28T18:00:00Z';
  assert.equal(p.monthlySavings().pop().partial, true, 'February stays open until the bank is read in March');
  p.STATE.livretDaily = [];
  assert.equal(p.savingsSummary('1y').average, null);
});
/** 2027 starts at 21 000: PEA 12 000, Livret A 8 000, PEE 1 000. */
const inYear = (now, { pea, livretA, deposits = [], movements = [] }, storage) => {
  const p = load(now, storage);
  p.applyBalancesPayload({
    ...balances, pea, livretA, updatedAt: now, balanceDate: now,
    nwHistory: [{ date: '2026-12-30', nw: 20900 }, { date: '2026-12-31', nw: 21000 }, { date: '2027-01-01', nw: 21050 }],
    peaContributions: [...balances.peaContributions, ...deposits.map(([date, amount]) => ({ date, amount }))],
    livretDaily: [{ date: '2026-11-20', balance: 7900 }, { date: '2026-12-22', balance: 8000 }, ...movements.map(([date, balance]) => ({ date, balance }))],
  });
  return p.yearTarget();
};
test('before the year starts, the target builds on today with the default plan', () => {
  const p = load('2026-12-24T10:00:00');
  p.applyBalancesPayload(balances);
  const t = p.yearTarget();
  assert.equal(t.year, 2027);
  assert.equal(t.started, false);
  // 12 deposits of 750 at the end of each month, 10% a year.
  const grown = 12000 * 1.1 + 750 * 0.1 / (1.1 ** (1 / 12) - 1);
  assert.equal(t.goal.toFixed(2), (grown + 8200 * 1.017 + 1000).toFixed(2));
  assert.equal(t.goal.toFixed(2), p.projectWealth(1, 10, 750)[1].nw.toFixed(2), 'same as the projection');
  const q = load('2026-12-24T10:00:00', { dashboard_target_monthly: '1000', dashboard_target_rate: '0' });
  q.applyBalancesPayload(balances);
  assert.equal(Math.round(q.yearTarget().goal), Math.round(21200 + 12000 + 8200 * 0.017));
});
test('during the year the target stays put, and savings and market are measured apart', () => {
  const january = inYear('2027-01-20T10:00:00', { pea: 12000, livretA: 8000 });
  assert.equal(january.started, true);
  assert.equal(january.startNw, 21000);
  assert.equal(january.due.saved, 0, 'the running month is not late');
  assert.equal(january.saved, 0);
  assert(january.gap < 0 && january.gap > -120, 'only the market part is due');

  const deposits = [['2027-01-28', 750], ['2027-02-25', 600]];
  const march = inYear('2027-03-20T10:00:00', { pea: 13850, livretA: 8000, deposits });
  assert.equal(march.goal, january.goal);
  assert.equal(march.saved, 1350);
  assert.equal(march.due.saved, 1500);
  assert.equal(march.growth, 500);
  assert.equal(march.gap.toFixed(6), (march.saved - march.due.saved + march.growth - march.due.growth).toFixed(6));

  const paid = inYear('2027-03-29T10:00:00', { pea: 14850, livretA: 8000, deposits: [...deposits, ['2027-03-28', 1000]] });
  assert.equal(paid.due.saved, 2250, 'only the planned amount counts for this month, the rest is ahead');
  assert.equal(paid.saved - paid.due.saved, 100);
  const withdrawn = inYear('2027-01-20T10:00:00', { pea: 12000, livretA: 7500, movements: [['2027-01-15', 7500]] });
  assert.equal(withdrawn.saved - withdrawn.due.saved, -500);
});
test('monthly progress counts savings against the monthly amount', () => {
  const p = load('2027-04-10T10:00:00');
  p.applyBalancesPayload({
    ...balances, pea: 14100, livretA: 7900, updatedAt: '2027-04-10T07:00:00Z', balanceDate: '2027-04-10T07:00:00Z',
    nwHistory: [{ date: '2026-12-31', nw: 21000 }],
    peaContributions: ['2027-01-28', '2027-02-26', '2027-04-02'].map((date, i) => ({ date, amount: [750, 1000, 300][i] })),
    livretDaily: [{ date: '2026-11-20', balance: 8000 }, { date: '2027-03-15', balance: 7900 }],
  });
  const m = p.targetMonths(p.yearTarget());
  assert.equal(m.months.length, 12);
  assert.deepEqual(Array.from(m.months.slice(0, 5), x => x.total), [750, 1000, -100, 300, null]);
  assert.deepEqual(Array.from(m.months.slice(0, 5), x => x.reached), [true, true, false, false, false]);
  assert.deepEqual(Array.from(m.months.slice(0, 5), x => x.share), [1, 1000 / 750, 0, 0.4, 0]);
  assert.match(p.progressRing(m.months[1]), /reached.*ring-lap.*133%/);
  assert.doesNotMatch(p.progressRing(m.months[0]), /ring-lap/);
  assert.match(p.progressRing(m.months[2]), /0%/);
  assert.equal(m.over.length, 3, 'the running month is not over');
  assert.equal(m.running.total, 300);
  assert.match(p.runningMonthBar(p.yearTarget(), m.running), /April:.*€300.*€450.*20 days left/);

  const q = load('2026-12-28T10:00:00');
  q.applyBalancesPayload({ ...balances, livretDaily: [{ date: '2026-10-20', balance: 8000 }, { date: '2026-12-20', balance: 8200 }] });
  const before = q.targetMonths(q.yearTarget());
  assert.equal(before.running.total, 200, 'the running month shows before the year starts');
  assert.equal(before.year, 2026, 'until January, the months of this year');
  assert.deepEqual(Array.from(before.over, x => x.total), [0], 'November');
  assert.match(q.runningMonthBar(q.yearTarget(), before.running), /December:.*3 days left.*does not count toward 2027/);
  q.STATE.livretDaily = [];
  assert.equal(q.targetMonths(q.yearTarget()), null);
});
test('the target waits for a balance of the new year, and rolls over', () => {
  const p = load('2027-01-02T10:00:00');
  p.applyBalancesPayload({ ...balances, updatedAt: '2026-12-31T08:00:00Z' });
  assert.equal(p.yearTarget().started, false);
  assert.equal(inYear('2028-01-03T10:00:00', { pea: 22000, livretA: 8000 }).year, 2028);
  const none = load('2027-02-02T10:00:00');
  none.applyBalancesPayload({ ...balances, updatedAt: '2027-02-02T08:00:00Z', peaContributions: [], livretHistory: [] });
  assert.equal(none.yearTarget(), null, 'no balance from before the year');
});
test('money moved to the PEA leaves out what a Livret A withdrawal paid for', () => {
  const p = load('2026-03-30T10:00:00');
  p.applyBalancesPayload({
    ...balances, livretA: 4000, updatedAt: '2026-03-30T07:00:00Z', balanceDate: '2026-03-29T18:00:00Z',
    peaContributions: [
      { date: '2026-01-28', amount: 40 }, { date: '2026-01-28', amount: 700 },
      { date: '2026-02-26', amount: 500 }, { date: '2026-03-27', amount: 600 },
    ],
    livretDaily: [{ date: '2025-12-20', balance: 5000 }, { date: '2026-01-28', balance: 4300 }, { date: '2026-02-26', balance: 4270 }, { date: '2026-03-05', balance: 4000 }],
  });
  assert.equal(p.monthlySavings().map(m => `${m.fresh}/${m.pea}`).join(' '), '40/740 500/500 600/600');
  const { full, average } = p.savingsSummary('1y', 'fresh');
  assert.equal(full.length + ' ' + average, '2 270');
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
  const names = ['Food & Groceries', 'Other'];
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
test('the slope of a period is its real gain per month, and the smooth trend agrees with it', () => {
  const p = load(0);
  const at = (y, m, d) => +new p.Date(y, m, d);
  const near = (a, b, within, why) => assert(Math.abs(a - b) <= within, `${why}: ${a} is not ${b}`);
  const month = 365.25 / 12;
  // One recorded day in 29, then every day, across clock changes.
  const straight = [];
  for (let i = 0; at(2024, 0, 1 + i) <= at(2025, 5, 1); i += i < 348 ? 29 : 1) straight.push({ x: at(2024, 0, 1 + i), y: 5000 + 20 * i, real: true });
  const days = p.dailyBalances(straight);
  assert.equal(days.length, 1 + p.dayDiff(new Date(straight[0].x), new Date(straight.at(-1).x)), 'one point per day');
  assert.equal(days.at(-1).x, straight.at(-1).x);
  near(p.periodSlope(days).perMonth, 20 * month, 0.01, 'slope');
  for (const d of p.smoothNetWorth(days)) near(d.y, d.balance, 0.01, 'level');

  // 1,000 on the first of each month, and 900 on the very last day.
  const steps = [];
  for (let i = 0; at(2024, 0, 1 + i) <= at(2025, 5, 15); i++) {
    const day = new Date(at(2024, 0, 1 + i));
    steps.push({ x: +day, y: 1000 * ((day.getFullYear() - 2024) * 12 + day.getMonth()), real: true });
  }
  steps.at(-1).y += 900;
  const all = p.dailyBalances(steps);
  for (const count of [92, 366, all.length]) {
    const period = all.slice(-count);
    const { gain, perMonth } = p.periodSlope(period);
    assert.equal(gain, period.at(-1).balance - period[0].balance);
    near(perMonth, gain / ((count - 1) / month), 0.01, 'gain over the months');
    const trend = p.smoothNetWorth(period);
    near(trend[0].y, period[0].balance, 0.01, 'starts at the real balance');
    near(trend.at(-1).y, period.at(-1).balance, 0.01, 'ends at the real balance');
    near((trend.at(-1).y - trend[0].y) / (count - 1) * month, perMonth, 0.01, 'same slope');
  }

  // Days on an unrecorded stretch are marked, the recorded ends are not.
  const gap = p.dailyBalances([{ x: at(2024, 0, 1), y: 1, real: true }, { x: at(2024, 2, 1), y: 2, real: true, gap: true }]);
  assert.deepEqual([gap[0].real, gap[1].real, gap.at(-1).real], [true, false, true]);
  assert.equal(p.dailyBalances([]).length, 0);
  assert.equal(p.periodSlope(gap.slice(0, 1)), null);
  assert.equal(p.smoothNetWorth(days.slice(0, 31)).length, 0, 'under a month');
});
test('what was saved since a day matches the monthly savings', () => {
  const p = load('2026-12-24T10:00:00');
  p.applySnapshotData({ transactions: [], balances: { ...balances, livretA: 8200,
    peaContributions: [{ date: '2026-01-10', amount: 4000 }, { date: '2026-06-10', amount: 6000 }],
    livretDaily: [{ date: '2025-11-20', balance: 7000 }, { date: '2025-12-31', balance: 7100, interest: 100 },
      { date: '2026-01-10', balance: 5000 }, { date: '2026-09-01', balance: 8000 }] } });
  const since = (y, m, d) => p.savedSince(+new p.Date(y, m, d));
  assert.equal(since(2025, 11, 1), 11100, 'interest left out, the last movement comes from the current balance');
  assert.equal(since(2025, 10, 30), p.monthlySavings().reduce((s, m) => s + m.total, 0));
  assert.equal(since(2026, 0, 9), 11100, 'a deposit after the day counts');
  assert.equal(since(2026, 0, 10), 9200, 'one on the day is already in its balance');
  assert.equal(since(2025, 10, 1), null, 'before the records');
  p.STATE.livretDaily = [];
  assert.equal(since(2026, 0, 1), null);
});
test('inline handlers and looked-up ids exist', () => {
  for (const [, fn] of html.matchAll(/ on\w+="(?:if\([^)]*\))?(\w+)\(/g)) assert(script.includes(`function ${fn}(`), fn);
  const ids = new Set([...html.matchAll(/ id="([\w-]+)"/g)].map(m => m[1]));
  for (const [, id] of script.matchAll(/getElementById\('([\w-]+)'\)/g)) assert(ids.has(id), id);
});

console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
