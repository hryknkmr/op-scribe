// Fixtures use reserved names only (example.com, *.invalid, fictional numbers).
// Secret-shaped strings are assembled at runtime so the repository never holds one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const S = require('../shared/sanitize.js');
// The masking keeps text as runs (#28); these tests read them rendered, as the Gherkin shows them.
const scrub = (...args) => {
  const { runs, kinds } = S.scrubText(...args);
  return { text: S.renderRuns(runs), kinds };
};
const urlOf = (...args) => {
  const r = S.scrubUrl(...args);
  return { ...r, url: S.renderRuns(r.url) };
};

test('scrubText masks contact details, card numbers and tokens', () => {
  const token = ['gh', 'p_', 'A'.repeat(36)].join('');
  const { text, kinds } = scrub(`連絡先 user@example.com / 090-1234-5678 / 4111 1111 1111 1111 / ${token}`);
  assert.equal(text, '連絡先 [[email]] / [[phone]] / [[card]] / [[secret]]');
  assert.deepEqual(new Set(kinds), new Set(['email', 'phone', 'card', 'secret']));
});

test('scrubText leaves ordinary UI text alone', () => {
  for (const label of ['ログイン', '検索する', 'Save draft', '2026-10-29', '3件', 'v1.2.0']) {
    assert.deepEqual(S.scrubText(label), { runs: [label], kinds: [] }, label);
  }
});

test('scrubText does not treat a non-Luhn 16 digit run as a card', () => {
  assert.equal(scrub('1234567812345678').text, '[[number]]');
});

test('scrubText normalizes full-width digits before matching', () => {
  assert.equal(scrub('０９０－１２３４－５６７８').text, '[[phone]]');
});

test('keywords are masked case-insensitively, longest first', () => {
  const { text, kinds } = scrub('Acme Labs の acme チーム', { keywords: ['acme', 'Acme Labs'] });
  assert.equal(text, '[[masked]] の [[masked]] チーム');
  assert.deepEqual(kinds, ['keyword', 'keyword']);
});

