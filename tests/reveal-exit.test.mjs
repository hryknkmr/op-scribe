// ADR 0007 stage 1: the exit scan by position, and the commercial-host exit check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const S = require('../shared/sanitize.js');
const D = require('../shared/describe.js');
const F = require('../shared/formats.js');
const R = require('../shared/record.js');

const checked = (chosen) => R.contextOf(R.policyOf({}, chosen));
const COMMERCIAL = ['shop.example.com', '*.pay.example.com'];
const scan = { keywords: ['Acme'], hosts: ['beta.example.com'], commercialHosts: COMMERCIAL };
const BETA = ['https://beta.example.com/cart?mail=user@example.com'];
const ALIAS = ['https://site-1.invalid/cart'];

const step = (fields) => ({ t: 1, tab: 1, env: 'standard', source: 'user', url: BETA, ...fields });
const payloadOf = (steps, extra = {}) => ({
  schema: 'op-scribe/v5',
  recording: { id: 'rec-exit-1', startUrl: steps.find((s) => s.url)?.url || ['[[url:none]]'], steps, webmcpTools: [], ...extra },
  reproduction: { generator: 'none', markdown: '', gherkin: '' },
  privacy: {}
});
const kinds = (findings) => findings.flatMap((f) => f.kinds);
const paths = (findings) => findings.map((f) => f.path);

const secretValue = { treatment: 'kept', field: 'secret', text: ['pw user@example.com'] };
const piiValue = { treatment: 'kept', field: 'pii', text: ['user@example.com'] };

test('without a checked context that reveals something, the exit scan is finalScan on the whole payload', () => {
  const payload = payloadOf([step({ type: 'navigate', source: 'unknown' }), step({ type: 'input', value: secretValue })]);
  const whole = S.finalScan(payload, { keywords: scan.keywords, hosts: scan.hosts });
  assert.ok(whole.length);
  for (const context of [undefined, null, { reveal: { secret: true, url: true } }, checked({})]) {
    assert.deepEqual(F.exitScan(payload, scan, context), whole);
  }
  // Nothing chosen needs no commercial hosts list either.
  assert.deepEqual(F.exitScan(payload, { keywords: [], hosts: [] }, checked({})), S.finalScan(payload, { keywords: [], hosts: [] }));
});

test('a chosen secret or personal value passes only in its own position, in a standard step', () => {
  const nav = step({ type: 'navigate', source: 'unknown', url: ALIAS });
  const input = (value, env = 'standard') => step({ type: 'input', url: ALIAS, env, value, target: { role: 'textbox', name: ['欄'] } });
  assert.deepEqual(F.exitScan(payloadOf([nav, input(secretValue)]), scan, checked({ secret: true })), []);
  assert.deepEqual(F.exitScan(payloadOf([nav, input(piiValue)]), scan, checked({ input: true })), []);
  // Another category chosen: stopped.
  assert.deepEqual(kinds(F.exitScan(payloadOf([nav, input(secretValue)]), scan, checked({ input: true }))), ['email']);
  assert.deepEqual(kinds(F.exitScan(payloadOf([nav, input(piiValue)]), scan, checked({ secret: true }))), ['email']);
  // A commercial step: stopped, whatever is chosen.
  const all = checked({ url: true, input: true, secret: true, text: true });
  assert.deepEqual(paths(F.exitScan(payloadOf([nav, input(secretValue, 'commercial')]), scan, all)), ['recording.steps[1].value.text[0]']);
  // A keyword is stopped in any position (K2).
  const word = { treatment: 'kept', field: 'secret', text: ['Acme pw'] };
  assert.deepEqual(kinds(F.exitScan(payloadOf([nav, input(word)]), scan, checked({ secret: true }))), ['keyword']);
});

