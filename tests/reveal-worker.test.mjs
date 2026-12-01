// ADR 0007 in the worker: what the tester chose to keep is kept again in cleanStep, in a standard
// step only, and a recording that keeps anything gives the page nothing made from it (W8).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const S = require('../shared/sanitize.js');
const R = require('../shared/record.js');
const { LIMITS } = require('../shared/limits.js');

const show = (runs) => S.renderRuns(runs);
const settings = { keywords: ['Acme'], commercialHosts: ['shop.example.com'], hostAllowlist: [] };
const PROD = 'https://shop.example.com/cart';
const BETA = 'https://beta.example.com/cart?order=12345678';
const ALL = { url: true, input: true, secret: true, text: true };

const recWith = (chosen) => ({ startedAt: Date.now(), aliases: {}, redactions: {}, steps: [], policy: R.policyOf(settings, chosen) });
const META = {
  text: { tag: 'input', type: 'text', name: 'body' },
  secret: { tag: 'input', type: 'password' },
  pii: { tag: 'input', type: 'email' }
};
// What the recorder sends for a field, masked in the page as it would be with the same choice.
function fieldStep(rawValue, meta, chosen, pageUrl, env) {
  const masked = S.maskFieldValue(rawValue, meta, { env, keywords: settings.keywords, reveal: chosen, commercialHosts: settings.commercialHosts });
  return { type: 'input', pageUrl, target: { role: 'textbox', tag: 'input', name: '欄' }, field: meta, value: masked.value, valueKinds: masked.kinds };
}
const fromTab = (url) => ({ tabUrl: url, frameUrl: url, tab: 1 });

test('the recording\'s choice is four booleans, a true only for a true given (ADR 0007)', () => {
  assert.deepEqual(R.policyOf(settings).reveal, { url: false, input: false, secret: false, text: false });
  assert.deepEqual(R.policyOf(settings, { url: 'yes', input: 1, secret: true, extra: true }).reveal, { url: false, input: false, secret: true, text: false });
  assert.equal(R.revealsAny(recWith({})), false);
  assert.equal(R.revealsAny(recWith({ text: true })), true);
  assert.equal(R.revealsAny({ policy: { commercialHosts: [] } }), false, 'a recording from before ADR 0007 keeps nothing');
});

test('a chosen secret or personal value is kept in a standard step, keywords masked, and made strict in commercial', () => {
  for (const [meta, category, field] of [[META.secret, 'secret', 'secret'], [META.pii, 'input', 'pii']]) {
    const chosen = { [category]: true };
    const rec = recWith(chosen);
    const step = R.cleanStep(fieldStep('pw user@example.com Acme', meta, chosen, BETA, 'standard'), rec, settings, fromTab(BETA));
    assert.equal(step.value.treatment, 'kept', field);
    assert.equal(step.value.field, field);
    assert.equal(show(step.value.text), 'pw user@example.com [[masked]]', field);
    // The recorder judged standard, the worker commercial: the stricter side.
    const prod = R.cleanStep(fieldStep('p4ss', meta, chosen, PROD, 'standard'), rec, settings, fromTab(PROD));
    assert.equal(prod.value.treatment, 'redacted', field);
    // Not chosen: a kept secret or personal value is no value the recorder makes, and the step is dropped.
    assert.equal(R.cleanStep(fieldStep('p4ss', meta, chosen, BETA, 'standard'), recWith({}), settings, fromTab(BETA)), null, field);
    // Another category chosen does not let it be kept.
    const other = category === 'secret' ? { input: true } : { secret: true };
    assert.equal(R.cleanStep(fieldStep('p4ss', meta, chosen, BETA, 'standard'), recWith(other), settings, fromTab(BETA)), null, field);
  }
});

test('a chosen secret value is cut at its own limit, and a URL in it stays only with url chosen', () => {
  const chosen = { secret: true };
  const long = 'x'.repeat(LIMITS.revealedKept.secret + 20);
  const step = R.cleanStep(fieldStep(long, META.secret, chosen, BETA, 'standard'), recWith(chosen), settings, fromTab(BETA));
  assert.equal([...show(step.value.text)].length, LIMITS.revealedKept.secret + 1);
  const raw = fieldStep('https://beta.example.com/x', META.secret, { secret: true, url: true }, BETA, 'standard');
  assert.equal(show(R.cleanStep(raw, recWith({ secret: true }), settings, fromTab(BETA)).value.text), '[[url:invalid]]'.replace('[[url:invalid]]', show(S.scrubText('https://beta.example.com/x').runs)));
  assert.equal(show(R.cleanStep(raw, recWith({ secret: true, url: true }), settings, fromTab(BETA)).value.text), 'https://beta.example.com/x');
});