test('truncation happens after masking and never splits a placeholder', () => {
  const { text } = scrub('mail: someone@example.com and more text', { maxLength: 12 });
  assert.ok(!text.includes('@'), text);
  assert.ok(!/\[\[[^\]]*$/.test(text.replace(/…$/, '')), text);
});

test('addresses on a single-label domain are emails too (K3)', () => {
  for (const address of ['alice@localhost', 'bob.k@intranet', '"alice"@example.com', '"a b"@example.com']) {
    const { text, kinds } = scrub(`連絡先 ${address} まで`);
    assert.ok(!text.includes('@'), text);
    assert.deepEqual(kinds, ['email']);
    assert.deepEqual(S.finalScan({ note: address }).map((f) => f.kinds), [['email']]);
  }
});

test('classifyField recognizes secrets and personal fields', () => {
  assert.equal(S.classifyField({ type: 'password' }).kind, 'secret');
  assert.equal(S.classifyField({ autocomplete: 'cc-number' }).kind, 'secret');
  assert.equal(S.classifyField({ type: 'text', label: '認証コード' }).kind, 'secret');
  assert.deepEqual(S.classifyField({ type: 'text', name: 'email' }), { kind: 'pii', label: 'email' });
  assert.deepEqual(S.classifyField({ type: 'text', label: '電話番号' }), { kind: 'pii', label: 'phone' });
  assert.equal(S.classifyField({ type: 'text', label: '氏名' }).kind, 'pii');
  assert.equal(S.classifyField({ type: 'hidden' }).kind, 'ignore');
  assert.equal(S.classifyField({ type: 'search', label: 'キーワード' }).kind, 'search');
  assert.equal(S.classifyField({ type: 'text', label: 'キーワード' }).kind, 'free');
  assert.equal(S.classifyField({ tag: 'select', type: 'select' }).kind, 'choice');
});

const commercial = { env: 'commercial' };
const standard = { env: 'standard' };

test('maskFieldValue: commercial keeps only the length of free text (row I8)', () => {
  assert.deepEqual(S.maskFieldValue('週末 レシピ', { type: 'text' }, commercial),
    { value: { treatment: 'length', field: 'text', kind: 'text', length: 6 }, kinds: ['text'] });
  assert.deepEqual(S.maskFieldValue('本文', { tag: 'textarea', contentEditable: true }, commercial).value.treatment, 'length');
});

test('maskFieldValue: standard keeps free text but still masks patterns (row I8, K3)', () => {
  assert.deepEqual(S.maskFieldValue('問い合わせ user@example.com', { type: 'text' }, standard).value,
    { treatment: 'kept', field: 'text', text: ['問い合わせ ', { redacted: 'email' }] });
});

test('maskFieldValue: search boxes and choices are kept in both environments (rows I5, I6)', () => {
  for (const meta of [{ type: 'search' }, { type: 'text', role: 'searchbox' }, { type: 'text', inSearch: true }]) {
    assert.deepEqual(S.maskFieldValue('週末 レシピ', meta, commercial).value,
      { treatment: 'kept', field: 'search', text: ['週末 レシピ'] }, JSON.stringify(meta));
  }
  assert.deepEqual(S.maskFieldValue('東京', { tag: 'select', type: 'select' }, commercial).value,
    { treatment: 'kept', field: 'choice', text: ['東京'] });
  // A field that only looks like a search box by its name is free text.
  assert.equal(S.maskFieldValue('週末', { type: 'text', name: 'q' }, commercial).value.treatment, 'length');
});

test('maskFieldValue: secrets are redacted in both environments (rows I2, I3)', () => {
  for (const env of [commercial, standard]) {
    assert.deepEqual(S.maskFieldValue('hunter2', { type: 'password' }, env).value,
      { treatment: 'redacted', field: 'secret', kind: 'secret' });
    assert.deepEqual(S.maskFieldValue('4111111111111111', { name: 'card_number' }, env).value,
      { treatment: 'redacted', field: 'secret', kind: 'card' });
  }
});

test('maskFieldValue: personal fields keep the length in commercial and are redacted in standard (row I4)', () => {
  assert.deepEqual(S.maskFieldValue('Taro', { name: 'first_name' }, commercial).value,
    { treatment: 'length', field: 'pii', kind: 'personal', length: 4 });
  assert.deepEqual(S.maskFieldValue('Taro', { name: 'first_name' }, standard).value,
    { treatment: 'redacted', field: 'pii', kind: 'personal' });
});

test('maskFieldValue: hidden fields are not recorded; empty secret and personal fields are still redacted (rows I1-I4)', () => {
  assert.equal(S.maskFieldValue('x', { type: 'hidden' }, standard), null);
  assert.deepEqual(S.maskFieldValue('', { type: 'password' }, standard).value,
    { treatment: 'redacted', field: 'secret', kind: 'secret' });
  // Commercial keeps the length of personal fields, 0 when cleared (R4).
  assert.deepEqual(S.maskFieldValue('', { type: 'email' }, commercial).value,
    { treatment: 'length', field: 'pii', kind: 'email', length: 0 });
  assert.deepEqual(S.maskFieldValue('', { type: 'email' }, standard).value,
    { treatment: 'redacted', field: 'pii', kind: 'email' });
  // Commercial free text is a length even when cleared (R3).
  assert.deepEqual(S.maskFieldValue('', { type: 'text' }, commercial).value,
    { treatment: 'length', field: 'text', kind: 'text', length: 0 });
  assert.deepEqual(S.maskFieldValue('', { type: 'text' }, standard).value,
    { treatment: 'kept', field: 'text', text: [] });
});

test('scrubText breaks up "[[" written by the page so only masking makes placeholders (row K1)', () => {
  assert.equal(scrub('[[secret]] と [[[x]]]').text, '[ [secret]] と [ [ [x]]]');
  assert.equal(scrub('[\u200B[secret]]').text, '[ [secret]]');
  assert.equal(scrub('［［secret］］').text, '[ [secret]]');
});

test('maskArgs types every string and number (rows W1-W5)', () => {
  const args = { query: 'shoes', email: 'a@example.com', count: 3, big: 1234567, on: true, none: null, nested: { phone: '0312345678' } };
  assert.deepEqual(S.maskArgs(args, standard), {
    query: { treatment: 'kept', field: 'arg', text: ['shoes'] },
    email: { treatment: 'redacted', field: 'arg', kind: 'email' },
    count: { treatment: 'kept', field: 'arg', number: 3 },
    big: { treatment: 'redacted', field: 'arg', kind: 'number' },
    on: true,
    none: null,
    nested: { phone: { treatment: 'redacted', field: 'arg', kind: 'phone' } }
  });
  assert.deepEqual(S.maskArgs({ query: 'shoes', count: 3 }, commercial), {
    query: { treatment: 'length', field: 'arg', kind: 'text', length: 5 },
    count: { treatment: 'redacted', field: 'arg', kind: 'number' }
  });
});

test('maskArgs: a page-made object that looks typed is still a container (row W5)', () => {
  const out = S.maskArgs({ treatment: 'redacted', kind: 'secret' }, standard);
  assert.deepEqual(out, {
    treatment: { treatment: 'kept', field: 'arg', text: ['redacted'] },
    kind: { treatment: 'kept', field: 'arg', text: ['secret'] }
  });
});

test('maskArgs limits depth, items and keys (row W5)', () => {
  const out = S.maskArgs({ a: { b: { c: { d: 1 } } }, list: Array.from({ length: 12 }, (_, i) => i) }, standard);
  assert.deepEqual(out.a.b.c, { treatment: 'redacted', field: 'arg', kind: 'nested' });
  assert.equal(out.list.length, 10);
  const wide = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, true]));
  assert.equal(Object.keys(S.maskArgs(wide, standard)).length, 20);
});

test('scrubUrl aliases unknown hosts consistently and keeps allowlisted ones', () => {
  const aliases = {};
  const a = urlOf('https://intranet.corp.invalid/dashboard', { aliases });
  const b = urlOf('https://intranet.corp.invalid/settings', { aliases });
  const c = urlOf('https://www.example.com/help', { aliases, hostAllowlist: ['*.example.com'] });
  assert.equal(a.url, 'https://site-1.invalid/dashboard');
  assert.equal(b.url, 'https://site-1.invalid/settings');
  assert.equal(c.url, 'https://www.example.com/help');
  assert.deepEqual(Object.values(aliases), ['site-1.invalid']);
});

test('scrubUrl in commercial replaces ids, user handles and every query value, and drops the fragment (rows U5-U8)', () => {
  const raw = 'https://example.com/users/@someone/orders/123456?tab=items&token=abc&q=hello#/settings';
  const expected = 'https://example.com/users/[[user]]/orders/[[id]]?tab=[[v]]&token=[[v]]&q=[[v]]';
  assert.equal(urlOf(raw, { hostAllowlist: ['example.com'], env: 'commercial' }).url, expected);
  // The URL's own host decides too, whatever the step's environment.
  assert.equal(urlOf(raw, { hostAllowlist: ['example.com'], commercialHosts: ['*.example.com', 'example.com'] }).url, expected);
});