test('WebMCP arguments with input chosen; a selector is in no position', () => {
  const tool = step({ type: 'tool', source: 'agent', url: ALIAS, tool: ['search'], args: { q: { treatment: 'kept', field: 'arg', text: ['user@example.com'] } } });
  assert.deepEqual(F.exitScan(payloadOf([tool]), scan, checked({ input: true })), []);
  assert.ok(F.exitScan(payloadOf([tool]), scan, checked({ text: true })).length);
  // A key the page named is no leaf: scanned as before, input chosen or not.
  const keyed = step({ type: 'tool', source: 'agent', url: ALIAS, tool: ['search'],
    args: { 'user@example.com': { treatment: 'kept', field: 'arg', text: ['safe'] }, list: [{ 'tok@example.com': { treatment: 'kept', field: 'arg', text: ['x'] } }] } });
  assert.deepEqual(paths(F.exitScan(payloadOf([keyed]), scan, checked({ input: true }))).sort(),
    ['recording.steps[0].args.list[0]{key}', 'recording.steps[0].args{key}']);
  const click = step({ type: 'click', url: ALIAS, target: { role: 'button', name: ['user@example.com'], selector: '#user@example.com' } });
  const found = F.exitScan(payloadOf([click]), scan, checked({ text: true, input: true }));
  assert.deepEqual(paths(found), ['recording.steps[0].target.selector']);
});

test('page text with text chosen: element names, notices and the page agent\'s notes, never the panel\'s notes', () => {
  const notice = step({ type: 'notice', source: 'agent', url: ALIAS, level: 'info', notice: ['送信先 user@example.com'] });
  const agentNote = step({ type: 'note', source: 'agent', url: ALIAS, note: ['user@example.com に送った'] });
  const panelNote = { t: 2, env: 'standard', source: 'user', type: 'note', note: ['user@example.com に送った'] };
  const context = checked({ text: true });
  assert.deepEqual(F.exitScan(payloadOf([notice, agentNote]), scan, context), []);
  assert.deepEqual(paths(F.exitScan(payloadOf([notice, panelNote]), scan, context)), ['recording.steps[1].note[0]']);
  // text alone keeps no URL: a real host in a URL in a notice is stopped (K5), and a URL with an id or a query too.
  const linked = step({ type: 'notice', source: 'agent', url: ALIAS, level: 'info', notice: ['https://beta.example.com/a を見て'] });
  assert.deepEqual(kinds(F.exitScan(payloadOf([linked]), scan, context)), ['host']);
  const queried = step({ type: 'notice', source: 'agent', url: ALIAS, level: 'info', notice: ['https://site-1.invalid/a?id=12345678 を見て'] });
  assert.deepEqual(kinds(F.exitScan(payloadOf([queried]), scan, context)), ['keyword']);
  assert.deepEqual(F.exitScan(payloadOf([queried]), scan, checked({ text: true, url: true })), []);
  assert.deepEqual(F.exitScan(payloadOf([linked]), scan, checked({ text: true, url: true })), []);
});

test('URLs with url chosen keep their real host and query; a real host elsewhere is still stopped (K5)', () => {
  const nav = step({ type: 'navigate', source: 'unknown' });
  const link = step({ type: 'click', target: { role: 'link', name: ['次へ'], href: BETA } });
  const context = checked({ url: true });
  assert.deepEqual(F.exitScan(payloadOf([nav, link]), scan, context), []);
  const panelNote = { t: 2, env: 'standard', source: 'user', type: 'note', note: ['beta.example.com で確認'] };
  assert.deepEqual(kinds(F.exitScan(payloadOf([nav, panelNote]), scan, context)), ['host']);
  // url not chosen: the URL is judged as before.
  assert.ok(F.exitScan(payloadOf([nav, link]), scan, checked({ text: true })).length);
  // A step in a commercial environment keeps nothing.
  assert.ok(F.exitScan(payloadOf([{ ...nav, env: 'commercial' }]), scan, context).length);
});

