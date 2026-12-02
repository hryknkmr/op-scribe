// ADR 0007 stage 2: payload v6 carries what the tester chose (privacy.reveal, row R1); checkPayload loosens
// only those positions, only in standard steps; the receiver refuses any such payload.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const S = require('../shared/sanitize.js');
const R = require('../shared/record.js');
const P = require('../shared/payload.js');
const F = require('../shared/formats.js');
const L = require('../shared/limits.js');

const settings = { keywords: ['Acme'], commercialHosts: ['shop.example.com'], hostAllowlist: [] };
const BETA = 'https://beta.example.com/cart?mail=user@example.com';
const PROD = 'https://shop.example.com/cart';
const ALL = { url: true, input: true, secret: true, text: true };
const from = (url) => ({ tabUrl: url, frameUrl: url, tab: 1 });
const META = { secret: { tag: 'input', type: 'password' }, pii: { tag: 'input', type: 'email' }, text: { tag: 'input', type: 'text', name: 'body' } };
const clone = (v) => JSON.parse(JSON.stringify(v));

/** A recording made by the worker, with what the page would send for the same choice. */
function recordingWith(chosen, extra = []) {
  const rec = { id: 'rec-reveal-p1', startedAt: Date.UTC(2026, 11, 2), endedAt: Date.UTC(2026, 11, 2, 0, 5), aliases: {}, redactions: {}, webmcpTools: {},
    steps: [], policy: R.policyOf(settings, chosen) };
  const field = (raw, meta) => {
    const masked = S.maskFieldValue(raw, meta, { env: 'standard', keywords: settings.keywords, reveal: chosen, commercialHosts: settings.commercialHosts });
    return { type: 'input', pageUrl: BETA, target: { role: 'textbox', tag: 'input', name: '欄' }, field: meta, value: masked.value, valueKinds: masked.kinds };
  };
  R.addStep(rec, { type: 'navigate', pageUrl: BETA, source: 'unknown' }, settings, from(BETA));
  R.addStep(rec, field('pw user@example.com', META.secret), settings, from(BETA));
  R.addStep(rec, field('user@example.com', META.pii), settings, from(BETA));
  R.addStep(rec, field('連絡 090-1234-5678', META.text), settings, from(BETA));
  R.addStep(rec, { type: 'click', pageUrl: BETA, target: { role: 'link', tag: 'a', name: '担当 user@example.com', href: 'https://beta.example.com/o/1?id=12345678' } }, settings, from(BETA));
  R.addStep(rec, { type: 'notice', pageUrl: BETA, notice: ['注文 12345678 を受け付けました'], level: 'status' }, settings, from(BETA));
  const args = S.maskArgs({ mail: 'user@example.com', big: 12345678901 }, { env: 'standard', keywords: settings.keywords, reveal: chosen });
  R.addStep(rec, { type: 'tool', tool: 'order', args, pageUrl: BETA }, settings, from(BETA));
  for (const s of extra) R.addStep(rec, s, settings, from(s.pageUrl || BETA));
  rec.redactions = R.redactionsOf(rec);
  return rec;
}
const build = (rec, generator = 'template') => P.buildPayload(rec, { generator, markdown: '' }, {});
const problems = (payload) => P.checkPayload(payload).map((p) => `${p.path} ${p.problem}`);

test('a recording that keeps everything builds a v6 payload that passes both exit checks, with privacy.reveal (R1)', () => {
  const payload = build(recordingWith(ALL));
  assert.equal(payload.schema, 'op-scribe.recording/v6');
  assert.deepEqual(payload.privacy.reveal, ['url', 'input', 'secret', 'text']);
  assert.deepEqual(P.checkPayload(payload), []);
  const text = JSON.stringify(payload.recording);
  for (const kept of ['pw user@example.com', '連絡 090-1234-5678', 'https://beta.example.com/cart?mail=user@example.com', '12345678901', '担当 user@example.com']) {
    assert.ok(text.includes(kept), kept);
  }
  // The Gherkin shows what was kept, and is what checkPayload builds again.
  assert.match(payload.reproduction.gherkin, /pw user@example\.com/);
  const { context } = P.checkedContextOf(payload);
  assert.deepEqual(L.stepContext(context, 'standard').reveal, ALL);
  assert.deepEqual(F.exitScan(payload, { keywords: settings.keywords, hosts: S.aliasedHosts({}), commercialHosts: settings.commercialHosts }, context), []);
  const made = F.checkedFormats(payload, { keywords: settings.keywords, hosts: [], commercialHosts: settings.commercialHosts });
  assert.match(made.playwright.text, /pw user@example\.com/);
  assert.deepEqual(made.playwright.findings, []);
  // Without the commercial hosts list, nothing that keeps a value leaves (fail closed).
  assert.deepEqual(F.checkedFormats(payload, { keywords: [], hosts: [] }).playwright.findings, [{ path: '(policy)', kinds: ['commercial-hosts-unknown'] }]);
});

