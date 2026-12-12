// The index of a closed segment of always-on recording (shared/segment-index.js, ADR 0008 section 6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const S = require('../shared/sanitize.js');
const P = require('../shared/payload.js');
const X = require('../shared/segment-index.js');

const { typed } = S;
const at = Date.UTC(2026, 11, 8, 0, 15, 0);
const clone = (v) => JSON.parse(JSON.stringify(v));

// A closed segment with two tabs, a memo and an expectation judged NG. Texts and URLs are runs, as recorded.
const rec = {
  id: 'rec-seg-1',
  state: 'stopped',
  tabId: 7,
  tabIds: [7, 9],
  tabOrder: [7, 9],
  startedAt: at,
  endedAt: at + 300000,
  policy: { commercialHosts: [], hostAllowlist: ['example.com'] },
  aliases: { 'https://intranet.corp.invalid': 'site-1.invalid' },
  grantedPatterns: ['https://intranet.corp.invalid/*', 'https://example.com/*'],
  redactions: {},
  webmcpTools: {},
  steps: [
    { type: 'navigate', t: 0, env: 'standard', source: 'unknown', tab: 1, url: ['https://site-1.invalid/list'] },
    { type: 'click', t: 1000, env: 'standard', source: 'user', tab: 1, url: ['https://site-1.invalid/list'], target: { role: 'button', name: ['検索'] } },
    { type: 'navigate', t: 2000, env: 'standard', source: 'unknown', tab: 2, url: ['https://example.com/help'] },
    { type: 'input', t: 3000, env: 'standard', source: 'user', tab: 1, url: ['https://site-1.invalid/list'],
      target: { role: 'searchbox', name: ['検索'] }, value: typed.kept('search', ['週末']) },
    { type: 'note', t: 4000, env: 'standard', source: 'user', kind: 'bug', note: ['並びが崩れる'] },
    { type: 'navigate', t: 5000, env: 'standard', source: 'unknown', tab: 1, url: ['https://site-1.invalid/item/', { redacted: 'id' }] },
    { type: 'click', t: 6000, env: 'standard', source: 'user', tab: 2, url: ['https://example.com/help'], target: { role: 'link', name: ['戻る'] } },
    { type: 'note', t: 7000, env: 'standard', source: 'user', note: ['詳細が開く'], ref: 'E-a1b2c3', verdict: 'ng', actual: ['開かない'] },
    { type: 'notice', t: 8000, env: 'standard', source: 'unknown', tab: 1, url: ['https://site-1.invalid/item/', { redacted: 'id' }], notice: ['保存しました'], level: 'status' }
  ]
};
const env = { browser: ['Chrome 159'], platform: ['macOS'], language: ['ja'] };
const build = (r = rec) => P.buildPayload(clone(r), { generator: 'template', markdown: '' }, env, '2026-12-08T00:20:01.000Z');
const meta = { closeReason: 'duration', groupId: 'rec-grp-1', groupSeq: 2 };

test('the sample segment is a payload that passes the structural check', () => {
  assert.deepEqual(P.checkPayload(build()), []);
});

test('indexOf reads times, pages per tab, counts and notes from the payload only', () => {
  const index = X.indexOf(build(), meta);
  assert.equal(index.schema, 'op-scribe.index/v1');
  assert.equal(index.id, 'rec-seg-1');
  assert.equal(index.startedAt, '2026-12-08T00:15:00.000Z');
  assert.equal(index.endedAt, '2026-12-08T00:20:00.000Z');
  // The last step a person did on a page (t 6000), not the expectation written in the panel after it.
  assert.equal(index.lastUserActivityAt, '2026-12-08T00:15:06.000Z');
  assert.deepEqual([index.closeReason, index.groupId, index.groupSeq], ['duration', 'rec-grp-1', 2]);
  assert.equal(index.trimmed, null);
  assert.deepEqual(index.hosts, [['https://site-1.invalid'], ['https://example.com']]);
  assert.deepEqual(index.pages, [
    { tab: 1, url: ['https://site-1.invalid/list'], from: 1, to: 4, fromT: 0, toT: 3000 },
    { tab: 2, url: ['https://example.com/help'], from: 3, to: 7, fromT: 2000, toT: 6000 },
    { tab: 1, url: ['https://site-1.invalid/item/', { redacted: 'id' }], from: 6, to: 9, fromT: 5000, toT: 8000 }
  ]);
  assert.deepEqual(index.counts, { steps: 9, human: 3, tabs: 2, byType: { navigate: 3, click: 2, input: 1, note: 2, notice: 1 } });
  assert.deepEqual(index.notes, { memos: [5], expectations: [8], ng: [8] });
});