test('a free text keeps its patterns with input chosen; without it the worker masks them again', () => {
  const raw = fieldStep('連絡 user@example.com', META.text, { input: true }, BETA, 'standard');
  assert.equal(show(R.cleanStep(raw, recWith({ input: true }), settings, fromTab(BETA)).value.text), '連絡 user@example.com');
  assert.equal(show(R.cleanStep(raw, recWith({}), settings, fromTab(BETA)).value.text), '連絡 [[email]]');
});

test('WebMCP arguments with input chosen: strings and any finite number kept, a credential key redacted whole (W1-W3)', () => {
  const chosen = { input: true };
  const args = S.maskArgs({ mail: 'user@example.com', note: 'tel 090-1234-5678', big: 12345678901, password: 'p4ss' }, { env: 'standard', keywords: settings.keywords, reveal: chosen });
  const step = R.cleanStep({ type: 'tool', tool: 'order', args, pageUrl: BETA }, recWith(chosen), settings, fromTab(BETA));
  assert.equal(show(step.args.note.text), 'tel 090-1234-5678');
  assert.deepEqual(step.args.big, { treatment: 'kept', field: 'arg', number: 12345678901 });
  assert.deepEqual(step.args.password, { treatment: 'redacted', field: 'arg', kind: 'secret' });
  // Not chosen: the same values are masked again, the large number redacted.
  const none = R.cleanStep({ type: 'tool', tool: 'order', args, pageUrl: BETA }, recWith({}), settings, fromTab(BETA));
  assert.equal(show(none.args.note.text), 'tel [[phone]]');
  assert.equal(none.args.big.treatment, 'redacted');
  // Commercial: as without the choice.
  const prod = R.cleanStep({ type: 'tool', tool: 'order', args, pageUrl: PROD }, recWith(chosen), settings, fromTab(PROD));
  assert.equal(prod.args.big.treatment, 'redacted');
  assert.notEqual(prod.args.note.treatment, 'kept');
});