test('a recording that keeps nothing builds a v6 payload without privacy.reveal, as before', () => {
  const payload = build(recordingWith({}));
  assert.equal(payload.privacy.reveal, undefined);
  assert.equal(Object.hasOwn(payload.privacy, 'reveal'), false);
  assert.deepEqual(P.checkPayload(payload), []);
});

test('each position is loosened only for its own category, and only in a standard step', () => {
  const payload = build(recordingWith(ALL));
  // Without privacy.reveal, what was kept is refused again.
  const none = clone(payload);
  delete none.privacy.reveal;
  const refused = problems(none);
  for (const path of ['recording.steps[1].value secret kept', 'recording.steps[2].value pii kept', 'recording.steps[0].url query value not in an allowed form']) {
    assert.ok(refused.includes(path), `${path} in ${refused}`);
  }
  // secret alone: a personal value kept is refused, the secret one is not.
  const secret = clone(payload);
  secret.privacy.reveal = ['secret'];
  const secretOnly = problems(secret);
  assert.ok(secretOnly.includes('recording.steps[2].value pii kept'));
  assert.ok(!secretOnly.some((p) => p.startsWith('recording.steps[1].value')));
  assert.ok(secretOnly.some((p) => p.startsWith('recording.steps[6].args.big')), 'a number past the range needs input');
  // A commercial step keeps nothing, whatever privacy.reveal says.
  const commercial = clone(payload);
  commercial.recording.steps[1].env = 'commercial';
  assert.ok(problems(commercial).includes('recording.steps[1].value secret kept'));
  // A revealed URL holds no masked part but a keyword's, and no credentials.
  // (An id as a whole path segment is the masking's own form, accepted as before; in the middle of one it is neither.)
  for (const url of [['https://beta.example.com/a', { redacted: 'id' }], ['https://user@example.com/'], ['https://beta.example.com/[x]']]) {
    const bad = clone(payload);
    bad.recording.steps[4].target.href = url;
    assert.ok(problems(bad).some((p) => p.startsWith('recording.steps[4].target.href')), JSON.stringify(url));
  }
  const keyword = clone(payload);
  keyword.recording.steps[4].target.href = ['https://beta.example.com/a', { redacted: 'masked' }, 'b?q=x y#frag'];
  assert.ok(!problems(keyword).some((p) => p.startsWith('recording.steps[4].target.href')));
});

test('privacy.reveal is each chosen category once, in order, never empty, never with the AI\'s draft; only in v6', () => {
  const payload = build(recordingWith({ secret: true, text: true }));
  assert.deepEqual(payload.privacy.reveal, ['secret', 'text']);
  for (const [list, problem] of [[[], 'privacy.reveal empty'], [['text', 'secret'], 'privacy.reveal not each once in order'],
    [['secret', 'secret', 'text'], 'privacy.reveal not each once in order'], [['secret', 'other'], 'privacy.reveal[1] unexpected value'],
    [['url', 'input', 'secret', 'text', 'url'], 'privacy.reveal too many items']]) {
    const p = clone(payload);
    p.privacy.reveal = list;
    assert.ok(problems(p).includes(problem), `${JSON.stringify(list)}: ${problems(p)}`);
  }
  const ai = clone(payload);
  ai.reproduction.generator = 'on-device-ai';
  assert.deepEqual(problems(ai), ['reproduction.generator on-device AI with values kept as recorded']);
  for (const schema of ['op-scribe.recording/v3', 'op-scribe.recording/v4', 'op-scribe.recording/v5']) {
    const old = { ...clone(payload), schema };
    assert.ok(problems(old).includes('privacy unknown field reveal'), schema);
  }
  // The Gherkin is built with the payload's own list: one built without it is not the payload's.
  const edited = clone(payload);
  edited.privacy.reveal = ['text'];
  assert.ok(problems(edited).some((p) => p.startsWith('recording.steps[1].value') || p === 'reproduction.gherkin not rebuilt from the recording'));
});