test('a segment with nothing a person did on a page has no lastUserActivityAt', () => {
  const memoOnly = { ...rec, steps: [rec.steps[0], rec.steps[4]] };
  const index = X.indexOf(build(memoOnly), meta);
  assert.equal(index.lastUserActivityAt, null);
  assert.equal(index.counts.human, 0);
});

test('a URL masked whole adds no host, and a trimmed segment says so', () => {
  const masked = { ...rec, trimmed: 'user', steps: [{ type: 'navigate', t: 0, env: 'standard', source: 'unknown', tab: 1, url: [{ redacted: 'url', as: 'https' }] }] };
  const index = X.indexOf(build(masked), meta);
  assert.deepEqual(index.hosts, []);
  assert.equal(index.trimmed, 'user');
  assert.equal(index.pages.length, 1);
});

test('the index carries no browser-only state', () => {
  const json = JSON.stringify(X.indexOf(build(), meta));
  for (const leak of ['tabId', 'tabOrder', 'aliases', 'grantedPatterns', 'intranet.corp.invalid', 'commercialHosts', 'hostAllowlist']) {
    assert.ok(!json.includes(leak), `index contains ${leak}`);
  }
});

test('checkIndex accepts the index of its payload, read back with its keys in another order', () => {
  const payload = build();
  const index = X.indexOf(payload, meta);
  assert.deepEqual(X.checkIndex(index, payload), []);
  const reordered = Object.fromEntries(Object.entries(clone(index)).reverse());
  assert.deepEqual(X.checkIndex(reordered, payload), []);
});

test('checkIndex refuses what the payload does not hold and closeMeta the worker would not write', () => {
  const payload = build();
  const cases = [
    [(i) => { i.tabIds = [7]; }, 'tabIds'],
    [(i) => { i.hosts.push(['https://intranet.corp.invalid']); }, 'hosts'],
    [(i) => { i.pages[0].url = ['https://site-1.invalid/list?user=someone']; }, 'pages'],
    [(i) => { i.pages[0].title = '注文一覧'; }, 'pages'],
    [(i) => { i.lastUserActivityAt = '2026-12-08T00:19:59.000Z'; }, 'lastUserActivityAt'],
    [(i) => { i.counts.human = 99; }, 'counts'],
    [(i) => { i.notes.ng = []; }, 'notes'],
    [(i) => { i.id = 'rec-other'; }, 'id'],
    [(i) => { i.schema = 'op-scribe.index/v2'; }, 'schema'],
    [(i) => { i.closeReason = 'crash'; }, 'closeReason'],
    [(i) => { i.groupId = 'group one'; }, 'groupId'],
    [(i) => { i.groupSeq = 0; }, 'groupSeq'],
    [(i) => { i.groupSeq = 1.5; }, 'groupSeq']
  ];
  for (const [change, path] of cases) {
    const index = clone(X.indexOf(payload, meta));
    change(index);
    const problems = X.checkIndex(index, payload);
    assert.ok(problems.some((p) => p.path === path), `${path}: ${JSON.stringify(problems)}`);
  }
  assert.deepEqual(X.checkIndex(null, payload), [{ path: '', problem: 'not an object' }]);
  assert.deepEqual(X.checkIndex([], payload), [{ path: '', problem: 'not an object' }]);
});

test('checkIndex refuses the index of a segment that is not closed', () => {
  const open = build({ ...rec, endedAt: null });
  assert.deepEqual(X.checkIndex(X.indexOf(open, meta), open), [{ path: 'endedAt', problem: 'segment not closed' }]);
});