test('scrubUrl in standard keeps short harmless params and SPA routes (rows U7, U8)', () => {
  const { url } = urlOf('https://example.com/app?tab=items&session=abcdef#/settings',
    { hostAllowlist: ['example.com'], env: 'standard' });
  assert.equal(url, 'https://example.com/app?tab=items&session=[[v]]#/settings');
});

test('scrubUrl redacts values it cannot parse and other schemes as a whole (rows U1, U2)', () => {
  assert.deepEqual(urlOf('not a url user@example.com'), { url: '[[url:invalid]]', kinds: ['url'] });
  assert.equal(urlOf('javascript:alert(1)').url, '[[url:javascript]]');
});

test('scrubUrl drops credentials embedded in the URL', () => {
  const { url } = urlOf('https://name:pw@example.com/', { hostAllowlist: ['example.com'] });
  assert.equal(url, 'https://example.com/');
});

test('finalScan ignores placeholders and reports leftovers with their path', () => {
  const findings = S.finalScan({
    steps: [{ value: '[[text:4]]' }, { target: { name: 'Contact user@example.com' } }],
    markdown: '# 手順\n1. Acme にログインする'
  }, { keywords: ['Acme'] });
  assert.deepEqual(findings, [
    { path: 'steps[1].target.name', kinds: ['email'] },
    { path: 'markdown', kinds: ['keyword'] }
  ]);
});

test('the Gherkin is not scanned as a text, the Markdown is scanned as written (rows E3, E4, E6; #28)', () => {
  // The Gherkin is rebuilt from the recording, which is scanned in its place: its own words
  // (url, value, textbox) and placeholders never stop an exit.
  for (const path of ['gherkin', 'reproduction', 'reply']) {
    const value = path === 'gherkin' ? { gherkin: '| url | [[email]] | textbox | [[url:invalid]]' } : { [path]: { gherkin: 'url value [[email]]' } };
    assert.deepEqual(S.finalScan(value, { keywords: ['mail', 'url', 'value', 'text', 'valid'] }), [], path);
  }
  // A [[email]] in the Markdown is text like any other.
  assert.deepEqual(S.finalScan({ reproduction: { markdown: '[[email]]', gherkin: '[[email]]' } }, { keywords: ['mail'] }),
    [{ path: 'reproduction.markdown', kinds: ['keyword'] }]);
  // An alias as the host of a URL is ours: "site" and "invalid" are not looked for in it. Anywhere else it is text.
  assert.deepEqual(S.finalScan({ m: 'https://site-2.invalid/a を開く https://site-3.invalid:8443/b' }, { keywords: ['site', 'invalid'] }), []);
  assert.equal(S.finalScan({ m: 'https://site-3.invalid:8443/b' }, { keywords: ['8443'] }).length, 1, 'the port is not part of the alias');
  for (const m of ['site-N.invalid は別名', 'site-2.invalid に移動', 'https://website.invalid/']) {
    assert.equal(S.finalScan({ m }, { keywords: ['site'] }).length, 1, m);
  }
  assert.deepEqual(S.finalScan({ m: 'alice@site-1.invalid' }).map((f) => f.kinds), [['email']]);
  // An array of texts keeps their bounds: a host at the end of one is still a whole host (review of #34 R4).
  assert.equal(S.finalScan({ preconditions: ['intranet.corp.invalid', 'x'] }, { hosts: ['intranet.corp.invalid'] }).length, 1);
  assert.equal(S.finalScan({ note: ['ac', 'me'] }, { keywords: ['acme'] }).length, 1, 'and runs are still read as one text');
});

test('an argument key named __proto__ stays an ordinary key (row W5; review R4)', () => {
  const out = S.maskArgs(JSON.parse('{"__proto__":"x","ok":true}'), { env: 'standard' });
  assert.deepEqual(Object.keys(out), ['__proto__', 'ok']);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
});

test('masked argument keys are numbered so none overwrites another (row W5; review R5)', () => {
  const out = S.maskArgs({ AcmeOne: 'a', AcmeTwo: 'b', q: 'c' }, { env: 'standard', keywords: ['Acme'] });
  assert.deepEqual(Object.keys(out), ['masked-1', 'masked-2', 'q']);
});

test('a URL longer than the limit after masking is redacted as a whole (row U1; review R5)', () => {
  const long = `https://example.com/${'a/'.repeat(1200)}`;
  const r = urlOf(long, { hostAllowlist: ['example.com'] });
  assert.deepEqual([r.url, r.kinds], ['[[url:long]]', ['url']]);
  assert.equal(r.origin, 'https://example.com', 'the site is still known (W8)');
});

test('argument keys stay distinct after the cut and after masking (row W5; review new R1)', () => {
  const a = `${'k'.repeat(45)}a`;
  const b = `${'k'.repeat(45)}b`;
  const out = S.maskArgs({ [a]: 1, [b]: 2, 'masked-1': 3, Acme: 4 }, { env: 'standard', keywords: ['Acme'] });
  const keys = Object.keys(out);
  assert.equal(new Set(keys).size, 4, keys.join(' / '));
  assert.ok(keys.every((k) => [...k].length <= 41), keys.join(' / '));
  assert.deepEqual(Object.values(out).map((v) => v.number).sort(), [1, 2, 3, 4]);
});

test('finalScan finds real host names of any length, only as whole hosts (row K5; review new R1)', () => {
  assert.deepEqual(S.finalScan({ markdown: 'http://x/ を開いた。x に移動' }, { hosts: ['x'] }).map((f) => f.kinds), [['host']]);
  assert.deepEqual(S.finalScan({ markdown: 'box と xylophone と x-ray' }, { hosts: ['x'] }), []);
  assert.deepEqual(S.finalScan({ markdown: 'see intranet.corp.invalid now' }, { hosts: ['intranet.corp.invalid'] }).length, 1);
});