test('the commercial-host check finds a commercial host anywhere, in any form, and a missing list stops everything', () => {
  const context = checked({ url: true, text: true });
  const nav = (url) => step({ type: 'navigate', source: 'unknown', url: [url] });
  const cases = [
    payloadOf([nav('https://shop.example.com/cart')]),
    payloadOf([nav('https://a.pay.example.com/x')]),
    payloadOf([nav('https://site-1.invalid/a'), { t: 2, env: 'standard', source: 'user', type: 'note', note: ['SHOP.example.com で落ちた'] }]),
    payloadOf([nav('https://site-1.invalid/a'), step({ type: 'notice', source: 'agent', url: ALIAS, level: 'info', notice: ['shop%2Eexample%2Ecom'] })]),
    payloadOf([nav('https://site-1.invalid/a'), step({ type: 'notice', source: 'agent', url: ALIAS, level: 'info', notice: ['shop．example．com'] })]),
    payloadOf([nav('https://site-1.invalid/a'), step({ type: 'click', url: ALIAS, target: { role: 'button', selector: '#shop\\.example\\.com' } })]),
    // Decodings one after another: a percent-escaped CSS escape, a CSS-escaped percent escape, full-width under both.
    payloadOf([nav('https://site-1.invalid/a'), step({ type: 'notice', source: 'agent', url: ALIAS, level: 'info', notice: ['shop%5C.example%5C.com'] })]),
    payloadOf([nav('https://site-1.invalid/a'), step({ type: 'notice', source: 'agent', url: ALIAS, level: 'info', notice: ['shop\\25 2Eexample%2Ecom'] })]),
    payloadOf([nav('https://site-1.invalid/a'), step({ type: 'notice', source: 'agent', url: ALIAS, level: 'info', notice: ['shop％2Eexample\\2e com'] })]),
    // The dots a URL's host parser reads as ".": U+3002 and U+FF61, alone and percent-escaped.
    payloadOf([nav('https://site-1.invalid/a'), step({ type: 'notice', source: 'agent', url: ALIAS, level: 'info', notice: ['shop\u3002example\u3002com'] })]),
    payloadOf([nav('https://site-1.invalid/a'), step({ type: 'notice', source: 'agent', url: ALIAS, level: 'info', notice: ['shop\uFF61example\uFF61com'] })]),
    payloadOf([nav('https://site-1.invalid/a'), step({ type: 'notice', source: 'agent', url: ALIAS, level: 'info', notice: ['shop%E3%80%82example%E3%80%82com'] })]),
    // Two strings next to each other in runs read as one text.
    payloadOf([nav('https://site-1.invalid/a'), step({ type: 'notice', source: 'agent', url: ALIAS, level: 'info', notice: ['shop.exam', 'ple.com'] })]),
    payloadOf([nav('https://site-1.invalid/a')], { webmcpTools: [{ site: ['https://shop.example.com'], tools: [] }] })
  ];
  for (const payload of cases) {
    assert.ok(kinds(F.exitScan(payload, scan, context)).includes('commercial-host'), JSON.stringify(payload.recording));
  }
  assert.deepEqual(F.exitScan(payloadOf([nav('https://beta.example.com/a')]), scan, context), []);
  // A host without a dot, by what the URL parser makes of it: an IPv6 literal, an IPv4 address as one number.
  const ipScan = { ...scan, commercialHosts: ['[2001:db8::1]', '127.0.0.1', '2001:db8::2', 'intranet'] };
  for (const url of ['https://[2001:db8::1]/account', 'http://2130706433/', 'http://0x7f.1/', 'https://[2001:db8:0::2]:8443/x', 'http://intranet/a', '//user@intranet/a']) {
    assert.ok(kinds(F.exitScan(payloadOf([nav(url)]), ipScan, context)).includes('commercial-host'), url);
  }
  // Any form the URL parser reads: backslashes, a special scheme without slashes, a word right after the host.
  const notice = (text) => step({ type: 'notice', source: 'agent', url: ALIAS, level: 'info', notice: [text] });
  for (const text of ['http:\\\\2130706433\\x', 'http:\\\\intranet\\x', 'https:\\\\[2001:db8::1]\\x', 'http:2130706433/x',
    'https:/\\127.0.0.1/a', '\\\\0x7f.0.0.1\\a', 'http://intranet。で落ちた', 'http://127.0.0.1:80/a', 'リンク intranet を開く',
    'http:%5C%5C2130706433%5Cx']) {
    assert.ok(kinds(F.exitScan(payloadOf([nav('https://site-1.invalid/a'), notice(text)]), ipScan, context)).includes('commercial-host'), text);
  }
  // A host in free text in the form the URL parser writes it: an IDN of one label as punycode, an IPv6 address
  // without brackets, in another spelling, or right before other words.
  const idnScan = { ...scan, commercialHosts: ['例え', '2001:db8:0::2', '[2001:db8::3]'] };
  for (const text of ['xn--r8jz45g で落ちた', 'XN--R8JZ45G', '例え', '2001:db8::2', '2001:DB8:0:0::2 を見た', '2001:db8::2で落ちた',
    '2001:db8::3', 'host 2001:db8::2:8443', 'shop.example.com.', 'ホストはshop.example.comです']) {
    const found = kinds(F.exitScan(payloadOf([nav('https://site-1.invalid/a'), notice(text)]), { ...idnScan, commercialHosts: [...idnScan.commercialHosts, 'shop.example.com'] }, context));
    assert.ok(found.includes('commercial-host'), text);
  }
  assert.deepEqual(F.exitScan(payloadOf([nav('https://site-1.invalid/a'), notice('例えば 2001:db8::9 と 12:30')]), idnScan, context), []);
  // A word that only contains a one-label host is no host.
  assert.deepEqual(F.exitScan(payloadOf([nav('https://site-1.invalid/a'), notice('intranets と myintranet')]), ipScan, context), []);
  const literal = step({ type: 'notice', source: 'agent', url: ALIAS, level: 'info', notice: ['[2001:db8::1] で落ちた'] });
  assert.ok(kinds(F.exitScan(payloadOf([nav('https://site-1.invalid/a'), literal]), ipScan, context)).includes('commercial-host'));
  assert.deepEqual(F.exitScan(payloadOf([nav('https://[2001:db8::9]/a')]), ipScan, context), []);
  // shop.example.com.evil.test is no commercial host; example.com alone is no host of *.pay.example.com either.
  assert.deepEqual(F.exitScan(payloadOf([nav('https://shop.example.com.evil.test/a')]), scan, context), []);
  for (const commercialHosts of [undefined, null, 'shop.example.com']) {
    assert.deepEqual(F.exitScan(payloadOf([nav('https://beta.example.com/a')]), { ...scan, commercialHosts }, checked({ secret: true })),
      [{ path: '(policy)', kinds: ['commercial-hosts-unknown'] }]);
  }
});