test('closeMeta takes only the values the worker decides', () => {
  for (const reason of X.CLOSE_REASONS) assert.deepEqual(X.closeMetaProblems({ ...meta, closeReason: reason }), []);
  assert.equal(X.closeMetaProblems({ ...meta, groupId: 'rec-' + 'a'.repeat(41) }).length, 1);
  assert.equal(X.closeMetaProblems(undefined).length, 1);
});

test('closeReason values are listed in the order one wins (ADR 0008 section 1)', () => {
  const adr = readFileSync(new URL('../docs/adr/0008-always-on-recording.md', import.meta.url), 'utf8');
  const order = /`closeReason` は、(.+?) の順で決める/.exec(adr)?.[1];
  assert.ok(order, 'ADR 0008 states the order');
  assert.deepEqual([...order.matchAll(/`([a-z-]+)`/g)].map((m) => m[1]), [...X.CLOSE_REASONS]);
});

test('every field of the index names a row of ADR 0003 (rows X1-X4)', () => {
  const adr = readFileSync(new URL('../docs/adr/0003-privacy-guarantee-matrix.md', import.meta.url), 'utf8');
  const rows = new Set([...adr.matchAll(/^\| ([A-Z]\d+) \|/gm)].map((m) => m[1]));
  for (const { path, row } of X.indexRows()) assert.ok(rows.has(row), `${path} names ${row}, which is not in ADR 0003`);
  // And indexOf writes exactly the fields the shape lists, in its order.
  assert.deepEqual(Object.keys(X.indexOf(build(), meta)), Object.keys(X.INDEX_SHAPE));
});

test('the index check shares no judgment with the masking (as checkPayload, ADR 0002 measure 3)', () => {
  const source = readFileSync(new URL('../shared/segment-index.js', import.meta.url), 'utf8');
  assert.ok(!/sanitize/.test(source.replace(/^\s*(?:\/\/|\*).*$/gm, '')), 'segment-index.js uses shared/sanitize.js');
});

test('the best-effort scan reads an index as it reads a payload (the second check at its exits)', () => {
  const payload = build();
  const index = X.indexOf(payload, meta);
  assert.deepEqual(S.finalScan(index, { keywords: ['intranet.corp.invalid'] }), []);
  // A host the payload only ever names by its alias would be found if it got into an index.
  const leaked = clone(index);
  leaked.pages[0].url = ['https://intranet.corp.invalid/list'];
  assert.ok(S.finalScan(leaked, { keywords: [], hosts: ['intranet.corp.invalid'] }).length > 0);
});