test('URL query keys use the form-field vocabulary too (row U7; review new R2)', () => {
  const { url } = urlOf('https://example.com/?address=abc&card=1234&postal=1&tab=items',
    { hostAllowlist: ['example.com'], env: 'standard' });
  assert.equal(url, 'https://example.com/?address=[[v]]&card=[[v]]&postal=[[v]]&tab=items');
});

test('a host followed by "." and a letter is another host; a sentence end is not (row K5; review new R2)', () => {
  assert.deepEqual(S.finalScan({ m: 'x.example を見た' }, { hosts: ['x'] }), []);
  assert.equal(S.finalScan({ m: 'open shop.example.com.' }, { hosts: ['shop.example.com'] }).length, 1);
});

test('a fallback role list still makes a search box (row I6; review new R4)', () => {
  assert.equal(S.maskFieldValue('shoes', { type: 'text', role: 'searchbox textbox' }, commercial).value.field, 'search');
});

test('cutting never splits a character or leaves half a placeholder (review new R4)', () => {
  const emoji = scrub(`a${'😀'.repeat(100)}`, { maxLength: 50 }).text;
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emoji), 'no lone surrogate');
  assert.equal([...emoji].length, 51);
  for (const n of [71, 72, 73, 74, 75, 76, 77, 78, 79]) {
    const cut = scrub(`${'あ'.repeat(n)}user@example.com`, { maxLength: 80 }).text;
    // Every "[[" is a whole placeholder, and nothing of one is left before the "…".
    assert.ok(!/\[\[(?![a-z]+\]\])/.test(cut), cut);
    assert.ok(!/\[…$/.test(cut), cut);
  }
});

test('finalScan still scans what a placeholder carries (rows E4, E6; review new R5)', () => {
  assert.deepEqual(S.finalScan({ markdown: '[[url:acme]] を開く' }, { keywords: ['acme'] }).map((f) => f.kinds), [['keyword']]);
  assert.deepEqual(S.finalScan({ markdown: '[[url:x]] を開く' }, { hosts: ['x'] }).map((f) => f.kinds), [['host']]);
  // The scheme of a URL redacted as a whole is the page's, in runs too.
  assert.deepEqual(S.finalScan({ url: [{ redacted: 'url', as: 'acme' }] }, { keywords: ['acme'] }).map((f) => f.kinds), [['keyword']]);
  assert.deepEqual(S.finalScan({ url: [{ redacted: 'url', as: 'invalid' }] }, { keywords: ['valid'] }), []);
});

test('one call keeps at most 20 argument values (row W5)', () => {
  const wide = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, Array.from({ length: 10 }, (_, j) => j)]));
  const out = S.maskArgs(wide, { env: 'standard' });
  // Each array is a value too (review R38): the arrays and their items add up to 20.
  const values = Object.values(out).reduce((n, list) => n + 1 + list.length, 0);
  assert.equal(values, 20);
});