test('a template Markdown that the recording makes is judged by the recording; one edited by hand as written', () => {
  const steps = [step({ type: 'navigate', source: 'unknown', url: ALIAS }),
    step({ type: 'input', url: ALIAS, value: secretValue, target: { role: 'textbox', name: ['欄'] } })];
  const context = checked({ secret: true });
  const made = payloadOf(steps);
  made.reproduction = { generator: 'template', markdown: D.toMarkdown(D.buildReproduction(made.recording, context)), gherkin: '' };
  assert.match(made.reproduction.markdown, /pw user@example\.com/);
  assert.deepEqual(F.exitScan(made, scan, context), []);
  const edited = { ...made, reproduction: { ...made.reproduction, markdown: `${made.reproduction.markdown}\n追記` } };
  assert.deepEqual(paths(F.exitScan(edited, scan, context)), ['reproduction.markdown']);
  const ai = { ...made, reproduction: { ...made.reproduction, generator: 'on-device-ai' } };
  assert.deepEqual(paths(F.exitScan(ai, scan, context)), ['reproduction.markdown']);
});

test('the formats exit is what it was for a payload up to v5 (its context reveals nothing)', () => {
  const P = require('../shared/payload.js');
  const payload = P.buildPayload({
    id: 'rec-exit-2', startedAt: Date.UTC(2026, 11, 2), endedAt: Date.UTC(2026, 11, 2, 0, 5), aliases: {}, redactions: {}, webmcpTools: {},
    steps: [{ t: 0, env: 'standard', source: 'unknown', type: 'navigate', url: ALIAS },
      { t: 2, env: 'standard', source: 'user', type: 'note', ref: 'E-aaaaaa', note: ['Acme が出る'], verdict: 'ng', actual: ['出ない'] }]
  }, { generator: 'none', markdown: '' }, {});
  const before = F.checkedFormats(payload, { keywords: ['Acme'], hosts: [] });
  const after = F.checkedFormats(payload, { keywords: ['Acme'], hosts: [], commercialHosts: undefined });
  assert.deepEqual(after, before);
  assert.deepEqual(kinds(after.tickets[0].findings), ['keyword']);
});