test('a commercial host keeps nothing in the payload either, and the exit stops one written anywhere', () => {
  const rec = recordingWith(ALL, [{ type: 'click', pageUrl: PROD, target: { role: 'button', tag: 'button', name: 'pay user@example.com' } }]);
  const payload = build(rec);
  assert.deepEqual(P.checkPayload(payload), []);
  const prod = payload.recording.steps.at(-1);
  assert.equal(prod.env, 'commercial');
  assert.doesNotMatch(JSON.stringify(prod), /shop\.example\.com|user@example\.com/);
  const { context } = P.checkedContextOf(payload);
  const forged = clone(payload);
  forged.recording.steps[5].notice = ['https://shop.example.com/o/1 を見て'];
  const scan = { keywords: [], hosts: [], commercialHosts: settings.commercialHosts };
  assert.ok(F.exitScan(forged, scan, P.checkedContextOf(forged).context ?? context).some((f) => f.kinds.includes('commercial-host')));
});

test('with url chosen, a URL whose own host is commercial stays in the masked form, which checkPayload must accept', () => {
  const link = { type: 'click', pageUrl: BETA, target: { role: 'link', tag: 'a', name: 'x', href: 'https://shop.example.com/o/12345678?mail=a' } };
  const payload = build(recordingWith({ url: true }, [link]));
  const href = payload.recording.steps.at(-1).target.href;
  assert.equal(payload.recording.steps.at(-1).env, 'standard');
  // Masked as before: an alias host, the id and the query value - none of it a value kept as recorded.
  assert.deepEqual(href, ['https://site-1.invalid/o/', { redacted: 'id' }, '?mail=', { redacted: 'v' }]);
  assert.deepEqual(P.checkPayload(payload), []);
  // The payload holds no list of commercial hosts, so the check cannot tell this from a revealed one: both are accepted,
  // and a masked part never holds a value. What is neither form is still refused.
  const bad = clone(payload);
  bad.recording.steps.at(-1).target.href = ['https://site-1.invalid/o', { redacted: 'id' }, 'x'];
  assert.ok(problems(bad).some((p) => p.startsWith(`recording.steps[${payload.recording.steps.length - 1}].target.href`)));
});

test('with url alone chosen, a URL the masking kept inside a text, a typed value or an argument leaves by every exit', () => {
  const link = 'https://beta.example.com/o?mail=user@example.com';
  const rec = recordingWith({ url: true }, [
    { type: 'input', pageUrl: BETA, target: { role: 'textbox', tag: 'input', name: '欄' }, field: META.text,
      ...(() => { const m = S.maskFieldValue(`見て ${link}`, META.text, { env: 'standard', keywords: settings.keywords, reveal: { url: true }, commercialHosts: settings.commercialHosts }); return { value: m.value, valueKinds: m.kinds }; })() },
    { type: 'click', pageUrl: BETA, target: { role: 'link', tag: 'a', name: `開く ${link}` } },
    { type: 'notice', pageUrl: BETA, notice: [`送りました ${link}`], level: 'status' },
    { type: 'note', pageUrl: BETA, source: 'agent', note: `確かめる ${link}` },
    { type: 'tool', tool: 'open', args: S.maskArgs({ to: link }, { env: 'standard', keywords: settings.keywords, reveal: { url: true }, commercialHosts: settings.commercialHosts }), pageUrl: BETA }
  ]);
  const payload = build(rec);
  assert.deepEqual(payload.privacy.reveal, ['url']);
  assert.deepEqual(P.checkPayload(payload), []);
  const added = payload.recording.steps.slice(-5);
  for (const step of added) assert.ok(JSON.stringify(step).includes(link), JSON.stringify(step));
  const { context } = P.checkedContextOf(payload);
  const scan = { keywords: settings.keywords, hosts: [], commercialHosts: settings.commercialHosts };
  assert.deepEqual(F.exitScan(payload, scan, context), []);
  const made = F.checkedFormats(payload, scan);
  assert.deepEqual(made.playwright.findings, []);
  // The patterns outside the URL are not kept: url is not input or text, so a bare address there still stops.
  const bare = clone(payload);
  bare.recording.steps.at(-4).target.name = ['開く user@example.com'];
  assert.ok(F.exitScan(bare, scan, context).some((f) => f.kinds.includes('email')));
  // A commercial host's URL in such a place stops, as anywhere.
  const prod = clone(payload);
  prod.recording.steps.at(-3).notice = ['送りました https://shop.example.com/o'];
  assert.ok(F.exitScan(prod, scan, context).some((f) => f.kinds.includes('commercial-host')));
});