test('nesting cannot hold more values than the budget: empty objects and arrays count (row W5; review R38)', () => {
  const deep = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`,
    Array.from({ length: 10 }, () => Object.fromEntries(Array.from({ length: 20 }, (_, j) => [`j${j}`, {}])))]));
  const out = S.maskArgs(deep, { env: 'standard' });
  const count = (node, depth = 0) => (node === null || typeof node !== 'object' || node.treatment ? 1
    : (depth > 0 ? 1 : 0) + Object.values(node).reduce((n, c) => n + count(c, depth + 1), 0));
  assert.ok(count(out) <= 20, String(count(out)));
});

test('a field labelled as a password is classified by its label, whatever its aria-label (rows I3, I4; review R38)', () => {
  assert.equal(S.classifyField({ type: 'text', label: 'Comment', labelText: 'Password' }).kind, 'secret');
  assert.equal(S.classifyField({ type: 'text', label: 'Comment', labelText: 'メールアドレス' }).kind, 'pii');
});

test('the count in [[text:N]] is not a number to find (review R11)', () => {
  assert.deepEqual(S.finalScan({ gherkin: '[[text:1000000]] と [[file:999]]' }), []);
});

test('the element takes the first real role in the list (row I6; review R12)', () => {
  assert.equal(S.maskFieldValue('shoes', { type: 'text', role: 'unknown searchbox' }, commercial).value.field, 'search');
  assert.equal(S.maskFieldValue('shoes', { type: 'text', role: 'unknown' }, commercial).value.field, 'text');
});

test('a keyword that is part of a placeholder name is used like any other (row K2; #28)', () => {
  for (const k of ['email', 'mail', 'ID', 'text', 'mask', 'url', 'invalid', 'Acme', '社名']) assert.equal(S.usableKeyword(k), true, k);
  assert.equal(S.usableKeyword('a'), false);
  assert.deepEqual(scrub('mail の件 user@example.com', { keywords: ['mail'] }), { text: '[[masked]] の件 [[email]]', kinds: ['email', 'keyword'] });
  // The format's own words are not page text: { kind: 'email' } is not a keyword "mail" in the payload.
  const step = { type: 'input', env: 'standard', source: 'user', value: { treatment: 'redacted', field: 'pii', kind: 'email' } };
  assert.deepEqual(S.finalScan({ recording: { steps: [step] } }, { keywords: ['mail', 'input', 'standard', 'redacted', 'user'] }), []);
  // ... only those words under those keys: a page text there is still scanned.
  assert.equal(S.finalScan({ type: 'mail-form' }, { keywords: ['mail'] }).length, 1);
  assert.equal(S.finalScan({ note: ['user mail'] }, { keywords: ['mail'] }).length, 1);
  // Each key has its own words: a role that is a kind's word is the page's (review of #34).
  assert.equal(S.finalScan({ role: 'email', kind: 'link' }, { keywords: ['email', 'link'] }).length, 2);
  assert.deepEqual(S.finalScan({ role: 'link', kind: 'email' }, { keywords: ['email', 'link'] }), []);
});

test('runs from the content script are masked again, part by part (#28)', () => {
  const found = [];
  const runs = S.scrubRuns(['Acme の ', { redacted: 'email' }, ' a@example.com'], { keywords: ['Acme'] }, found);
  assert.deepEqual(runs, [{ redacted: 'masked' }, ' の ', { redacted: 'email' }, ' ', { redacted: 'email' }]);
  assert.deepEqual(found, ['keyword', 'email']);
  // A "[[" from the page is broken up again, and anything that is not runs is refused.
  assert.deepEqual(S.scrubRuns(['x [[email]]']), ['x [ [email]]']);
  for (const bad of ['text', [{ redacted: 'url', as: 'x' }], [{ redacted: 'email', extra: 1 }], [{ redacted: 'nope' }], [1]]) {
    assert.equal(S.scrubRuns(bad), null, JSON.stringify(bad));
  }
});

test('runs never hold a placeholder as text, and their strings are joined (#28)', () => {
  const { runs } = S.scrubText('a@example.com b [[email]] 0312345678');
  assert.ok(runs.every((p, i) => typeof p !== 'string' || (p && !p.includes('[[') && typeof runs[i - 1] !== 'string')), JSON.stringify(runs));
  assert.deepEqual(S.cutRuns(['abc', { redacted: 'email' }, 'def'], 6), ['abc…']);
  assert.deepEqual(S.cutRuns(['abc', { redacted: 'email' }, 'def'], 13), ['abc', { redacted: 'email' }, 'd…']);
});

test('a page key of the masked form is masked too, so every masked-N is ours (W5; #28)', () => {
  const out = S.maskArgs({ 'masked-7': 'x', Masked_note: 'y', q: 'z' }, { env: 'standard' });
  assert.deepEqual(Object.keys(out), ['masked-1', 'Masked_note', 'q']);
});

test('pin_code is a credential field (row I3; review R13)', () => {
  for (const name of ['pin_code', 'pin-code', 'PIN', 'card_pin']) {
    assert.equal(S.classifyField({ name }).kind, 'secret', name);
  }
  assert.equal(S.classifyField({ name: 'pinterest' }).kind, 'free');
});

test('a placeholder written by hand in the Markdown is scanned like any text (K3, E4, E6; review R14, #28)', () => {
  assert.deepEqual(S.finalScan({ markdown: '[[text:09012345678]]' }).map((f) => f.kinds), [['phone']]);
  assert.equal(S.finalScan({ markdown: '[[text:12345678]]' }).length, 1);
  assert.deepEqual(S.finalScan({ markdown: '‹任意の文字列 12文字› ‹ファイル 2件›' }), []);
});

test('non-finite numbers are redacted as numbers, and no string poses as one (rows W2, W3; review R15)', () => {
  assert.deepEqual(S.maskArgs({ a: NaN, b: Infinity }, { env: 'standard' }), {
    a: { treatment: 'redacted', field: 'arg', kind: 'number' },
    b: { treatment: 'redacted', field: 'arg', kind: 'number' }
  });
  assert.deepEqual(S.maskArgs({ s: '\u0000op-scribe:non-finite' }, { env: 'standard' }).s.treatment, 'kept');
});

test('finalScan undoes CSS escapes before it looks (E6; review R23)', () => {
  assert.equal(S.cssUnescape('a\\.b\\/c\\31 23'), 'a.b/c123');
  assert.deepEqual(S.finalScan({ s: '#intranet\\.corp\\.invalid' }, { hosts: ['intranet.corp.invalid'] }), [{ path: 's', kinds: ['host'] }]);
  assert.deepEqual(S.finalScan({ s: '#Acme\\/Prod' }, { keywords: ['Acme/Prod'] }), [{ path: 's', kinds: ['keyword'] }]);
  assert.deepEqual(S.finalScan({ s: '#save\\.button' }), []);
});

test('field names are classified after invisible characters are removed (rows I3, I4; review R24)', () => {
  assert.equal(S.classifyField({ type: 'text', name: 'pa\u200Bssword' }).kind, 'secret');
  assert.equal(S.classifyField({ type: 'text', label: 'メー\u2060ル' }).kind, 'pii');
});

test('undefined and BigInt arguments are redacted as values, never dropped or made null (row W4; review R24)', () => {
  const args = S.maskArgs({ a: undefined, b: 10n, list: ['x', undefined, null] }, { env: 'standard' });
  assert.deepEqual(args, {
    a: { treatment: 'redacted', field: 'arg', kind: 'value' },
    b: { treatment: 'redacted', field: 'arg', kind: 'value' },
    list: [S.typed.kept('arg', ['x']), { treatment: 'redacted', field: 'arg', kind: 'value' }, null]
  });
});

test('a host with a trailing dot is the same site (row U4; review R24)', () => {
  const aliases = {};
  const a = urlOf('https://example.com./a', { aliases }).url;
  const b = urlOf('https://example.com/b', { aliases }).url;
  assert.equal(new URL(a).host, new URL(b).host);
  assert.equal(Object.keys(aliases).length, 1);
  assert.equal(urlOf('https://example.com.:8443/', { hostAllowlist: ['example.com'] }).url, 'https://example.com:8443/');
});

test('argument keys are one line before they are kept (E7; review R27)', () => {
  const args = S.maskArgs({ 'a\tb\nc': 'x' }, { env: 'standard' });
  assert.deepEqual(Object.keys(args), ['a b c']);
});

test('a URL path never carries a page-made placeholder (K1, U5; review R29)', () => {
  const { url } = urlOf('https://example.com/[[secret]]/a', { hostAllowlist: ['example.com'] });
  assert.equal(url, 'https://example.com/%5B%5Bsecret%5D%5D/a');
  assert.deepEqual(S.finalScan({ url }), []);
});

test('a scheme named like a marker of ours is just invalid (U2; review R30)', () => {
  for (const scheme of ['none', 'long', 'invalid']) assert.equal(urlOf(`${scheme}:private`).url, '[[url:invalid]]', scheme);
  assert.equal(urlOf('mailto:x').url, '[[url:mailto]]');
});

test('patterns see the text before keywords are masked (K2, K3; review R30)', () => {
  const token = scrub('token=abcdef', { keywords: ['token'] });
  assert.ok(token.kinds.includes('secret') && !token.text.includes('abcdef'), token.text);
  const mail = scrub('user@example.com', { keywords: ['example'] });
  assert.ok(mail.kinds.includes('email') && !mail.text.includes('user'), mail.text);
  assert.deepEqual(scrub('Acme の件', { keywords: ['Acme'] }), { text: '[[masked]] の件', kinds: ['keyword'] });
});

test('a keyword never breaks a placeholder the patterns made (K2; review R31)', () => {
  const r = scrub('to user@example.com', { keywords: ['[['] });
  assert.equal(r.text, 'to [[email]]');
  assert.equal(scrub('x [[ y', { keywords: ['[['] }).text, 'x [ [ y', 'a page "[[" is broken first (K1), so the word never appears');
});

test('the host of a URL is left out of the patterns only: an allowed IP host passes, user info and keywords do not (U4, E6; review R32)', () => {
  assert.deepEqual(S.finalScan({ u: 'https://10.0.0.1/a', g: 'Given "https://10.0.0.1:8080/x" を開いている' }), []);
  assert.deepEqual(S.finalScan({ n: 'メモ 10.0.0.1' }), [{ path: 'n', kinds: ['ip'] }]);
  // Built here so no credential-shaped URL sits in the file (AGENTS.md).
  const withUser = [`https://user:${'pa'}ss`, '10.0.0.1/'].join('@');
  assert.ok(S.finalScan({ u: withUser }).length);
  assert.deepEqual(S.finalScan({ u: 'https://acme.example.com/' }, { keywords: ['acme'] }), [{ path: 'u', kinds: ['keyword'] }]);
});

