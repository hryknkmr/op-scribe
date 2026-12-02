import { test, expect } from './fixtures.mjs';

// ADR 0007: what the tester chooses at the start is recorded as it is, and such a recording can be
// saved and copied, never sent.

const openSection = (ui, id) => ui.locator(`#${id}`).evaluate((node) => { node.closest('details').open = true; });
const press = (ui, id) => ui.locator(`#${id}`).evaluate((button) => button.click());

test('the values chosen at the start are kept as recorded, and the recording is saved and copied but never sent', async ({ context, panel }) => {
  const site = await context.newPage();
  await site.goto('http://a.test/?mail=user@example.com');
  const ui = panel.page;
  await ui.evaluate(async () => {
    const { opsSettings } = await chrome.storage.local.get('opsSettings');
    await chrome.storage.local.set({ opsSettings: { ...opsSettings, endpoint: 'https://recv.test/', authHeader: '' } });
    // This panel is a tab: it is told the site is the active tab, then draws again (CLEAR is told to it).
    const [tab] = await chrome.tabs.query({ url: 'http://a.test/*' });
    chrome.tabs.query = async () => [tab];
  });
  await panel.send('CLEAR');
  await openSection(ui, 'rec-start');
  await expect(ui.locator('#rec-start')).toBeEnabled();

  // Chosen in the panel's start form: the URL and what is typed.
  await ui.locator('#reveal-url').check();
  await ui.locator('#reveal-input').check();
  await ui.locator('#rec-start').click();
  await expect.poll(async () => (await panel.recording())?.state).toBe('recording');
  expect((await panel.recording()).policy.reveal).toEqual({ url: true, input: true, secret: false, text: false });
  // For that recording only: the form is clear again, and off while it records.
  await expect(ui.locator('#reveal-url')).not.toBeChecked();
  await expect(ui.locator('#reveal-url')).toBeDisabled();
  await expect(ui.locator('#reveal-banner')).toBeVisible();
  await expect(ui.locator('#reveal-banner-text')).toContainText('URL・入力した値');
  await expect(ui.locator('#gen-ai')).toBeDisabled();

  await expect.poll(async () => (await panel.recording()).attached).toBe(true);
  await site.fill('#q', 'user@example.com 090-1234-5678');
  await site.press('#q', 'Enter');
  await expect.poll(async () => (await panel.recording()).steps.map((s) => s.type)).toContain('key');
  await panel.stop();
  await ui.reload();

  // Kept as recorded: the URL with its query, and the value typed.
  const rec = await panel.recording();
  const recorded = JSON.stringify(rec.steps);
  expect(recorded).toContain('http://a.test/?mail=user@example.com');
  expect(recorded).toContain('user@example.com 090-1234-5678');

  // An AI draft kept from before is not brought back for such a recording: it is discarded.
  await ui.evaluate(() => chrome.storage.session.set({ opsDraft: { markdown: '1. AI の下書き', generator: 'on-device-ai', basis: null } }));
  await ui.reload();
  await openSection(ui, 'repro');
  await expect(ui.locator('#repro')).toHaveValue('');
  await expect(ui.locator('#gen-status')).toContainText('AI の下書きを使わないため、捨てました');
  expect(await ui.evaluate(async () => (await chrome.storage.session.get('opsDraft')).opsDraft)).toBeUndefined();

  const sent = [];
  await context.route('https://recv.test/**', (route) => { sent.push(route.request().postData()); return route.fulfill({ status: 204 }); });
  await ui.evaluate(() => {
    window.__copies = [];
    navigator.clipboard.writeText = async (text) => { window.__copies.push(text); };
  });

  // Saved and copied, each saying what it holds.
  const download = ui.waitForEvent('download');
  await press(ui, 'download');
  const file = await download;
  const payload = JSON.parse(await (await file.createReadStream()).toArray().then((c) => Buffer.concat(c).toString('utf8')));
  expect(payload.schema).toBe('op-scribe.recording/v6');
  expect(payload.privacy.reveal).toEqual(['url', 'input']);
  expect(JSON.stringify(payload.recording)).toContain('user@example.com 090-1234-5678');
  await expect(ui.locator('#output-status')).toContainText('伏せずに記録した値を含みます');
  await press(ui, 'copy-gherkin');
  await expect.poll(() => ui.evaluate(() => window.__copies.length)).toBe(1);
  await expect(ui.locator('#output-status')).toContainText('伏せずに記録した値を含みます');

  // Never sent: the button is off with the reason, and a click that reaches it anyway sends nothing.
  await press(ui, 'preview');
  await expect(ui.locator('#send')).toBeDisabled();
  await expect(ui.locator('#send-target')).toContainText('送信できません');
  await ui.locator('#send').evaluate((button) => { button.disabled = false; button.click(); });
  await expect(ui.locator('#send-status')).toContainText('送信できません');
  await expect(ui.locator('#send')).toBeDisabled();
  expect(sent).toHaveLength(0);

  // The continuation fills in what this recording chose; cleared with the recording, the choice goes too.
  await ui.evaluate(() => {
    const get = chrome.storage.session.get.bind(chrome.storage.session);
    chrome.storage.session.get = async (key) => {
      const got = await get(key);
      return got.opsRecording ? { ...got, opsRecording: { ...got.opsRecording, trimmed: 'other' } } : got;
    };
  });
  await ui.locator('#preview-dialog').evaluate((dialog) => dialog.close());
  await site.reload(); // the panel draws again for its tab
  await openSection(ui, 'limit-warning');
  await expect(ui.locator('#continue-new')).toBeVisible();
  await ui.locator('#continue-new').click();
  await expect(ui.locator('#preview-dialog')).toBeVisible();
  const saved = ui.waitForEvent('download');
  await ui.locator('#save-previewed').click();
  await saved;
  await ui.locator('#continue-start').click();
  await expect(ui.locator('#reveal-url')).toBeChecked();
  await expect(ui.locator('#reveal-input')).toBeChecked();
  await expect(ui.locator('#reveal-secret')).not.toBeChecked();
  ui.once('dialog', (dialog) => dialog.accept());
  await ui.locator('#rec-clear').click();
  await expect.poll(async () => await panel.recording()).toBeFalsy();
  for (const id of ['reveal-url', 'reveal-input', 'reveal-secret', 'reveal-text']) await expect(ui.locator(`#${id}`)).not.toBeChecked();
});

