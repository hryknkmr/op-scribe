/**
 * op-scribe - the exit for the readers' formats (ADR 0005): bug tickets and the session record,
 * and the recording as a Playwright test (Issue #2).
 *
 * Built only from a payload that passes checkPayload, and each whole text goes
 * through finalScan with the keywords as they are now and the real hosts behind
 * the aliases (AGENTS.md: every exit runs both). A text with a finding is not
 * returned, only the finding: the side panel copies or saves only what comes back.
 * exitScan is the side panel's exit scan of a payload: finalScan, by position for a
 * recording that keeps something as recorded (ADR 0007), with the commercial-host check.
 *
 * Classic script for the same reasons as shared/sanitize.js.
 */
(function (root) {
  'use strict';

  const S = root.OpScribeSanitize || require('./sanitize.js');
  const D = root.OpScribeDescribe || require('./describe.js');
  const P = root.OpScribePayload || require('./payload.js');
  const PW = root.OpScribePlaywright || require('./playwright.js');
  const { REVEAL_CATEGORIES, stepContext } = root.OpScribeLimits || require('./limits.js');

  // ------------------------------------------------------------------- the exit scan (ADR 0007)

  /** What a checked context reveals (limits.js), or null for none, a context that is not checked, or nothing chosen. */
  function revealOf(context) {
    const reveal = stepContext(context, 'standard')?.reveal;
    return reveal && REVEAL_CATEGORIES.some((k) => reveal[k] === true) ? reveal : null;
  }

  // Where a URL with a host may start: a scheme, or two slashes or backslashes (protocol-relative). What
  // follows is read by the URL parser itself, so every form it accepts is covered (backslashes, a special
  // scheme without slashes, an IPv4 number), not a list of the forms (reviews of #99).
  const URL_START = /[a-z][a-z0-9+.-]*:|[\\/]{2}/giu;
  const BASE = 'https://base.invalid/';
  // A word that may be a host anywhere in a text, in any form a host is written: letters, digits, marks, dots,
  // hyphens, colons and brackets (a name, an IDN, punycode, one label, an IPv4 or IPv6 address, bracketed or not).
  const HOST_WORD = /[\p{L}\p{N}\p{M}._:[\]-]+/gu;
  // Its ASCII pieces: a host written right next to other words ("2001:db8::2で") is one of them.
  const ASCII_PIECE = /[A-Za-z0-9._:[\]-]+/g;

  // The dots a URL's host parser reads as "." (WHATWG URL: U+3002, U+FF0E, U+FF61), which NFKC leaves but U+FF0E.
  const URL_DOTS = /[\u3002\uFF0E\uFF61]/g;
  const DECODERS = [(t) => t.normalize('NFKC'), S.cssUnescape, S.percentDecode, (t) => t.replace(URL_DOTS, '.')];
  const DECODE_ROUNDS = 4;
  /**
   * A text and every form NFKC, CSS unescaping, percent decoding and the URL's dots make of it, one after another in any order
   * (a percent-escaped CSS escape, say), up to DECODE_ROUNDS rounds: what the commercial-host check reads.
   */
  function decodings(text) {
    const seen = new Set([text]);
    let round = [text];
    for (let i = 0; i < DECODE_ROUNDS && round.length; i += 1) {
      const next = [];
      for (const t of round) {
        for (const decode of DECODERS) {
          let d;
          try { d = decode(t); } catch { continue; }
          if (!seen.has(d)) { seen.add(d); next.push(d); }
        }
      }
      round = next;
    }
    return [...seen];
  }

  /**
   * Every place a commercial host shows in the payload (ADR 0007, the commercial-host exit check): in a URL
   * or anywhere else in any string, as written, NFKC, CSS-unescaped or percent-decoded, a string next to a
   * string in runs read as one text too. The payload does not carry the list, so checkPayload cannot do this.
   */
  function commercialFindings(payload, commercialHosts) {
    const findings = [];
    // The list as the URL parser writes each host: an IDN as punycode (hostAllowed does that), and an IPv6
    // address given without brackets bracketed too, so 2001:db8:0::2 and 2001:db8::2 are one host.
    const list = [...(commercialHosts || []), ...(commercialHosts || []).map(String)
      .filter((h) => h.includes(':') && !h.includes('[')).map((h) => `[${h.trim()}]`)];
    // A host as the URL parser makes it ([2001:db8::1], 127.0.0.1 from 2130706433), with or without its brackets.
    const commercial = (host) => Boolean(host) && (S.hostAllowed(host, list) || S.hostAllowed(host.replace(/^\[(.*)\]$/, '$1'), list));
    // A word of a text read as a host, as written and as an IPv6 address in brackets, and each of its ASCII
    // pieces, without the dots and colons around it ("shop.example.com." ends a sentence).
    const wordHosts = (word) => {
      const forms = new Set([word, ...(word.match(ASCII_PIECE) || [])]);
      for (const f of [...forms]) {
        const trimmed = f.replace(/^[.:]+|[.:]+$/g, '');
        forms.add(trimmed);
        // host:port, or a word before a colon.
        for (const part of trimmed.split(/:(?=[^:]*$)/)) forms.add(part);
      }
      const hosts = [];
      for (const f of forms) {
        if (!f) continue;
        hosts.push(S.parsedHost(f));
        if (f.includes(':') && !f.startsWith('[')) hosts.push(S.parsedHost(`[${f}]`));
      }
      return hosts;
    };
    // The hosts a text starting at a URL_START may name: what the URL parser reads (against a base, for a
    // protocol-relative one), and the authority read by hand, whole and up to its first character that is in
    // no host (a word written right after it): the parser alone would read "intranet。で" as another host.
    const urlHosts = (from) => {
      const hosts = [];
      const rest = from.split(/[\s<>"'‹›]/u)[0];
      try {
        const host = new URL(rest, BASE).hostname;
        if (host && host !== 'base.invalid') hosts.push(S.parsedHost(host));
      } catch { /* no URL the parser reads */ }
      const authority = rest.replace(/^[a-z][a-z0-9+.-]*:/iu, '').replace(/^[\\/]*/u, '').split(/[\\/?#]/u)[0];
      const host = authority.slice(authority.lastIndexOf('@') + 1);
      const bare = /^\[[^\]]*\]/u.exec(host)?.[0] ?? host.replace(/:\d*$/u, '');
      hosts.push(S.parsedHost(bare));
      const word = /^[\p{L}\p{N}.-]+/u.exec(bare)?.[0];
      if (word) hosts.push(S.parsedHost(word));
      return hosts.filter(Boolean);
    };
    const check = (text, path) => {
      // Every word read as a host, and every place a URL may start, by the hosts it may name.
      const hit = decodings(String(text)).some((v) => (v.match(HOST_WORD) || []).some((w) => wordHosts(w).some(commercial))
        || [...v.matchAll(URL_START)].some((m) => urlHosts(v.slice(m.index)).some(commercial)));
      if (hit) findings.push({ path: path || '(root)', kinds: ['commercial-host'] });
    };
    const walk = (v, path) => {
      if (typeof v === 'string') return check(v, path);
      if (Array.isArray(v)) {
        let joined = [];
        const flush = (i) => {
          if (joined.length > 1) check(joined.join(''), `${path}[${i}]`);
          joined = [];
        };
        v.forEach((item, i) => {
          walk(item, `${path}[${i}]`);
          if (typeof item === 'string') joined.push(item);
          else flush(i - 1);
        });
        flush(v.length - 1);
        return undefined;
      }
      if (v && typeof v === 'object') {
        for (const [k, item] of Object.entries(v)) {
          check(k, `${path}{key}`);
          walk(item, path ? `${path}.${k}` : k);
        }
      }
      return undefined;
    };
    walk(payload, '');
    return findings;
  }

  const prefixed = (base, findings) => findings.map((f) => ({ ...f,
    path: f.path === '(root)' ? base : `${base}${f.path.startsWith('[') ? '' : '.'}${f.path}` }));

  /** A value with every URL in it that may stay (urlMayStay) taken out, for the real-host scan (K5) only. */
  function withoutKeptUrls(value, commercialHosts) {
    const URL_LIKE = /(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s<>"'‹›]+/giu;
    const strip = (v) => {
      if (typeof v === 'string') return v.replace(URL_LIKE, (m, offset, all) => (S.urlMayStay(m, commercialHosts, all.slice(offset + m.length)) ? ' ' : m));
      if (Array.isArray(v)) return v.map(strip);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, strip(item)]));
      return v;
    };
    return strip(value);
  }

  /**
   * The exit's best-effort scan (E6) of a payload that passed checkPayload, by position (ADR 0007).
   * scan: { keywords, hosts, commercialHosts }; context: a checked context (limits.js) for this payload.
   * Without a checked context that reveals something, this is finalScan on the whole payload, as before.
   * With one: the commercial-host check first (a missing list stops every such payload: fail closed), then
   * each value in a position of a chosen category, in a standard step, is scanned keeping its patterns;
   * everything else as before. A keyword (K2) is looked for everywhere; a real host (K5) everywhere but in a
   * URL position or a URL that may stay. A template Markdown that is exactly what the recording makes is
   * judged by the recording it is made from (as the Gherkin); a Markdown edited by hand is scanned as written.
   */
  function exitScan(payload, scan, context) {
    const base = { keywords: scan.keywords, hosts: scan.hosts };
    const reveal = revealOf(context);
    if (!reveal) return S.finalScan(payload, base);
    const commercial = scan.commercialHosts;
    if (!Array.isArray(commercial)) return [{ path: '(policy)', kinds: ['commercial-hosts-unknown'] }];
    const findings = commercialFindings(payload, commercial);

    const rest = JSON.parse(JSON.stringify(payload));
    const pieces = [];
    // A position of runs (a page's text, a typed value, an argument) keeps a URL written in it by the url rule
    // whatever its own category (keepFor): with url chosen it is scanned by position too, its patterns kept
    // only when its own category is chosen.
    const take = (obj, key, path, category, runs = false) => {
      if (!obj || typeof obj !== 'object' || obj[key] === undefined || !(reveal[category] || (runs && reveal.url))) return;
      pieces.push({ path, value: obj[key], category });
      delete obj[key];
    };
    const takeLeaves = (parent, key, path) => {
      const node = parent[key];
      if (!node || typeof node !== 'object') return;
      if (typeof node.treatment === 'string') {
        pieces.push({ path, value: node, category: 'input' });
        parent[key] = null;
        return;
      }
      for (const k of Object.keys(node)) takeLeaves(node, k, Array.isArray(node) ? `${path}[${k}]` : `${path}.${k}`);
    };
    const rec = rest.recording;
    const steps = Array.isArray(rec.steps) ? rec.steps : [];
    const start = S.renderRuns(rec.startUrl);
    const startStep = steps.find((s) => s.url !== undefined && S.renderRuns(s.url) === start);
    if (startStep?.env === 'standard') take(rec, 'startUrl', 'recording.startUrl', 'url');
    steps.forEach((step, i) => {
      if (!step || step.env !== 'standard') return;
      const at = `recording.steps[${i}]`;
      // Read before the URL is taken out of this copy: a note with a URL is the page agent's (W8).
      const agentNote = step.type === 'note' && step.source === 'agent' && step.url !== undefined;
      take(step, 'url', `${at}.url`, 'url');
      take(step.target, 'href', `${at}.target.href`, 'url');
      const field = step.value?.field;
      if (field === 'secret') take(step, 'value', `${at}.value`, 'secret', true);
      else if (field && field !== 'file') take(step, 'value', `${at}.value`, 'input', true);
      // Only the leaves of the arguments (W1): their keys, which the page named, stay with the rest.
      if (reveal.input || reveal.url) takeLeaves(step, 'args', `${at}.args`);
      take(step.target, 'name', `${at}.target.name`, 'text', true);
      if (step.type === 'notice') take(step, 'notice', `${at}.notice`, 'text', true);
      // The page agent's note only; a note written in the panel is the tester's own text (ADR 0007).
      if (agentNote) take(step, 'note', `${at}.note`, 'text', true);
    });
    // A site's URL is no step's: kept only when its host is not commercial, which the check above settles.
    (Array.isArray(rec.webmcpTools) ? rec.webmcpTools : []).forEach((w, i) => take(w, 'site', `recording.webmcpTools[${i}].site`, 'url'));
    const repro = rest.reproduction;
    if (repro && repro.generator === 'template' && typeof repro.markdown === 'string'
      && repro.markdown === D.toMarkdown(D.buildReproduction(payload.recording, context))) delete repro.markdown;

    findings.push(...S.finalScan(rest, base));
    for (const { path, value, category } of pieces) {
      const keep = S.keepFor({ reveal, env: 'standard', commercialHosts: commercial }, category);
      findings.push(...prefixed(path, S.finalScan(value, { keywords: scan.keywords, ...keep })));
      if (category !== 'url') {
        // The real hosts only (K5): what else this pass would report, the first pass has judged.
        const hosts = S.finalScan(reveal.url ? withoutKeptUrls(value, commercial) : value, { hosts: scan.hosts, keepPatterns: true })
          .filter((f) => f.kinds.includes('host')).map((f) => ({ ...f, kinds: ['host'] }));
        findings.push(...prefixed(path, hosts));
      }
    }
    return findings;
  }

  /**
   * payload: what buildPayload made. scan: { keywords, hosts, commercialHosts } for the exit scan.
   * Returns { problems } when the payload fails the check, else
   * { tickets: [{ ref, text, findings }], session: { text, findings } | null, playwright: { text, findings } },
   * where text is null whenever findings is not empty. A session is null while
   * the recording has not ended.
   */
  function checkedFormats(payload, scan) {
    // Each renderer takes the context of the checked payload, never one made from its recording (ADR 0007).
    const { problems, context } = P.checkedContextOf(payload);
    if (problems.length) return { problems };
    // A recording that keeps something as recorded is judged by the positions of the recording each text is
    // made from (ADR 0007): the texts hold what it kept, wherever the renderer writes it.
    const revealed = revealOf(context) ? exitScan(payload, scan, context) : null;
    // scanned: what to scan when it is more than the text (the Playwright test's literals, unescaped).
    const guard = (text, scanned = text) => {
      const findings = revealed || S.finalScan(scanned, { keywords: scan.keywords, hosts: scan.hosts });
      return { text: findings.length ? null : text, findings };
    };
    // The Playwright draft (#2): not the whole file, but the steps it is made from and each literal that holds
    // their text, unescaped (owner decision 2026-11-05, ADR 0005). The generator's own code is no page text, so a
    // keyword such as "page" does not stop every draft; an escape in a literal cannot hide a keyword either.
    const guardPlaywright = (recording) => {
      const { text, pageTexts } = PW.buildPlaywright(recording, context);
      return guard(text, { id: recording.id, steps: recording.steps, ...Object.fromEntries(pageTexts.map((t, i) => [`literal${i}`, t])) });
    };
    const tickets = D.bugTickets(payload.recording, context).map(({ ref, text }) => ({ ref, ...guard(text) }));
    const session = D.sessionRecord(payload.recording, context);
    return { tickets, session: session === null ? null : guard(session), playwright: guardPlaywright(payload.recording) };
  }

  const api = { checkedFormats, exitScan };
  root.OpScribeFormats = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