test('an address with an IP domain literal is one email (K3; review R32)', () => {
  assert.equal(scrub('alice@[127.0.0.1] x').text, '[[email]] x');
});

test('keywords fold case outside the BMP, and a local part keeps none of its ASCII symbols (K2, K3; review R33)', () => {
  assert.equal(scrub('\u{10428}\u{10429} x', { keywords: ['\u{10400}\u{10401}'] }).text, '[[masked]] x');
  assert.equal(scrub('sales!ops@example.com').text, '[[email]]');
  assert.equal(scrub("o'brien+tag@example.com").text, '[[email]]');
});

test('a keyword is normalized like the text it is matched against (K2, E6; review R35)', () => {
  for (const hidden of ['\u200B', '\u2060', '\u00AD']) {
    const keyword = `Ac${hidden}me`;
    assert.deepEqual(scrub(`${keyword} の件`, { keywords: [keyword] }), { text: '[[masked]] の件', kinds: ['keyword'] }, JSON.stringify(hidden));
    assert.deepEqual(S.finalScan({ s: 'Acme' }, { keywords: [keyword] }), [{ path: 's', kinds: ['keyword'] }]);
  }
  assert.equal(S.usableKeyword('a\u200B'), false, 'one character once the hidden one is gone');
});

test('a quoted local part with an escaped quote is one email (K3; review R39)', () => {
  assert.equal(scrub('"customer-name\\"x"@example.com').text, '[[email]]');
});

test('North American phone numbers are found (K3; review R41)', () => {
  assert.equal(scrub('call 212-555-0123 or (212) 555-0123').text, 'call [[phone]] or [[phone]]');
});

test('past the alias limit a new host is redacted whole and marked untracked; the table stops growing (U4, K5; reviews R41, R42)', () => {
  const { LIMITS } = require('../shared/limits.js');
  const aliases = {};
  for (let i = 0; i < LIMITS.aliases; i += 1) S.scrubUrl(`https://h${i}.example.com/`, { aliases });
  const r = urlOf('https://one-more.example.com/', { aliases });
  assert.equal(r.url, '[[url:invalid]]');
  assert.equal(r.untracked, true);
  assert.equal(Object.keys(aliases).length, LIMITS.aliases);
  assert.equal(new URL(urlOf('https://h3.example.com/x', { aliases }).url).host, 'site-4.invalid', 'known hosts keep theirs');
});

test('a card number with dots is found (K3; review R43)', () => {
  assert.equal(scrub(['4111', '1111', '1111', '1111'].join('.')).text, '[[card]]');
});

test('aliasedHosts reads each aliased origin\'s host as the masking does (K5, #56)', () => {
  const aliases = { 'https://Shop.Example.com.': 'site-1.invalid', 'https://例え.test': 'site-2.invalid', 'not a url': 'site-3.invalid' };
  assert.deepEqual(S.aliasedHosts(aliases), ['shop.example.com', 'xn--r8jz45g.test']);
  assert.deepEqual(S.aliasedHosts(undefined), []);
});

// ------------------------------------------------ ADR 0007: what the tester chose to keep

