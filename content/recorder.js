/**
 * op-scribe - ISOLATED world recorder.
 *
 * Injected only into origins the user granted when starting a recording.
 * Listens to trusted (human) events in the capture phase and reports each
 * step to the service worker. Form values are masked HERE, so text that must
 * not be kept never leaves the page.
 *
 * Also relays between the MAIN world WebMCP script (content/webmcp-tools.js)
 * and the service worker, since MAIN world code cannot reach chrome.*.
 */
(() => {
  'use strict';

  if (globalThis.__opScribeRecorder) {
    // Re-injected for a new recording: just ask the worker again.
    globalThis.__opScribeRecorder.hello();
    return;
  }

  const S = globalThis.OpScribeSanitize;
  const FROM = 'op-scribe/content';
  const MAIN = 'op-scribe/main';
  const ISO = 'op-scribe/iso';
  // The worker may be waking up or the page may be navigating; retry briefly.
  const TRANSIENT = /Receiving end does not exist|message port closed/i;

  /**
   * { commercial, keywords } while this tab is being recorded, otherwise null.
   * The worker decides commercial from the sender and checks every value again.
   */
  let config = null;
  let lastStep = null;
  // Per recording: what the last one saw does not carry over to the next (#9).
  let committed = new WeakMap();
  // Field -> what a person's last input left in it, classified and masked then, until committed (#9).
  let pending = new Map();

  // The recording is the one this message was sent for, on every try: a retry never moves it to the next (#9).
  async function send(type, detail, attempt = 0, recording = config?.recording) {
    try {
      return await chrome.runtime.sendMessage({ from: FROM, type, detail, recording });
    } catch (error) {
      const text = String(error?.message || error);
      // Not a notice: sent again, it would land after the next operation and read as that one's (T7).
      if (TRANSIENT.test(text) && attempt < 3 && detail?.type !== 'notice') {
        await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
        return send(type, detail, attempt + 1, recording);
      }
      if (/Extension context invalidated/i.test(text)) config = null;
      return null;
    }
  }

  /** What the recorder holds for a recording: nothing of it carries over to the next (#9). */
  function forget() {
    stopNotices();
    committed = new WeakMap();
    pending = new Map();
  }

  let asked = 0;
  async function hello() {
    // What the last recording's operation caused stays out of the next one.
    stopNotices();
    const ask = ++asked;
    const response = await send('HELLO');
    // Only the latest answer: an earlier one arriving late is about a recording that is over.
    if (ask !== asked) return;
    const previous = config?.recording;
    config = response?.active ? response.config : null;
    // Another recording, or none: the stop of the last one may never have reached this page.
    if (config?.recording !== previous) forget();
    if (config) window.postMessage({ source: ISO, type: 'ANNOUNCE' }, location.origin);
  }

  // ---------------------------------------------------------------- targets

  const T = globalThis.OpScribeTarget;
  const { isTextField, implicitRole } = T;
  const TEST_ATTRS = ['data-testid', 'data-test', 'data-test-id', 'data-qa', 'data-cy'];
  const GENERATED_ID = /\d{3,}|[0-9a-f]{8,}|^:|:$/i;

  const asElement = (node) => (node instanceof Element ? node : node?.parentElement || null);
  // Page content that nobody operates is still a click target, but it is named
  // only by what its author declared (shared/target.js).
  const resolveTarget = (node) => {
    const el = asElement(node);
    return el ? T.operated(el) || el : null;
  };
  const isToggle = (el) => el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
  const accessibleName = (el) => T.accessibleName(el, document);

  function selectorFor(el) {
    for (const attr of TEST_ATTRS) {
      const value = el.getAttribute(attr);
      if (value) return `[${attr}="${CSS.escape(value)}"]`;
    }
    if (el.id && !GENERATED_ID.test(el.id)) return `#${CSS.escape(el.id)}`;
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.body && parts.length < 4) {
      let part = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter((child) => child.tagName === node.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      if (node !== el && node.id && !GENERATED_ID.test(node.id)) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(' > ');
  }

  function describe(el) {
    if (!el) return undefined;
    const target = {
      role: implicitRole(el),
      // Whole: the worker masks first and then cuts, so a keyword across the limit is never left half (K2).
      name: accessibleName(el),
      tag: el.tagName.toLowerCase(),
      selector: selectorFor(el)
    };
    if ((el.tagName === 'A' || el.tagName === 'AREA') && el.href) target.href = el.href;
    return target;
  }

  function fieldMeta(el) {
    return {
      tag: el.tagName.toLowerCase(),
      type: el.tagName === 'SELECT' ? 'select' : (el.getAttribute('type') || (el.tagName === 'INPUT' ? 'text' : '')),
      name: el.getAttribute('name'),
      id: el.id,
      autocomplete: el.getAttribute('autocomplete'),
      label: accessibleName(el),
      // The text of every <label> of the field, apart from its accessible name: an aria-label
      // must not hide a label that says "password" from the classification (I3, I4; review R38).
      // aria-labelledby too: an aria-label must not hide either (review R42).
      labelText: [...(el.labels || []),
        ...String(el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)).filter(Boolean)]
        .map((l) => l.innerText || l.textContent || '').join(' '),
      placeholder: el.getAttribute('placeholder'),
      ariaLabel: el.getAttribute('aria-label'),
      role: el.getAttribute('role'),
      inSearch: T.inSearch(el),
      contentEditable: el.isContentEditable
    };
  }

  // What the tester chose to keep and the commercial hosts it never applies to (ADR 0007), as the worker
  // told this tab; none told, nothing kept. The worker decides it all again for every step.
  const maskOptions = () => ({
    env: config.commercial ? 'commercial' : 'standard',
    keywords: config.keywords,
    reveal: config.reveal,
    commercialHosts: config.commercialHosts
  });

  // ------------------------------------------------------------------ steps

  function emit(type, extra = {}) {
    lastStep = { type, at: Date.now() };
    // What the last operation caused so far goes first, or it would land after this one.
    readNotices();
    const sent = send('STEP', { type, pageUrl: location.href, ...extra });
    // A person's operation only: what a page reports does not open the window (T7).
    if (type !== 'tool') watchNotices();
    return sent;
  }

  // ---------------------------------------------------------------- notices

  // Only what the author declared as a notice, only for a moment after an operation, and only
  // what changed since it (ADR 0003, T7). Nothing is read from a commercial page.
  const NOTICE = '[role~="status"], [role~="alert"], [aria-live="polite"], [aria-live="assertive"]';
  const FIELDS = 'input, textarea, select, [contenteditable]';
  const NOTICE_MS = 5000;
  const NOTICE_SETTLE_MS = 200;
  const NOTICES_PER_OPERATION = 4;
  const NOTICE_CHARS = 1000;
  const SHOWN_BY = ['hidden', 'aria-hidden', 'class', 'style', 'open', 'role', 'aria-live'];
  let notices = null;

  /** The text a region shows, or '' when it is not a notice: a region with a field is a form, and a long one is content. */
  function noticeText(el) {
    if (el.closest('[aria-hidden="true"]') || el.isContentEditable) return '';
    if (el.matches(FIELDS) || el.querySelector(FIELDS)) return '';
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return '';
    const text = String(el.innerText || '').replace(/\s+/g, ' ').trim();
    return text.length > NOTICE_CHARS ? '' : text;
  }

  /** Each notice once: a region inside one that is read is part of it, and one inside a form region stands alone. */
  function noticeRegions() {
    const read = [...document.querySelectorAll(NOTICE)].map((el) => [el, noticeText(el)]).filter(([, text]) => text).slice(0, 50);
    return read.filter(([el]) => !read.some(([other]) => other !== el && other.contains(el)));
  }

  const noticeLevel = (el) => (el.matches('[role~="alert"], [aria-live="assertive"]') ? 'alert' : 'status');

  function readNotices() {
    const watch = notices;
    if (!watch || !config || config.commercial) return;
    for (const [el, text] of noticeRegions()) {
      if (watch.before.get(el) === text || watch.sent.has(text)) continue;
      if (watch.sent.size >= NOTICES_PER_OPERATION) return;
      watch.before.set(el, text);
      watch.sent.add(text);
      // Not emit: a notice is not an operation, and lastStep decides what an operation explains.
      // Masked and cut here, so the worker gets only what may be kept, as runs (T7); what the tester chose
      // to keep (text, url) is kept, as the worker keeps it (ADR 0007).
      const keep = S.keepFor(maskOptions(), 'text');
      send('STEP', { type: 'notice', pageUrl: location.href, notice: S.cleanLine(text, { keywords: config.keywords, maxLength: globalThis.OpScribeLimits.LIMITS.notice, ...keep }).runs, level: noticeLevel(el) });
    }
  }

  function stopNotices() {
    if (!notices) return;
    notices.observer.disconnect();
    clearTimeout(notices.settle);
    clearTimeout(notices.end);
    notices = null;
  }

  function watchNotices() {
    if (!config || config.commercial) return;
    stopNotices();
    const watch = {
      before: new Map(noticeRegions()),
      sent: new Set(),
      settle: 0,
      end: setTimeout(() => { readNotices(); stopNotices(); }, NOTICE_MS),
      observer: new MutationObserver(() => {
        clearTimeout(watch.settle);
        watch.settle = setTimeout(readNotices, NOTICE_SETTLE_MS);
      })
    };
    notices = watch;
    watch.observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: SHOWN_BY });
  }

  function currentValue(el) {
    if (el.isContentEditable) return el.innerText;
    if (el.tagName === 'SELECT') return [...el.selectedOptions].map((o) => o.text.trim()).join(', ');
    return el.value;
  }

  const fieldOf = (el) => (el.isContentEditable ? el.closest('[contenteditable=""],[contenteditable="true"]') || el : el);

  /**
   * The field as a person's operation leaves it, classified and masked at that moment: the page
   * may change the field's value or names before it is committed, and neither is taken (I1-I8, W7; #9).
   */
  function snapshot(el) {
    const value = currentValue(el);
    const meta = fieldMeta(el);
    const masked = S.maskFieldValue(value, meta, maskOptions());
    return {
      value,
      step: masked && {
        target: describe(el),
        // The field's names, not its value: the worker classifies them again (ADR 0003, I3/I4).
        field: { ...meta, contentEditable: undefined },
        value: masked.value,
        valueKinds: masked.kinds
      }
    };
  }

  /** Records what a person's last input left in the field; `now`: a trusted change with no input before it. */
  function commit(el, now = false) {
    if (!config) return;
    const taken = pending.get(el) || (now ? snapshot(el) : null);
    pending.delete(el);
    if (!taken || committed.get(el) === taken.value) return;
    committed.set(el, taken.value);
    if (!taken.step) return;
    return emit(el.tagName === 'SELECT' ? 'select' : 'input', taken.step);
  }

  /** The field a person's pending input belongs to, whatever the page has made of it since. */
  const pendingFor = (el) => [...pending.keys()].find((field) => field === el || field.contains(el));

  /** A value is committed on change or blur; what is still being typed when the recording stops is committed here (#9). */
  async function flush() {
    await Promise.all([...pending.keys()].map((el) => commit(el)));
  }

  const handlers = {
    focusin(event) {
      const el = asElement(event.composedPath()[0]);
      if (el && (isTextField(el) || el.tagName === 'SELECT') && !committed.has(el)) {
        // Pre-filled values are not something the user did.
        committed.set(el, currentValue(el));
      }
    },

    click(event) {
      // A checkbox or radio is recorded from the person's click (Space and arrow keys click it too), as
      // it is at that click; its change is not, since a page's click() makes a trusted change too (W7).
      const hit = asElement(event.composedPath()[0]);
      if (hit && isToggle(hit)) {
        const owner = pendingFor(hit);
        if (owner) commit(owner);
        emit('check', { target: describe(hit), checked: hit.checked });
        return;
      }
      // Enter in a field makes the browser "click" the submit button (detail 0, still
      // trusted). The key step already explains it; recording the click invents an action.
      if (event.detail === 0 && lastStep?.type === 'key' && Date.now() - lastStep.at < 800) return;
      const el = resolveTarget(event.composedPath()[0]);
      if (!el) return;
      // Fields are recorded by their change, not by the focusing click.
      if (isTextField(el) || isToggle(el) || el.tagName === 'SELECT' || el.tagName === 'OPTION') return;
      // A label with a control: the browser forwards the click to the control, which records itself.
      if (!T.isOperated(el) && el.closest('label')?.control) return;
      emit('click', { target: describe(el) });
    },

    change(event) {
      const el = asElement(event.composedPath()[0]);
      if (!el) return;
      // What was typed first, by the field it was typed into, not by what the field is now.
      const owner = pendingFor(el);
      if (owner) commit(owner);
      if (isToggle(el)) return; // Recorded from the click.
      if (el.tagName === 'INPUT' && el.type === 'file') {
        emit('upload', { target: describe(el), value: S.typed.file(el.files?.length || 0) });
      } else if (!owner && el.matches('input, select, textarea')) {
        commit(el, true);
      }
    },

    input(event) {
      const el = asElement(event.composedPath()[0]);
      if (!el) return;
      const field = fieldOf(el);
      // Every field whose change records a value: toggles and files record the change itself.
      if (isTextField(field) || (field.matches('input, select, textarea') && !isToggle(field) && field.type !== 'file')) {
        pending.set(field, snapshot(field));
      }
    },

    focusout(event) {
      const el = asElement(event.composedPath()[0]);
      const owner = el && pendingFor(el);
      if (owner) commit(owner);
    },

    keydown(event) {
      if (event.isComposing || event.keyCode === 229) return; // IME conversion, not a command
      const el = asElement(event.composedPath()[0]);
      const modifiers = ['ctrlKey', 'metaKey', 'altKey'].filter((m) => event[m]).map((m) => m.replace('Key', ''));
      if (event.key === 'Enter' && !event.shiftKey) {
        if (el && (el.tagName === 'TEXTAREA' || el.isContentEditable) && !modifiers.length) return;
        const owner = el && pendingFor(el);
        if (owner) commit(owner);
        emit('key', { key: [...modifiers, 'Enter'].join('+'), target: el ? describe(resolveTarget(el)) : undefined });
      } else if (event.key === 'Escape' && !event.shiftKey && !modifiers.length) {
        // Only a bare Escape (row T5); Shift+Escape or Ctrl+Escape is another command.
        emit('key', { key: 'Escape' });
      }
    }

    // No submit: a person's is explained by the click or Enter that caused it, and a submit
    // with neither is a page's own requestSubmit(), not the person's (W7, #37 R15).
  };

  for (const [type, handler] of Object.entries(handlers)) {
    window.addEventListener(type, (event) => {
      // Synthetic events (page scripts, automation) are not human operations.
      if (!config || !event.isTrusted) return;
      try { handler(event); } catch (error) { console.warn('[op-scribe] handler failed', type, error); }
    }, { capture: true, passive: true });
  }

  // ------------------------------------------------------- MAIN world relay

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== MAIN || typeof data.type !== 'string') return;

    if (data.type === 'REQUEST') {
      const result = config
        ? await send('WEBMCP_REQUEST', { op: String(data.op), args: data.args })
        : { ok: false, error: 'NOT_RECORDING' };
      window.postMessage({ source: ISO, type: 'RESPONSE', id: data.id, result: result ?? { ok: false, error: 'NO_RESPONSE' } },
        location.origin);
      return;
    }
    if (!config) return;
    if (data.type === 'TOOLS' && Array.isArray(data.names)) {
      send('WEBMCP_TOOLS', { names: data.names.slice(0, 50).map(String) });
    }
    if (data.type === 'TOOL_CALL') {
      // Arguments come from an agent or the page; mask them like typed input.
      emit('tool', { tool: String(data.name), args: S.maskArgs(data.args, maskOptions()), ok: data.ok !== false });
    }
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.from !== 'op-scribe/worker') return;
    if (message.type === 'OPS_PING') {
      sendResponse({ ok: true });
      if (!config) hello();
      return;
    }
    if (message.type === 'OPS_FLUSH') {
      flush().catch(() => {}).finally(() => sendResponse({ ok: true }));
      return true;
    }
    if (message.type === 'OPS_STOP') {
      config = null;
      forget();
      window.postMessage({ source: ISO, type: 'STOP' }, location.origin);
    }
    // Keywords added mid-recording apply to the next step; the worker tells, since the settings are
    // not readable here. The host lists stay as they were when the recording started (ADR 0001), so
    // commercial does not change. Only for the recording this page is in.
    if (message.type === 'OPS_KEYWORDS' && config && message.recording === config.recording && Array.isArray(message.keywords)) {
      config = { ...config, keywords: message.keywords };
    }
  });

  globalThis.__opScribeRecorder = { hello };
  hello();
})();
