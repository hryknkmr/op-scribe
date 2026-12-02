// tools/receiver.mjs as a process: bad payloads are refused before anything is written,
// and the server keeps running (#13).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { mkdtempSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const S = require('../shared/sanitize.js');
const P = require('../shared/payload.js');
const D = require('../shared/describe.js');

const dir = mkdtempSync(join(tmpdir(), 'opscribe-receiver-'));
const port = 20000 + Math.floor(Math.random() * 20000);
// Fictional words only; a real list lives outside the repository.
// site-1.invalid as well: a list that names the alias form does not refuse the aliases (K5; review of #46 R1).
writeFileSync(join(dir, 'words.txt'), '# local list\nAcme Labs\nintranet.corp.invalid\nsite-1.invalid\n');
const server = spawn(process.execPath, [new URL('../tools/receiver.mjs', import.meta.url).pathname], {
  cwd: dir,
  env: { ...process.env, PORT: String(port), OPSCRIBE_TOKEN: '', OPSCRIBE_KEYWORDS_FILE: join(dir, 'words.txt') },
  stdio: ['ignore', 'pipe', 'pipe']
});
after(() => server.kill());

await new Promise((resolve, reject) => {
  server.stdout.on('data', (chunk) => { if (String(chunk).includes('receiver on')) resolve(); });
  server.on('exit', (code) => reject(new Error(`receiver exited ${code}`)));
});

const post = async (body, type = 'application/json') => {
  const res = await fetch(`http://127.0.0.1:${port}/recordings`, {
    method: 'POST', headers: { 'content-type': type }, body: typeof body === 'string' ? body : JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
};

const good = () => P.buildPayload({
  id: 'rec-recv-1', startedAt: Date.UTC(2026, 9, 31), endedAt: null, startUrl: 'https://site-1.invalid/',
  aliases: {}, redactions: {}, webmcpTools: {},
  steps: [
    { type: 'navigate', t: 0, env: 'commercial', source: 'unknown', url: ['https://site-1.invalid/'] },
    { type: 'input', t: 5, env: 'commercial', source: 'user', target: { role: 'textbox', name: ['本文'] },
      value: { treatment: 'length', field: 'text', kind: 'text', length: 3 } }
  ]
}, { generator: 'none', markdown: '' }, {});

test('payloads with a broken shape are refused with 422 and nothing is written', async () => {
  for (const body of [
    { schema: P.SCHEMA },
    { schema: P.SCHEMA, recording: null },
    { schema: P.SCHEMA, recording: { steps: 'x' }, reproduction: {} },
    null,
    [],
    '"just a string"'
  ]) {
    const res = await post(body);
    assert.equal(res.status, 422, JSON.stringify(body));
  }
  assert.ok(!existsSync(join(dir, 'recordings')) || readdirSync(join(dir, 'recordings')).length === 0);
  assert.equal(server.exitCode, null, 'the receiver must still be running');
});

test('a commercial value that was kept is refused (row E2)', async () => {
  const payload = good();
  payload.recording.steps[1].value = S.typed.kept('text', ['raw']);
  const res = await post(payload);
  assert.equal(res.status, 422);
  assert.ok(res.body.problems.some((p) => p.problem === 'commercial free text kept'));
});

test('keywords and real host names from the operator list are refused (row E6)', async () => {
  for (const markdown of ['# Acme Labs の手順', '1. https://intranet.corp.invalid/ を開く']) {
    const payload = good();
    payload.reproduction.markdown = markdown;
    const res = await post(payload);
    assert.equal(res.status, 422, markdown);
    assert.equal(res.body.error, 'unmasked values');
  }
});

test('a well-formed payload is stored, and the old checks still hold', async () => {
  assert.equal((await post(good())).status, 201);
  assert.deepEqual(readdirSync(join(dir, 'recordings')), ['rec-recv-1.json']);
  assert.equal((await post('{not json')).status, 400);
  assert.equal((await post('{}', 'text/plain')).status, 415);
  assert.equal(server.exitCode, null);
});

test('a v3 payload is still stored, and a v3 payload with a v4 field is refused (ADR 0005, M1)', async () => {
  const v3 = good();
  v3.schema = 'op-scribe.recording/v3';
  v3.recording.id = 'rec-recv-v3';
  // The Gherkin names the recording: built again for the new id.
  v3.reproduction.gherkin = D.toGherkin(v3.recording);
  const stored = await post(v3);
  assert.equal(stored.status, 201, JSON.stringify(stored.body));
  const mixed = { ...v3, recording: { ...v3.recording, id: 'rec-recv-mix', trimmed: 'other' } };
  const res = await post(mixed);
  assert.equal(res.status, 422);
  assert.ok(res.body.problems.some((p) => p.problem === 'unknown field trimmed'), JSON.stringify(res.body));
  assert.equal((await post({ ...good(), schema: 'op-scribe.recording/v9' })).status, 422);
  const blank = good();
  blank.recording.id = 'rec-recv-blank';
  blank.recording.scope = ['  '];
  blank.reproduction.gherkin = D.toGherkin(blank.recording);
  assert.equal((await post(blank)).status, 422);
  for (const id of ['rec-recv-mix', 'rec-recv-blank']) assert.ok(!readdirSync(join(dir, 'recordings')).includes(`${id}.json`));
});

// A request whose Host the test chooses, as a page reaches the receiver through a DNS rebinding.
const postAs = (host, body) => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path: '/recordings', method: 'POST', headers: { host, 'content-type': 'application/json' } }, (res) => {
    let text = '';
    res.on('data', (chunk) => { text += chunk; });
    res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
  });
  req.on('error', reject);
  req.end(JSON.stringify(body));
});

const named = (id) => {
  const payload = good();
  payload.recording.id = id;
  payload.reproduction.gherkin = D.toGherkin(payload.recording);
  return payload;
};

test('only a Host of localhost, 127.0.0.1 or [::1] is answered, and nothing is written for another', async () => {
  for (const [i, host] of ['site-1.invalid', `rebind.test:${port}`, `127.0.0.1.rebind.test:${port}`, `localhost.rebind.test`].entries()) {
    const res = await postAs(host, named(`rec-recv-host-${i}`));
    assert.equal(res.status, 403, host);
    assert.ok(!existsSync(join(dir, 'recordings', `rec-recv-host-${i}.json`)), host);
  }
  for (const [i, host] of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, 'LOCALHOST'].entries()) {
    const res = await postAs(host, named(`rec-recv-local-${i}`));
    assert.equal(res.status, 201, `${host} ${JSON.stringify(res.body)}`);
  }
});

test('a payload that keeps values as recorded is refused before anything in it is used (ADR 0007, R1)', async () => {
  // A payload the check would accept: the receiver refuses it all the same, for the field alone.
  const kept = good();
  kept.recording.id = 'rec-recv-kept';
  kept.privacy.reveal = ['text'];
  kept.reproduction.gherkin = D.toGherkin(kept.recording);
  for (const body of [kept, { ...kept, schema: 'op-scribe.recording/v5' }, { ...kept, recording: 'not even a recording' }]) {
    const res = await post(body);
    assert.equal(res.status, 422, JSON.stringify(body).slice(0, 80));
    assert.deepEqual(res.body, { error: 'values kept as recorded' });
  }
  assert.ok(!existsSync(join(dir, 'recordings', 'rec-recv-kept.json')));
  assert.equal(server.exitCode, null);
});