const all = { url: true, input: true, secret: true, text: true };
const valueOf = (raw, meta, opts) => {
  const v = S.maskFieldValue(raw, meta, opts).value;
  return v.treatment === 'kept' ? { ...v, text: S.renderRuns(v.text) } : v;
};

test('a secret or personal field is kept as typed only when its category is chosen, and never in commercial (ADR 0007)', () => {
  const standard = { env: 'standard', keywords: [] };
  assert.deepEqual(valueOf('hunter2', { type: 'password' }, { ...standard, reveal: { secret: true } }), { treatment: 'kept', field: 'secret', text: 'hunter2' });
  assert.equal(valueOf('hunter2', { type: 'password' }, { ...standard, reveal: { input: true, url: true, text: true } }).treatment, 'redacted');
  assert.equal(valueOf('hunter2', { type: 'password' }, { ...standard, reveal: { secret: 'yes' } }).treatment, 'redacted');
  assert.equal(valueOf('hunter2', { type: 'password' }, { env: 'commercial', keywords: [], reveal: all }).treatment, 'redacted');
  assert.deepEqual(valueOf('alice@example.com', { type: 'email' }, { ...standard, reveal: { input: true } }), { treatment: 'kept', field: 'pii', text: 'alice@example.com' });
  assert.equal(valueOf('alice@example.com', { type: 'email' }, { ...standard, reveal: { secret: true } }).treatment, 'redacted');
  assert.equal(valueOf('alice@example.com', { type: 'email' }, { env: 'commercial', keywords: [], reveal: all }).treatment, 'length');
  // Free text: its patterns are kept with input, masked without.
  assert.equal(valueOf('問い合わせ user@example.com', { type: 'text' }, { ...standard, reveal: { input: true } }).text, '問い合わせ user@example.com');
  assert.equal(valueOf('問い合わせ user@example.com', { type: 'text' }, standard).text, '問い合わせ [[email]]');
});

test('a kept value still has its keywords masked, and is cut at its own limit (ADR 0007)', () => {
  const opts = { env: 'standard', keywords: ['Acme'], reveal: { secret: true, input: true } };
  assert.equal(valueOf('xAcme99', { type: 'password' }, opts).text, 'x[[masked]]99');
  const { cut } = require('../shared/limits.js');
  const long = valueOf('p'.repeat(500), { type: 'password' }, opts).text;
  assert.ok(long.endsWith('…') && [...long].length === cut(128), long);
  const pii = valueOf('n'.repeat(500), { type: 'email' }, opts).text;
  assert.ok(pii.endsWith('…') && [...pii].length === cut(200), pii);
});

test('a URL in a kept text follows url: kept only when chosen, http(s), without user:pass, and not on a commercial host (ADR 0007)', () => {
  const opts = (reveal) => ({ env: 'standard', keywords: [], commercialHosts: ['shop.example.com'], reveal });
  const text = (raw, reveal) => valueOf(raw, { type: 'text' }, opts(reveal)).text;
  assert.equal(text('see https://beta.example.test/a/12345?token=x', { url: true }), 'see https://beta.example.test/a/12345?token=x');
  assert.equal(text('see https://beta.example.test/a/12345?token=x', { input: true }), 'see [[masked]]');
  assert.equal(text('see https://shop.example.com/a?b=1', { url: true, input: true }), 'see [[masked]]');
  assert.equal(text('see https://u:p@beta.example.test/', { url: true }), 'see [[masked]]');
  // A kept URL is kept whole: no pattern after it takes a piece of it; outside it the patterns apply.
  assert.equal(text('see https://beta.example.test/profile/alice@example.com and 090-1234-5678', { url: true }),
    'see https://beta.example.test/profile/alice@example.com and [[phone]]');
  assert.equal(text('call https://beta.example.test/call/090-1234-5678', { url: true }), 'call https://beta.example.test/call/090-1234-5678');
  assert.equal(S.renderRuns(S.scrubText('https://beta.example.test/Acme/1', { keywords: ['Acme'], keepUrl: () => true }).runs), 'https://beta.example.test/[[masked]]/1');
  // Protocol-relative with user:pass@ or user@: its match stops before them, and is not kept.
  for (const raw of ['//u:p@beta.example.test/a/12345', '//u@beta.example.test/a']) {
    for (const reveal of [{ url: true }, { url: true, input: true }]) {
      assert.ok(!text(`see ${raw}`, reveal).includes('beta.example.test/a'), `${raw} ${JSON.stringify(reveal)}`);
      assert.ok(!text(`see ${raw}`, reveal).includes('//u'), `${raw} ${JSON.stringify(reveal)}`);
    }
  }
  assert.equal(text('run javascript:alert(1)', { url: true, input: true }), 'run [[masked]]');
  assert.equal(text('see //beta.example.test/a/12345', { url: true }), 'see //beta.example.test/a/12345');
  assert.equal(text('see //shop.example.com/a/12345', { url: true }), 'see [[masked]]');
  assert.equal(text('see https://shop.example.com./a', { url: true, input: true }), 'see [[masked]]');
  // The outer value first: a password not chosen is redacted whole, whatever URL is in it.
  assert.equal(valueOf('https://beta.example.test/reset', { type: 'password' }, opts({ url: true })).treatment, 'redacted');
});