test('a recording that keeps nothing is sent as before, as v6 without privacy.reveal', async ({ context, panel }) => {
  const site = await context.newPage();
  await site.goto('http://a.test/');
  await panel.page.evaluate(async () => {
    const { opsSettings } = await chrome.storage.local.get('opsSettings');
    await chrome.storage.local.set({ opsSettings: { ...opsSettings, endpoint: 'https://recv.test/', authHeader: '' } });
  });
  await panel.start(site);
  await site.fill('#q', '天気');
  await site.press('#q', 'Enter');
  await expect.poll(async () => (await panel.recording()).steps.map((s) => s.type)).toContain('key');
  await panel.stop();
  await panel.page.reload();
  const sent = [];
  await context.route('https://recv.test/**', (route) => { sent.push(route.request().postData()); return route.fulfill({ status: 204 }); });
  await press(panel.page, 'preview');
  await expect(panel.page.locator('#reveal-banner')).toBeHidden();
  await expect(panel.page.locator('#send')).toBeEnabled();
  await press(panel.page, 'send');
  await expect(panel.page.locator('#send-status')).toContainText('送信しました');
  const body = JSON.parse(sent[0]);
  expect(body.schema).toBe('op-scribe.recording/v6');
  expect(Object.hasOwn(body.privacy, 'reveal')).toBe(false);
});

test('the "all four" box sets the four boxes, and the start sends only what they show', async ({ context, panel }) => {
  const site = await context.newPage();
  await site.goto('http://a.test/');
  const ui = panel.page;
  await ui.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'http://a.test/*' });
    chrome.tabs.query = async () => [tab];
  });
  await panel.send('CLEAR');
  await openSection(ui, 'rec-start');
  const boxes = ['reveal-url', 'reveal-input', 'reveal-secret', 'reveal-text'].map((id) => ui.locator(`#${id}`));
  const all = ui.locator('#reveal-all');
  const mixed = () => all.evaluate((box) => box.indeterminate);

  await all.check();
  for (const box of boxes) await expect(box).toBeChecked();
  // One taken off: the all box is mixed, neither checked nor clear.
  await boxes[2].uncheck();
  await expect(all).not.toBeChecked();
  expect(await mixed()).toBe(true);
  // All four by hand: the all box follows.
  await boxes[2].check();
  await expect(all).toBeChecked();
  expect(await mixed()).toBe(false);
  await all.uncheck();
  for (const box of boxes) await expect(box).not.toBeChecked();
  expect(await mixed()).toBe(false);

  await all.check();
  await ui.locator('#rec-start').click();
  await expect.poll(async () => (await panel.recording())?.state).toBe('recording');
  expect((await panel.recording()).policy.reveal).toEqual({ url: true, input: true, secret: true, text: true });
  // For that recording only: clear again, and off while it records.
  await expect(all).not.toBeChecked();
  await expect(all).toBeDisabled();
  await expect(ui.locator('#reveal-banner-text')).toContainText('URL');
});

