// ADR 0007 stage 1: the renderers (describe.js, formats.js, playwright.js) show a secret or personal
// value kept only with a checked context, for a standard step whose category it reveals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const L = require('../shared/limits.js');
const D = require('../shared/describe.js');
const P = require('../shared/payload.js');
const F = require('../shared/formats.js');
const PW = require('../shared/playwright.js');
const R = require('../shared/record.js');

// The worker's own policy is one of the two makers of a checked context (limits.js).
const checked = (chosen) => R.contextOf(R.policyOf({}, chosen));

const T0 = '2026-12-01T01:00:00.000Z';
const T1 = '2026-12-01T01:05:00.000Z';
const URL = ['https://site-1.invalid/login'];
const target = { role: 'textbox', name: ['パスワード'], tag: 'input' };
const secretStep = (env = 'standard') => ({ n: 2, t: 1, tab: 1, type: 'input', env, source: 'user', url: URL, target,
  value: { treatment: 'kept', field: 'secret', text: ['s3cret-word'] } });
const piiStep = (env = 'standard') => ({ n: 3, t: 2, tab: 1, type: 'input', env, source: 'user', url: URL,
  target: { role: 'textbox', name: ['メール'], tag: 'input' }, value: { treatment: 'kept', field: 'pii', text: ['user@example.com'] } });
const recordingOf = (steps) => ({
  id: 'rec-reveal-1', startedAt: T0, endedAt: T1, startUrl: URL,
  steps: [{ n: 1, t: 0, tab: 1, type: 'navigate', env: steps[0].env, source: 'user', url: URL }, ...steps,
    { n: 9, t: 3, tab: 1, type: 'note', env: steps[0].env, source: 'user', ref: 'E-aaaaaa', note: ['ログインできる'], verdict: 'ng', actual: ['できない'] }]
});

const outputs = (rec, context) => [
  D.describeStep(rec.steps[1], context),
  D.toGherkin(rec, { context }),
  D.toMarkdown(D.buildReproduction(rec, context)),
  D.bugTickets(rec, context).map((t) => t.text).join(''),
  D.sessionRecord(rec, context),
  PW.toPlaywright(rec, context)
];

test('without a context, a kept secret or personal value is never shown (as before)', () => {
  for (const rec of [recordingOf([secretStep()]), recordingOf([piiStep()])]) {
    for (const text of outputs(rec)) {
      assert.doesNotMatch(text, /s3cret-word|user@example\.com/);
    }
    assert.match(D.describeStep(rec.steps[1]), /\[\[v\]\]/);
    // Not typed in: the draft asks for a test value instead.
    assert.match(PW.toPlaywright(rec), /OPSCRIBE_VALUE_/);
    // Shown masked, so the ticket says to supply a test value for it.
    assert.match(D.bugTickets(rec)[0].text, /値を伏せてある/);
  }
});

test('a plain object is no context: a recording\'s policy or a forged reveal shows nothing', () => {
  const rec = recordingOf([secretStep(), piiStep()]);
  const forged = [{ reveal: { secret: true, input: true } }, Object.freeze({ reveal: { secret: true, input: true } }),
    { env: 'standard', reveal: { secret: true, input: true } }];
  for (const context of forged) {
    for (const text of outputs(rec, context)) assert.doesNotMatch(text, /s3cret-word|user@example\.com/);
  }
  assert.equal(L.stepContext({ reveal: { secret: true } }, 'standard'), undefined);
});

test('a checked context shows what it reveals on a standard step, in every renderer', () => {
  const context = checked({ secret: true });
  const rec = recordingOf([secretStep()]);
  const [sentence, gherkin, markdown, tickets, session, draft] = outputs(rec, context);
  assert.match(sentence, /「s3cret-word」 を入力する/);
  assert.match(gherkin, /\| value +\| s3cret-word \|/);
  assert.match(markdown, /s3cret-word/);
  assert.match(tickets, /s3cret-word/);
  // Shown as itself: no "supply a test value" note for it.
  assert.doesNotMatch(tickets, /値を伏せてある/);
  assert.match(session, /s3cret-word/);
  assert.match(draft, /\.fill\("s3cret-word"\)/);
  assert.doesNotMatch(draft, /OPSCRIBE_VALUE_2/);
});

test('a checked context shows only its own categories', () => {
  const rec = recordingOf([secretStep(), piiStep()]);
  const input = checked({ input: true });
  const gherkin = D.toGherkin(rec, { context: input });
  assert.match(gherkin, /user@example\.com/);
  assert.doesNotMatch(gherkin, /s3cret-word/);
  const secret = checked({ secret: true });
  assert.doesNotMatch(D.toGherkin(rec, { context: secret }), /user@example\.com/);
  // url and text reveal no typed value.
  for (const text of outputs(rec, checked({ url: true, text: true }))) assert.doesNotMatch(text, /s3cret-word|user@example\.com/);
  // A non-boolean true is not true.
  for (const text of outputs(rec, checked({ secret: 'yes', input: 1 }))) assert.doesNotMatch(text, /s3cret-word|user@example\.com/);
});