test('checkIndex takes only own fields of plain objects: nothing lent by a prototype', () => {
  const payload = build();
  const index = X.indexOf(payload, meta);
  // The whole index lent by a prototype: nothing of it would be saved or scanned.
  assert.deepEqual(X.checkIndex(Object.create(index), payload), [{ path: '', problem: 'not an object' }]);
  // One field lent by a prototype, or missing.
  const lent = Object.assign(Object.create({ hosts: index.hosts }), clone(index));
  delete lent.hosts;
  assert.deepEqual(X.checkIndex(lent, payload), [{ path: '', problem: 'not an object' }]);
  const missing = clone(index);
  delete missing.hosts;
  assert.ok(X.checkIndex(missing, payload).some((p) => p.path === 'hosts' && p.problem === 'missing field'));
  const nested = clone(index);
  nested.counts = Object.create(index.counts);
  assert.ok(X.checkIndex(nested, payload).some((p) => p.path === 'counts'));
  // Keys that are a prototype's names, as JSON.parse makes them, are unknown fields like any other.
  const proto = JSON.parse(JSON.stringify(index).replace(/^\{/, '{"__proto__":{"x":1},"constructor":1,'));
  assert.ok(X.checkIndex(proto, payload).some((p) => p.path === '__proto__'));
  assert.ok(X.checkIndex(proto, payload).some((p) => p.path === 'constructor'));
  // What passes is what is saved: the same after a JSON round trip.
  assert.deepEqual(X.checkIndex(JSON.parse(JSON.stringify(index)), payload), []);
});

test('checkIndex takes only dense arrays: no hole, no named field', () => {
  const payload = build();
  const index = X.indexOf(payload, meta);
  const cases = [
    ['hosts', (i) => { i.hosts = new Array(index.hosts.length); }],
    ['pages', (i) => { i.pages = new Array(index.pages.length); }],
    ['pages', (i) => { i.pages[0].url = new Array(i.pages[0].url.length); }],
    ['notes', (i) => { i.notes.memos = new Array(index.notes.memos.length); }],
    ['hosts', (i) => { i.hosts.extra = 'https://intranet.corp.invalid'; }]
  ];
  for (const [path, change] of cases) {
    const forged = clone(index);
    change(forged);
    assert.ok(X.checkIndex(forged, payload).some((p) => p.path === path), `${path} not refused`);
  }
});

test('a time past what a Date holds is refused by name, never a RangeError', () => {
  for (const t of [1e300, Number.MAX_SAFE_INTEGER]) {
    const far = { ...rec, steps: [rec.steps[0], { ...rec.steps[1], t }] };
    const payload = build(far);
    assert.deepEqual(P.checkPayload(payload), [], 'checkPayload bounds t below only');
    assert.throws(() => X.indexOf(payload, meta), { message: X.UNINDEXABLE });
    const index = { ...X.indexOf(build(), meta), id: payload.recording.id };
    assert.deepEqual(X.checkIndex(index, payload), [{ path: 'lastUserActivityAt', problem: 'payload cannot be indexed' }]);
  }
  // At the edge a Date still holds, the index is made.
  const edge = { ...rec, steps: [rec.steps[0], { ...rec.steps[1], t: 8.64e15 - at }] };
  assert.equal(X.indexOf(build(edge), meta).lastUserActivityAt, '+275760-09-13T00:00:00.000Z');
});

test('steps without a tab number (as in a v3 or v4 payload) belong to the page of the one tab', () => {
  const untabbed = { ...rec, steps: rec.steps.filter((s) => s.tab !== 2).map(({ tab, ...s }) => s) };
  const payload = build(untabbed);
  assert.deepEqual(P.checkPayload(payload), []);
  const index = X.indexOf(payload, meta);
  // navigate(1) click(2) input(3) memo(4) navigate(5) expectation(6) notice(7): the memo and the expectation are on no page.
  assert.deepEqual(index.pages.map(({ tab, from, to }) => ({ tab, from, to })), [{ tab: null, from: 1, to: 3 }, { tab: null, from: 5, to: 7 }]);
  assert.deepEqual(X.checkIndex(index, payload), []);
  // The same for a payload that says it is v4.
  const v4 = { ...payload, schema: 'op-scribe.recording/v4', privacy: { ...payload.privacy } };
  assert.deepEqual(P.checkPayload(v4), []);
  assert.deepEqual(X.indexOf(v4, meta).pages, index.pages);
});

test('checkIndex looks inside the payload URL runs it is handed, never only at their identity', () => {
  const payload = build();
  const url = () => payload.recording.steps.find((s) => s.type === 'navigate').url;
  const original = url().slice();
  const cases = [
    ['named field', (u) => { u.extra = 'https://intranet.corp.invalid'; }],
    ['prototype', (u) => { Object.setPrototypeOf(u, Object.create(Array.prototype)); }],
    ['lent redaction', (u) => { u.push(Object.create({ redacted: 'id' })); }]
  ];
  for (const [name, change] of cases) {
    const step = payload.recording.steps.find((s) => s.type === 'navigate');
    step.url = original.slice();
    change(step.url);
    const index = X.indexOf(payload, meta);
    assert.ok(X.checkIndex(index, payload).some((p) => p.path === 'pages'), `${name} not refused`);
  }
  // An index of a payload with plain URL runs still passes, and after a JSON round trip too.
  payload.recording.steps.find((s) => s.type === 'navigate').url = original.slice();
  assert.deepEqual(X.checkIndex(X.indexOf(payload, meta), payload), []);
  assert.deepEqual(X.checkIndex(clone(X.indexOf(payload, meta)), clone(payload)), []);
  assert.equal(url().length, original.length);
});