test('URLs with url chosen keep the real host and the query, but never on a commercial host or in a commercial step (U4-U8)', () => {
  const rec = recWith({ url: true });
  const step = R.cleanStep({ type: 'click', pageUrl: BETA, target: { role: 'link', tag: 'a', name: 'cart', href: 'https://shop.example.com/pay?card=1' } }, rec, settings, fromTab(BETA));
  assert.equal(show(step.url), BETA);
  assert.equal(step.site, 'https://beta.example.com');
  assert.match(show(step.target.href), /^https:\/\/site-\d+\.invalid\//, 'a link to a commercial host is masked');
  const prod = R.cleanStep({ type: 'click', pageUrl: PROD, target: { role: 'button', tag: 'button', name: 'pay' } }, rec, settings, fromTab(PROD));
  assert.match(show(prod.url), /^https:\/\/site-\d+\.invalid\//);
  // A standard page framed in a commercial tab is a commercial step: its URL is masked too.
  const framed = R.cleanStep({ type: 'click', pageUrl: BETA, target: { role: 'button', tag: 'button', name: 'go' } }, rec, settings, { tabUrl: PROD, frameUrl: BETA, tab: 1 });
  assert.equal(framed.env, 'commercial');
  assert.doesNotMatch(show(framed.url), /beta\.example\.com/);
});

test('a page\'s text keeps its patterns only with text chosen, and a URL in it only with url chosen', () => {
  const name = '担当 user@example.com https://beta.example.com/a';
  const click = { type: 'click', pageUrl: BETA, target: { role: 'button', tag: 'button', name } };
  assert.equal(show(R.cleanStep(click, recWith({ text: true, url: true }), settings, fromTab(BETA)).target.name), name);
  assert.match(show(R.cleanStep(click, recWith({ text: true }), settings, fromTab(BETA)).target.name), /^担当 user@example\.com \[\[/);
  assert.match(show(R.cleanStep(click, recWith({ url: true }), settings, fromTab(BETA)).target.name), /^担当 \[\[email\]\] https:\/\/beta\.example\.com\/a$/);
  // A keyword is masked whatever is chosen (K2).
  assert.equal(show(R.cleanStep({ ...click, target: { ...click.target, name: 'Acme user@example.com' } }, recWith(ALL), settings, fromTab(BETA)).target.name), '[[masked]] user@example.com');
  // Commercial: nothing kept.
  assert.match(show(R.cleanStep({ ...click, pageUrl: PROD }, recWith(ALL), settings, fromTab(PROD)).target.name), /\[\[email\]\]/);
});

test('a notice and the page agent\'s note keep their patterns with text chosen; a note from the panel never does', () => {
  const rec = recWith({ text: true });
  const notice = R.cleanStep({ type: 'notice', pageUrl: BETA, notice: ['注文 12345678 を受け付けました user@example.com'], level: 'status' }, rec, settings, fromTab(BETA));
  assert.equal(show(notice.notice), '注文 12345678 を受け付けました user@example.com');
  // A URL in a notice stays with url chosen; one on a commercial host never does (ADR 0001).
  const both = recWith({ text: true, url: true });
  const linked = R.cleanStep({ type: 'notice', pageUrl: BETA, notice: ['詳細 https://beta.example.com/o/1'], level: 'status' }, both, settings, fromTab(BETA));
  assert.equal(show(linked.notice), '詳細 https://beta.example.com/o/1');
  const prodLink = R.cleanStep({ type: 'notice', pageUrl: BETA, notice: ['詳細 https://shop.example.com/o/1'], level: 'status' }, both, settings, fromTab(BETA));
  assert.doesNotMatch(show(prodLink.notice), /shop\.example\.com/);
  const agent = R.cleanStep({ type: 'note', note: '連絡先 user@example.com', source: 'agent', pageUrl: BETA }, rec, settings, fromTab(BETA));
  assert.equal(show(agent.note), '連絡先 user@example.com');
  const panel = R.cleanStep({ type: 'note', note: '連絡先 user@example.com' }, rec, settings);
  assert.equal(show(panel.note), '連絡先 [[email]]');
  // A selector is never kept with a find, whatever is chosen (T3).
  const sel = R.cleanStep({ type: 'click', pageUrl: BETA, target: { role: 'button', tag: 'button', name: 'x', selector: '#user@example.com' } }, recWith(ALL), settings, fromTab(BETA));
  assert.equal(sel.target.selector, undefined);
});

test('a recording that keeps anything gives the page no reproduction and no site in its status (W8)', () => {
  const rec = recWith({ secret: true });
  const step = R.cleanStep({ type: 'note', note: 'メモ', source: 'agent', pageUrl: BETA }, rec, { ...settings, keywords: [] }, fromTab(BETA));
  rec.steps.push(step);
  assert.deepEqual(R.webmcpReply(rec, settings, step.site, 'reproduction'), { ok: false, error: 'REVEALED' });
  assert.deepEqual(R.webmcpReply(rec, settings, step.site, 'status'), { ok: true, recording: true, stepsOnThisSite: 1 });
  const plain = recWith({});
  plain.steps.push(step);
  assert.equal(R.webmcpReply(plain, settings, step.site, 'reproduction').ok, true);
});

test('nothing chosen is kept under an argument key of the masked form, in the page and in the worker (W1)', () => {
  const chosen = { input: true, url: true };
  // From a sender that wrote the masked form itself: the worker cannot tell what the key was.
  const forged = { 'masked-1': S.typed.kept('arg', ['user@example.com https://beta.example.com/a']), deep: { 'masked-2': { x: S.typed.keptNumber(12345678901) } } };
  const step = R.cleanStep({ type: 'tool', tool: 'x', args: forged, pageUrl: BETA }, recWith(chosen), settings, fromTab(BETA));
  assert.match(show(step.args['masked-1'].text), /^\[\[email\]\] \[\[/);
  assert.equal(step.args.deep['masked-1'].x.treatment, 'redacted');
  // In the page: a key a keyword masks keeps nothing chosen below it either.
  const args = S.maskArgs({ AcmeNote: 'user@example.com', other: 'user@example.com' }, { env: 'standard', keywords: settings.keywords, reveal: chosen });
  assert.equal(show(args['masked-1'].text), '[[email]]');
  assert.equal(show(args.other.text), 'user@example.com');
});

test('privacy.redactions counts the masked parts the recording holds now: none for what was kept, a keyword in it as keyword (M1)', () => {
  const chosen = { secret: true, url: true };
  const rec = recWith(chosen);
  rec.steps.push(R.cleanStep(fieldStep('pw user@example.com Acme', META.secret, chosen, BETA, 'standard'), rec, settings, fromTab(BETA)));
  // The URL kept with url chosen holds no masked part.
  assert.deepEqual(R.redactionsOf(rec), { keyword: 1 });
  // Without the choice the same field is one secret, and the page's URL has its query value masked.
  const none = recWith({});
  none.steps.push(R.cleanStep(fieldStep('pw', META.secret, {}, BETA, 'standard'), none, settings, fromTab(BETA)));
  assert.deepEqual(R.redactionsOf(none), { secret: 1, query: 1 });
  // Every masked part of a URL: a query value is a query, a part masked for what it held a url.
  const urls = { steps: [{ url: ['https://site-1.invalid/', { redacted: 'id' }, '/', { redacted: 'user' }, '/', { redacted: 'masked' }, '?a=', { redacted: 'v' }] }, { url: [{ redacted: 'url', as: 'long' }] }] };
  assert.deepEqual(R.redactionsOf(urls), { id: 1, user: 1, url: 2, query: 1 });
  // rec.startUrl is never sent (the payload's is a step's URL): it is not counted.
  assert.deepEqual(R.redactionsOf({ startUrl: [{ redacted: 'url', as: 'long' }], steps: [] }), {});
  // A step that went is no longer counted.
  none.steps.length = 0;
  assert.deepEqual(R.redactionsOf(none), {});
});