test('a commercial step shows nothing, whatever the context reveals', () => {
  const context = checked({ secret: true, input: true, url: true, text: true });
  for (const step of [secretStep('commercial'), piiStep('commercial')]) {
    for (const text of outputs(recordingOf([step]), context)) assert.doesNotMatch(text, /s3cret-word|user@example\.com/);
  }
  // A step without a known environment is no standard step either.
  const odd = { ...secretStep(), env: undefined };
  assert.doesNotMatch(D.describeStep(odd, context), /s3cret-word/);
});

test('a checked context cannot be changed after it is made', () => {
  const context = checked({ secret: false });
  assert.throws(() => { context.reveal.secret = true; }, TypeError);
  assert.throws(() => { context.reveal = { secret: true }; }, TypeError);
  assert.equal(D.describeStep(secretStep(), context).includes('s3cret-word'), false);
  assert.deepEqual(L.stepContext(context, 'standard'), { env: 'standard', reveal: { url: false, input: false, secret: false, text: false } });
});

test('a checked v5 payload gives a context that reveals nothing, and the formats are what they were', () => {
  const payload = P.buildPayload({
    id: 'rec-reveal-2', startedAt: Date.parse(T0), endedAt: Date.parse(T1), aliases: {}, redactions: {}, webmcpTools: {},
    steps: [{ t: 0, env: 'standard', source: 'unknown', type: 'navigate', url: URL },
      { t: 1, env: 'standard', source: 'user', type: 'input', url: URL, target, value: { treatment: 'redacted', field: 'secret', kind: 'secret' } },
      { t: 2, env: 'standard', source: 'user', type: 'note', ref: 'E-aaaaaa', note: ['ログインできる'], verdict: 'ng', actual: ['できない'] }]
  }, { generator: 'none', markdown: '' }, {});
  const { problems, context } = P.checkedContextOf(payload);
  assert.deepEqual(problems, []);
  assert.deepEqual(context.reveal, { url: false, input: false, secret: false, text: false });
  assert.notEqual(L.stepContext(context, 'standard'), undefined);
  const made = F.checkedFormats(payload, { keywords: [], hosts: [] });
  assert.equal(made.tickets[0].text, D.bugTickets(payload.recording)[0].text);
  assert.equal(made.session.text, D.sessionRecord(payload.recording));
  assert.equal(made.playwright.text, PW.toPlaywright(payload.recording));
  // A payload that fails the check gives no context.
  const bad = P.checkedContextOf({ ...payload, schema: 'nope' });
  assert.ok(bad.problems.length);
  assert.equal(bad.context, undefined);
});

test('no other code can make a checked context', () => {
  assert.equal(L.checkedContext, undefined);
  // Both makers were claimed as payload.js and record.js loaded; no third exists.
  for (const name of ['payload', 'policy', 'other']) assert.throws(() => L.claimContextMaker(name), /claimed twice or unknown/);
  // A policy that policyOf did not make here has none: read back from storage, copied or written by hand.
  const policy = R.policyOf({}, { secret: true });
  assert.notEqual(R.contextOf(policy), undefined);
  for (const other of [JSON.parse(JSON.stringify(policy)), { ...policy }, { reveal: { secret: true } }, null, 'policy']) {
    assert.equal(R.contextOf(other), undefined);
  }
});

test('display and displayArgs take a checked context and an environment, never a step context of their own', () => {
  const value = { treatment: 'kept', field: 'secret', text: ['s3cret-word'] };
  const forged = { env: 'standard', reveal: { secret: true } };
  assert.equal(D.display(value, forged), '[[v]]');
  assert.equal(D.display(value, forged, 'standard'), '[[v]]');
  assert.equal(D.display(value, undefined, 'standard'), '[[v]]');
  const context = checked({ secret: true });
  assert.equal(D.display(value, context, 'standard'), 's3cret-word');
  assert.equal(D.display(value, context, 'commercial'), '[[v]]');
  assert.equal(D.display(value, context), '[[v]]');
});

test('a maker claimed before its module loads makes that module fail to load (fail closed)', async () => {
  const { execFileSync } = await import('node:child_process');
  const script = (name, file) => `const L = require('./shared/limits.js'); L.claimContextMaker('${name}');
    try { require('./${file}'); console.log('loaded'); } catch (e) { console.log('failed: ' + e.message); }`;
  for (const [name, file] of [['payload', 'shared/payload.js'], ['policy', 'shared/record.js']]) {
    const out = execFileSync(process.execPath, ['-e', script(name, file)], { cwd: fileURLToPath(new globalThis.URL('..', import.meta.url)), encoding: 'utf8' });
    assert.match(out, /^failed: context maker .* claimed twice or unknown/);
  }
});

test('a kept number in the arguments is shown only when it may exist', () => {
  const args = { count: { treatment: 'kept', field: 'arg', number: 3 }, pin: { treatment: 'kept', field: 'secret', number: 123456 } };
  const step = { n: 1, t: 0, tab: 1, type: 'tool', env: 'standard', source: 'agent', tool: ['search'], args };
  assert.match(D.toGherkin({ id: 'r', steps: [step] }), /\| args +\| \{"count":3,"pin":"\[\[v\]\]"\} \|/);
  assert.doesNotMatch(D.describeStep(step), /123456/);
  assert.doesNotMatch(D.describeStep(step, checked({ input: true })), /123456/);
  assert.match(D.describeStep(step, checked({ secret: true })), /"pin":123456/);
});