test('a choice left in the form is cleared when a recording starts elsewhere, and never reaches the next start', async ({ context, panel }) => {
  const site = await context.newPage();
  await site.goto('http://a.test/');
  const ui = panel.page;
  await panel.send('CLEAR');
  await openSection(ui, 'rec-start');
  await ui.locator('#reveal-all').check();
  await expect(ui.locator('#reveal-secret')).toBeChecked();
  // Started without this form (another panel, another window): the worker is told directly.
  await panel.start(site);
  await expect(ui.locator('#reveal-all')).toBeDisabled();
  await panel.stop();
  await expect(ui.locator('#reveal-all')).toBeEnabled();
  for (const id of ['reveal-all', 'reveal-url', 'reveal-input', 'reveal-secret', 'reveal-text']) await expect(ui.locator(`#${id}`)).not.toBeChecked();
  expect(await ui.locator('#reveal-all').evaluate((box) => box.indeterminate)).toBe(false);
});

test('a recording another panel starts and stops before this one draws still clears the choice', async ({ context, panel }) => {
  const site = await context.newPage();
  await site.goto('http://a.test/');
  const ui = panel.page;
  await ui.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'http://a.test/*' });
    chrome.tabs.query = async () => [tab];
  });
  await panel.send('CLEAR');
  await openSection(ui, 'rec-start');
  await ui.locator('#reveal-all').check();
  // This panel reads no recording while another one starts and stops: it never sees the recording under way.
  await ui.evaluate(() => {
    const get = chrome.storage.session.get.bind(chrome.storage.session);
    window.__held = true;
    chrome.storage.session.get = async (key) => {
      const got = await get(key);
      return window.__held ? { ...got, opsRecording: undefined } : got;
    };
  });
  await panel.start(site);
  await panel.stop();
  // The start was told as one: the choice is gone before the panel reads anything.
  await expect(ui.locator('#reveal-all')).not.toBeChecked();
  await ui.evaluate(() => { window.__held = false; });
  await site.reload(); // the panel draws again for its tab, and sees only the stopped recording
  await expect(ui.locator('#rec-state')).toHaveText('停止（記録あり）');
  for (const id of ['reveal-all', 'reveal-url', 'reveal-input', 'reveal-secret', 'reveal-text']) await expect(ui.locator(`#${id}`)).not.toBeChecked();
});

test('a recording another panel starts, stops and discards before this one draws still clears the choice', async ({ context, panel }) => {
  const site = await context.newPage();
  await site.goto('http://a.test/');
  const ui = panel.page;
  await ui.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'http://a.test/*' });
    chrome.tabs.query = async () => [tab];
  });
  await panel.send('CLEAR');
  await openSection(ui, 'rec-start');
  await ui.locator('#reveal-all').check();
  // This panel reads no recording until the other is gone: it sees none before and none after.
  await ui.evaluate(() => {
    const get = chrome.storage.session.get.bind(chrome.storage.session);
    window.__held = true;
    chrome.storage.session.get = async (key) => {
      const got = await get(key);
      return window.__held ? { ...got, opsRecording: undefined } : got;
    };
  });
  await panel.start(site);
  await panel.stop();
  await panel.send('CLEAR');
  await expect.poll(async () => await panel.recording()).toBeFalsy();
  await ui.evaluate(() => { window.__held = false; });
  await site.reload();
  await expect(ui.locator('#rec-state')).toHaveText('停止中');
  for (const id of ['reveal-all', 'reveal-url', 'reveal-input', 'reveal-secret', 'reveal-text']) await expect(ui.locator(`#${id}`)).not.toBeChecked();
});