test('a URL is kept as written when url is chosen: the real host, its path, query and fragment, keywords masked (ADR 0007)', () => {
  const ctx = (extra) => ({ aliases: {}, keywords: ['Acme'], commercialHosts: ['shop.example.com'], reveal: { url: true }, ...extra });
  assert.equal(urlOf('https://beta.example.test/users/12345?token=abc&x=1#/edit/9', ctx()).url, 'https://beta.example.test/users/12345?token=abc&x=1#/edit/9');
  assert.equal(urlOf('https://beta.example.test/Acme/1?team=Acme', ctx()).url, 'https://beta.example.test/[[masked]]/1?team=[[masked]]');
  assert.equal(urlOf('https://beta.example.test/beforeAcmeAfter?team=xAcmeY#tabAcme', ctx()).url, 'https://beta.example.test/before[[masked]]After?team=x[[masked]]Y#tab[[masked]]');
  // Encoded delimiters stay encoded around a keyword: no / ? = & is made from one.
  assert.equal(urlOf('https://beta.example.test/x%3FAcme%3Dy%2Fz?k%3D1=a%26Acme#/r/Acme%2F1', ctx()).url, 'https://beta.example.test/x%3F[[masked]]%3Dy%2Fz?k%3D1=a%26[[masked]]#/r/[[masked]]%2F1');
  // A keyword across a delimiter is in no one part: the URL is masked as without url.
  // (The masking without url leaves such a keyword too, part by part; the exits' final scan, over the
  // whole URL, stops it: K2.)
  const across = 'https://beta.example.test/Acme/Secret/12345';
  assert.equal(urlOf(across, ctx({ keywords: ['Acme/Secret'] })).url, urlOf(across, ctx({ keywords: ['Acme/Secret'], reveal: {} })).url);
  assert.ok(S.finalScan({ url: urlOf(across, ctx({ keywords: ['Acme/Secret'] })).url }, { keywords: ['Acme/Secret'] }).length);
  assert.equal(urlOf('https://beta.example.test/a?token=Acme', ctx({ keywords: ['token=Acme'] })).url.includes('token=Acme'), false);
  // A keyword in the host: not kept, its alias as without url; the rest of the URL is kept.
  assert.equal(urlOf('https://acme.example.test/a/12345', ctx()).url, 'https://site-1.invalid/a/12345');
  assert.equal(urlOf('https://例え.test/a', ctx({ keywords: ['例え'] })).url, 'https://site-1.invalid/a');
  // A page's [[ never reads as a masked part (K1); an alias-shaped host is not recorded (U4).
  assert.equal(urlOf('https://beta.example.test/[[secret]]?q=[[v]]#[[x]]', ctx()).url, 'https://beta.example.test/%5B%5Bsecret%5D%5D?q=%5B%5Bv%5D%5D#%5B%5Bx%5D%5D');
  assert.equal(urlOf('https://site-3.invalid/a', ctx()).url, '[[url:invalid]]');
  assert.equal(urlOf('https://shop.example.com./a/12345', ctx()).url, 'https://site-1.invalid/a/[[id]]');
  assert.equal(urlOf('https://user:pw@beta.example.test/a', ctx()).url, 'https://beta.example.test/a');
  // A commercial host, by the step or by its own name: the usual masking and an alias.
  assert.equal(urlOf('https://shop.example.com/users/12345', ctx()).url, 'https://site-1.invalid/users/[[id]]');
  assert.equal(urlOf('https://beta.example.test/users/12345', ctx({ env: 'commercial' })).url, 'https://site-1.invalid/users/[[id]]');
  assert.equal(urlOf('https://beta.example.test/users/12345', ctx({ reveal: { input: true } })).url, 'https://site-1.invalid/users/[[id]]');
  assert.equal(urlOf(`https://beta.example.test/${'a'.repeat(3000)}`, ctx()).url, '[[url:long]]');
});

test('WebMCP arguments with input chosen keep their strings and numbers, but not what a credential key holds (ADR 0007)', () => {
  const args = { query: 'user@example.com', count: 12345678, password: 'hunter2', nested: { id: 'x' } };
  const masked = S.maskArgs(args, { env: 'standard', keywords: [], reveal: { input: true, secret: true } });
  assert.deepEqual(S.renderRuns(masked.query.text), 'user@example.com');
  assert.deepEqual(masked.count, { treatment: 'kept', field: 'arg', number: 12345678 });
  assert.equal(masked.password.treatment, 'redacted');
  const plain = S.maskArgs(args, { env: 'standard', keywords: [] });
  assert.equal(S.renderRuns(plain.query.text), '[[email]]');
  assert.equal(plain.count.treatment, 'redacted');
  // A recording past the commercial hosts' limit has every step commercial (envOf): env says it.
  assert.deepEqual(S.revealFor({ env: 'commercial', reveal: { input: true } }), { url: false, input: false, secret: false, text: false });
  const commercial = S.maskArgs(args, { env: 'commercial', keywords: [], reveal: { input: true } });
  assert.equal(commercial.query.treatment, 'length');
});

test('a secret or personal field kept is allowed only with a standard context that chose its category (ADR 0007)', () => {
  const { typedAllowed } = require('../shared/limits.js');
  assert.equal(typedAllowed('kept', 'secret', undefined), false);
  assert.equal(typedAllowed('kept', 'secret', undefined, { env: 'standard', reveal: { secret: true } }), true);
  assert.equal(typedAllowed('kept', 'secret', undefined, { env: 'commercial', reveal: { secret: true } }), false);
  assert.equal(typedAllowed('kept', 'secret', undefined, { env: 'standard', reveal: { input: true } }), false);
  assert.equal(typedAllowed('kept', 'pii', undefined, { env: 'standard', reveal: { input: true } }), true);
  assert.equal(typedAllowed('kept', 'pii', undefined, { env: 'standard', reveal: { input: 1 } }), false);
  assert.equal(typedAllowed('kept', 'file', undefined, { env: 'standard', reveal: { input: true, secret: true } }), false);
  assert.equal(typedAllowed('kept', 'text', undefined), true);
});
