/**
 * op-scribe - turns what a content script or the panel reports into a stored step.
 *
 * Runs in the service worker. Whatever the content script already did, every
 * step is sanitized again here: the environment is decided again from where
 * the message came from (ADR 0001), typed values are checked and re-masked,
 * URLs are aliased, user keywords masked, and redactions counted.
 *
 * No chrome.* here so the node tests can drive it. Classic script for the
 * same reasons as shared/sanitize.js.
 */
(function (root) {
  'use strict';

  const S = root.OpScribeSanitize || require('./sanitize.js');
  const { LIMITS, STEP_RULES, REDACTION_KINDS, REVEAL_CATEGORIES, typedAllowed, claimContextMaker, renderRuns, ellipsize, ALIAS_HOST } = root.OpScribeLimits || require('./limits.js');
  const { scrubText, scrubRuns, runKinds, cleanLine, oneLine, scrubUrl, hostAllowed, parsedHost, typed, classifyField, fieldTreatment, walkArgs, revealFor, keepFor } = S;

  const NOTE_KINDS = new Set(['bug', 'question', 'idea', 'next']);
  const STEP_TYPES = new Set(Object.keys(STEP_RULES));
  const NOTICE_LEVELS = new Set(['status', 'alert']);
  const FIELDS = new Set(['secret', 'pii', 'choice', 'search', 'text', 'file', 'arg']);
  const KEPT_LIMIT = LIMITS.kept;
  // ADR 0003 rows T4 and T5.
  const TOKEN = /^[a-z][a-z0-9-]{0,23}$/;
  const KEY = /^(?:ctrl\+)?(?:meta\+)?(?:alt\+)?Enter$|^Escape$/;
  // RegExp#test(undefined) tests the string "undefined".
  const is = (re, value) => typeof value === 'string' && re.test(value);

  /**
   * The recording's fixed host lists, taken from the settings when it started.
   * A name longer than a host can be (253) is no host and is left out; the panel
   * saves at most LIMITS.hosts names a list, so the recording stays bounded (review R41).
   * chosen: what the tester chose to keep for this recording (ADR 0007), made again here as four booleans,
   * only a true counting; nothing chosen is the default. Fixed for the whole recording, like the host lists.
   */
  function policyOf(settings, chosen = {}) {
    const list = (names) => [...new Set((names || []).map(String))].filter((h) => [...h].length <= LIMITS.host);
    const commercial = list(settings.commercialHosts);
    const policy = {
      commercialHosts: commercial.slice(0, LIMITS.hosts),
      // More production hosts than a recording holds (settings saved by an older version):
      // every step is commercial, the strict side, rather than some production host left out (review R42).
      allCommercial: commercial.length > LIMITS.hosts,
      // Fewer allowed names only alias more hosts: cutting this list is the strict side.
      hostAllowlist: list(settings.hostAllowlist).slice(0, LIMITS.hosts),
      reveal: revealOf(chosen)
    };
    CONTEXTS.set(policy, makeContext(policy.reveal));
    return policy;
  }

  /**
   * The checked context for the renderers (limits.js) of a policy that policyOf made here, or undefined
   * for any other object: a policy read back from storage or a message, or written by hand (ADR 0007).
   */
  const makeContext = claimContextMaker('policy');
  const CONTEXTS = new WeakMap();
  const contextOf = (policy) => (policy && typeof policy === 'object' ? CONTEXTS.get(policy) : undefined);

  /** Four booleans, true only for a category given as true (ADR 0007). */
  const revealOf = (chosen) => Object.fromEntries(REVEAL_CATEGORIES.map((k) => [k, chosen?.[k] === true]));
  /** Whether the tester chose to keep anything in this recording (ADR 0007): such a recording is never sent. */
  const revealsAny = (rec) => REVEAL_CATEGORIES.some((k) => rec?.policy?.reveal?.[k] === true);

  const hostOf = (url) => {
    try { return parsedHost(new URL(url).hostname); } catch { return ''; }
  };

  /** 'commercial' when any of the URLs (top page, frame) is on a listed production host. */
  function envOf(urls, policy) {
    if (policy.allCommercial) return 'commercial';
    return urls.some((url) => url && hostAllowed(hostOf(url), policy.commercialHosts)) ? 'commercial' : 'standard';
  }

  const hasCommercial = (rec) => (rec.steps || []).some((s) => s.env === 'commercial');

  /**
   * A typed value from the content script, checked and masked again. Anything
   * that is not a well-formed typed value is redacted, never kept.
   */
  function cleanValue(value, env, settings, field = null, keep = {}) {
    const fail = (f) => (f === 'file' ? typed.file(0) : typed.redacted(f, 'v'));
    if (!value || typeof value !== 'object' || typeof value.treatment !== 'string') return fail(field || 'text');
    const f = field || (FIELDS.has(value.field) ? value.field : 'text');
    // Only a field and kind the masking makes (TYPED_SCHEMA); anything else is redacted.
    // keep.context lets a secret or personal value be kept: a standard step of a recording that chose it (ADR 0007).
    if (!typedAllowed(value.treatment, f, value.kind, keep.context)) return fail(f);
    const { kind } = value;
    switch (value.treatment) {
      case 'redacted':
        if (f === 'file') return typed.file(Number.isInteger(value.count) && value.count >= 0 ? Math.min(value.count, LIMITS.fileCount) : 0);
        return typed.redacted(f, kind);
      case 'length':
        if (!Number.isInteger(value.length) || value.length < 0) return fail(f);
        return { treatment: 'length', field: f, kind, length: Math.min(value.length, LIMITS.typedLength) };
      case 'kept': {
        if (f === 'arg' && typeof value.number === 'number') {
          return env !== 'commercial' && Number.isFinite(value.number) && (keep.reveal?.input === true || Math.abs(value.number) < LIMITS.keptNumber)
            ? typed.keptNumber(value.number)
            : typed.redacted('arg', 'number');
        }
        if (f === 'file') return fail(f);
        // A secret or personal value is here only when typedAllowed let it be (ADR 0007): kept with its patterns.
        const revealed = f === 'secret' || f === 'pii';
        // Runs (#28): each string masked again, each masked part kept if it is one the masking makes.
        const runs = scrubRuns(value.text, {
          keywords: settings.keywords,
          maxLength: revealed ? LIMITS.revealedKept[f] : KEPT_LIMIT[f],
          keepPatterns: revealed || keep.reveal?.input === true,
          keepUrl: keep.keepUrl
        });
        if (!runs) return fail(f);
        if (!runs.length && env === 'commercial' && (f === 'text' || f === 'arg')) return typed.length(f, 'text', '');
        if (!runs.length) return typed.kept(f, []);
        if (env === 'commercial' && (f === 'text' || f === 'arg')) return fail(f);
        return typed.kept(f, runs);
      }
      default:
        return fail(f);
    }
  }

  /**
   * WebMCP arguments (rows W1-W5), walked by the same walkArgs as maskArgs:
   * the same limits, and a credential or personal key redacts its whole
   * subtree, whatever arrives. Typed leaves are checked again.
   */
  function cleanArgs(node, env, settings, keep) {
    return walkArgs(node, {
      keywords: settings.keywords,
      isLeaf: (n) => n === null || typeof n !== 'object' || typeof n.treatment === 'string',
      leaf: (n, masked) => {
        if (n === null || typeof n === 'boolean') return n;
        // Under a key of the masked form nothing chosen is kept: what the key was is not known here (W1, ADR 0007).
        if (n && typeof n === 'object') return cleanValue(n, env, settings, 'arg', masked ? { context: keep?.context } : keep);
        // A raw string or number never comes from maskArgs.
        return typed.redacted('arg', 'v');
      }
    });
  }

  const FIELD_OF = { secret: 'secret', pii: 'pii', choice: 'choice', search: 'search', free: 'text' };
  const NO_VALUE_TYPES = new Set(['file', 'checkbox', 'radio']);
  const STRICTNESS = { kept: 0, length: 1, redacted: 2 };
  const META_NAMES = ['tag', 'type', 'name', 'id', 'autocomplete', 'label', 'labelText', 'placeholder', 'ariaLabel', 'role'];

  /**
   * Rows I1-I8 again in the worker, before the value is looked at (review of
   * #22, R20): the content script sends the field's names (never its value)
   * and the worker classifies them, uncut, with the same classifyField. The
   * field that gives decides what the value may be and how long a kept text
   * may be. A field that is not recorded (I1), or a value whose field or kind
   * is not what the classification gives, drops the whole step: the worker
   * has no raw value to make the right one from. The names are not stored.
   * Returns the typed value, or null to drop the step.
   */
  function fieldValue(raw, env, settings, keep, chosen) {
    const meta = raw.field;
    if (!meta || typeof meta !== 'object') return null;
    const names = { inSearch: meta.inSearch === true };
    for (const k of META_NAMES) if (typeof meta[k] === 'string') names[k] = meta[k];
    // The step kind the content script gives each field (review R21): a select is
    // the select tag and nothing else, a file is an upload (I7) and a checkbox or
    // radio is a check with no value (I5). Anything else claims a value it has none of.
    const type = String(names.type || '').toLowerCase();
    if ((raw.type === 'select') !== (names.tag === 'select') || NO_VALUE_TYPES.has(type)) return null;
    const cls = classifyField(names);
    if (cls.kind === 'ignore') return null;
    const field = FIELD_OF[cls.kind];
    const value = raw.value;
    if (!value || typeof value !== 'object' || value.field !== field) return null;
    // A kept value has no kind (typed.kept): whether it may be kept at all is decided below (ADR 0007).
    if ((cls.kind === 'secret' || cls.kind === 'pii') && value.treatment !== 'kept' && value.kind !== cls.label) return null;
    // The treatment the content script gives this field in one environment or the other
    // (fieldTreatment, review R22). It may have judged the environment otherwise: a value
    // looser than this step's environment allows is made strict, never kept looser.
    // A secret or personal value may be kept when the recording chose its category (ADR 0007): kept is
    // expected in a standard step, and made strict in a commercial one, like any value looser than it may be.
    const revealable = { secret: chosen.secret, pii: chosen.input }[field] === true;
    const revealed = { secret: keep.reveal.secret, pii: keep.reveal.input }[field] === true;
    const expected = revealed ? 'kept' : fieldTreatment(cls, env);
    if (![fieldTreatment(cls, 'commercial'), fieldTreatment(cls, 'standard'), ...(revealable ? ['kept'] : [])].includes(value.treatment)) return null;
    if (STRICTNESS[value.treatment] < STRICTNESS[expected]) return typed.redacted(field, cls.label || 'v');
    return cleanValue(value, env, settings, field, keep);
  }

  /** The tester's expectation (ADR 0005): a note without a kind, written in the side panel. */
  const isExpectation = (step) => step.type === 'note' && step.kind === undefined && step.source === 'user';

  const REF_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';
  /**
   * A random id for an expectation, E- and 6 characters, drawn again while a step of the
   * recording has it. No history of ids is kept: one that went with its step may come
   * back, which ADR 0005 accepts (36^6 ids).
   */
  function newRef(rec) {
    for (;;) {
      let id = 'E-';
      while (id.length < 8) {
        const [b] = crypto.getRandomValues(new Uint8Array(1));
        // 252 = 7 * 36: no character is likelier than another.
        if (b < 252) id += REF_CHARS[b % 36];
      }
      if (!(rec.steps || []).some((s) => s.ref === id)) return id;
    }
  }

  /**
   * raw: what the content script, the panel or the tab listener reported.
   * from: { tabUrl, frameUrl, tab } as Chrome reports the sender, with the worker's number for the
   * tab (#40); empty for the panel.
   * Returns the step to store, or null when it is not a step this recorder knows.
   */
  function cleanStep(raw, rec, settings, from = {}) {
    const type = String(raw.type);
    if (!STEP_TYPES.has(type)) return null;
    const policy = rec.policy;
    const env = from.tabUrl || from.frameUrl
      ? envOf([from.tabUrl, from.frameUrl], policy)
      : (hasCommercial(rec) ? 'commercial' : 'standard');
    // What a page shows is not kept from a commercial page, whatever the content script sent (T7).
    if (type === 'notice' && env === 'commercial') return null;
    const ctx = { ...policy, aliases: rec.aliases, keywords: settings.keywords, env };
    // What the tester chose to keep, for this step (ADR 0007): nothing in a commercial step (revealFor).
    // context is what typedAllowed reads: only this worker and checkPayload make one.
    const chosen = revealOf(policy.reveal);
    const reveal = revealFor({ reveal: chosen, env });
    const keepOf = (category) => keepFor({ reveal: chosen, env, commercialHosts: policy.commercialHosts }, category);
    const keep = { reveal, context: { env, reveal: chosen }, keepUrl: keepOf('input').keepUrl };
    // The real hosts this recording knows: page text that names one cannot leave (T3, T7, K5).
    const knownHosts = () => [...S.aliasedHosts(rec.aliases), ...policy.commercialHosts.map((h) => String(h).replace(/^\*\./, ''))].filter(Boolean);
    // A page's text (category text) keeps what the tester chose; the panel's and a tool's name keep nothing (ADR 0007).
    const text = (value, maxLength, category) => {
      return cleanLine(value, { keywords: settings.keywords, maxLength, ...(category && keepOf(category)) }).runs;
    };
    let site;
    const url = (value, page = false) => {
      const r = scrubUrl(value, ctx);
      if (page) site = r.origin;
      return r.url;
    };

    // Where a step came from follows from its kind (W7): a navigation and a notice are unknown, a tool call and an
    // expectation from the page are agent, everything else - what the content script saw a person do,
    // a note in the side panel - is user. The worker marks the page's expectation (raw.source).
    const source = type === 'navigate' || type === 'notice' ? 'unknown' : type === 'tool' || (type === 'note' && raw.source === 'agent') ? 'agent' : 'user';
    // The page's expectation belongs to its page (W8): without one it is not recorded.
    if (type === 'note' && source === 'agent' && !raw.pageUrl) return null;
    const step = { type, t: Math.max(0, Date.now() - rec.startedAt), env, source };
    // The tab the step happened in, as the worker numbers it (T9, #40); a panel note has none.
    if (Number.isInteger(from.tab) && from.tab >= 1 && !(type === 'note' && source === 'user')) step.tab = from.tab;
    // A note of the person's is written in the side panel and belongs to no page (W7, W8).
    if (raw.pageUrl && !(type === 'note' && source === 'user')) {
      // A page on a host past the alias limit is not recorded (K5; review R42).
      if (scrubUrl(raw.pageUrl, { ...ctx, aliases: { ...rec.aliases } }).untracked) return null;
      step.url = url(raw.pageUrl, true);
    }
    if (raw.target) {
      const t = raw.target;
      step.target = {};
      if (is(TOKEN, t.role)) step.target.role = t.role;
      if (is(TOKEN, t.tag)) step.target.tag = t.tag;
      if (t.name) step.target.name = text(t.name, LIMITS.name, 'text');
      // A selector is a locator, not prose: if anything had to be masked, drop it entirely.
      if (t.selector) {
        const r = scrubText(oneLine(t.selector), { keywords: settings.keywords });
        const selector = renderRuns(r.runs);
        // CSS escapes undone, and the real hosts this recording knows, too (T3, K5; review R23).
        if (S.finalScan(oneLine(t.selector), { keywords: settings.keywords, hosts: knownHosts() }).length) r.kinds.push('selector');
        // Cut like any kept text, with the "…" that says so (T3; review R21).
        if (!r.kinds.length) step.target.selector = ellipsize(selector, LIMITS.selector);
      }
      if (t.href) step.target.href = url(t.href);
    }
    if (type === 'input' || type === 'select') {
      const value = fieldValue(raw, env, settings, keep, chosen);
      if (!value) return null;
      step.value = value;
    }
    if (type === 'upload') step.value = cleanValue(raw.value, env, settings, 'file');
    if (raw.checked !== undefined) step.checked = Boolean(raw.checked);
    if (is(KEY, raw.key)) step.key = raw.key;
    if (type === 'tool') {
      step.tool = text(raw.tool, LIMITS.tool);
      step.ok = raw.ok !== false;
      step.source = 'agent';
      if (raw.args !== undefined) {
        step.args = cleanArgs(raw.args, env, settings, keep);
      }
    }
    if (type === 'note') {
      // The page's agent's note is the page's text (ADR 0007); a note written in the panel is not.
      step.note = text(raw.note, LIMITS.note, source === 'agent' ? 'text' : undefined);
      if (NOTE_KINDS.has(raw.kind)) step.kind = raw.kind;
      // The tester's expectation gets an id of its own, never one that arrived (ADR 0005).
      if (isExpectation(step)) step.ref = newRef(rec);
    }
    if (type === 'notice') {
      // Runs (#28), masked in the page and again here; anything else is refused.
      const runs = scrubRuns(raw.notice, { keywords: settings.keywords, maxLength: LIMITS.notice, ...keepOf('text') });
      if (!runs || !renderRuns(runs).trim()) return null;
      step.notice = runs.map((p) => (typeof p === 'string' ? oneLine(p) : p));
      // What the tester chose to keep in a notice is not a find here (ADR 0007); a real host it names still is (K5).
      if (S.finalScan({ notice: step.notice }, { hosts: knownHosts(), ...keepOf('text') }).length) return null;
      if (NOTICE_LEVELS.has(raw.level)) step.level = raw.level;
    }
    // Only what this kind of step may carry, and nothing without what it must (row T6).
    const rule = STEP_RULES[type];
    for (const f of Object.keys(step)) {
      if (!['type', 't', 'env', 'source', 'tab'].includes(f) && !rule.allowed.includes(f)) delete step[f];
    }
    // The site of the page, as the recording names it: WebMCP returns a site its own steps by it (W8, #17).
    // Kept in the browser only; buildPayload copies the fields of SHAPE, which has none for it.
    if (site) step.site = site;
    if (rule.required.some((f) => step[f] === undefined || step[f] === '' || (Array.isArray(step[f]) && !step[f].length))) return null;
    return step;
  }

  /**
   * Every answer WebMCP gives the page is an exit (rows W8, E6): the whole
   * object goes through the final scan with the keywords as they are now and
   * the real hosts behind the aliases, and is withheld on a find (review R37).
   * steps: the steps a Gherkin in the reply was built from. The final scan
   * does not read a Gherkin as text, so they are scanned in its place (E3, #28).
   */
  function guardReply(reply, rec, settings, steps = []) {
    return S.finalScan({ reply, steps }, { keywords: settings.keywords, hosts: S.aliasedHosts(rec.aliases) }).length ? { ok: false, error: 'BLOCKED_SUSPECTED_LEAK' } : reply;
  }

  // The origin of a URL whose host is an alias. A real host of that form is never recorded (U4), so every match is one.
  const ALIAS_ORIGIN = new RegExp(`^(https?:\\/\\/)(${ALIAS_HOST.source.slice(1, -1)})(?=[/?#]|$)`);

  /**
   * An alias numbers a site in the whole recording: site-2 says another site came first.
   * The page gets aliases of its own from site-1, its site first when it is an alias and then
   * in the order its steps name them, so a reply tells nothing of the other sites (W8; review
   * of #37 R12). An allowed host keeps its name (U4). The tabs are numbered the same way (T9, #40):
   * in the order the site's own steps name them, so a reply tells nothing of the other tabs.
   * Only hosts and tab numbers change (url, target.href, tab): text is the page's own and stays as it is.
   */
  function localAliases(site, steps) {
    const names = new Map();
    const tabs = new Map();
    const swap = (u) => {
      const m = ALIAS_ORIGIN.exec(u);
      if (!m) return u;
      if (!names.has(m[2])) names.set(m[2], `site-${names.size + 1}.invalid`);
      return `${m[1]}${names.get(m[2])}${u.slice(m[0].length)}`;
    };
    const runs = (url) => typeof url === 'string' ? swap(url)
      : Array.isArray(url) && typeof url[0] === 'string' ? [swap(url[0]), ...url.slice(1)] : url;
    const here = swap(site);
    return {
      site: here,
      steps: steps.map((s) => {
        const local = { ...s };
        if (s.url !== undefined) local.url = runs(s.url);
        if (s.target?.href !== undefined) local.target = { ...s.target, href: runs(s.target.href) };
        if (s.tab !== undefined) {
          if (!tabs.has(s.tab)) tabs.set(s.tab, tabs.size + 1);
          local.tab = tabs.get(s.tab);
        }
        return local;
      }),
    };
  }

  /**
   * What WebMCP tells a page on site about the recording (row W8): the steps on
   * that site, its own notes included (an agent's note carries the URL of the
   * page it came from), and nothing about the rest - no panel note, no count of
   * the whole recording (#17). Null for another op.
   */
  function webmcpReply(rec, settings, recordedSite, op) {
    const D = root.OpScribeDescribe || require('./describe.js');
    const { site, steps: own } = localAliases(recordedSite, rec.steps.filter((s) => s.site === recordedSite));
    // A recording that keeps what the tester chose gives the page nothing made from what it holds (W8, ADR 0007):
    // the page's script reads every reply, and what was kept may leave only by saving or copying it.
    const revealed = revealsAny(rec);
    if (op === 'status') {
      return guardReply({ ok: true, recording: true, ...(!revealed && { site }), stepsOnThisSite: own.length }, rec, settings);
    }
    if (op === 'reproduction' && revealed) return { ok: false, error: 'REVEALED' };
    if (op === 'reproduction') {
      // No recording id: one id handed to every site would tie them together (W8; review of #37 R4).
      const scoped = { ...rec, id: undefined, steps: own, startUrl: own[0]?.url };
      const markdown = D.toMarkdown(D.buildReproduction(scoped));
      const gherkin = D.toGherkin(scoped, { envSteps: rec.steps });
      return guardReply({ ok: true, site, steps: own.length, markdown, gherkin }, rec, settings, own);
    }
    return null;
  }

  const bytesOf = (value) => new TextEncoder().encode(JSON.stringify(value)).length;

  /**
   * Marks that a limit kept a step out (ADR 0005): user when it was the person's, other
   * when it was a navigation, a notice or what the page reported. Only ever stronger,
   * none -> other -> user, so the panel's delete or a later step never clears it.
   */
  function promoteTrimmed(rec, source) {
    const mark = source === 'user' ? 'user' : 'other';
    if (rec.trimmed === 'user' || rec.trimmed === mark) return;
    rec.trimmed = mark;
  }

  /** The step that goes first when a recording is past a limit: the oldest the page reported, else the oldest (W7, #17). */
  const reported = (s) => s.source !== 'user';
  const nextToDrop = (rec) => Math.max(rec.steps.findIndex(reported), 0);
  // The steps not from the person on one site: the limit is a site's own, so what one page can add
  // tells it nothing about the other sites (W7, W8; owner decision on #37).
  const reportedOn = (rec, site) => rec.steps.filter((s) => reported(s) && s.site === site);

  /**
   * Adds a cleaned step. Past the step limit, or past the size the session
   * storage holds, the oldest steps go first, so the newest step is always
   * kept and the recording can always be saved (review R40).
   */
  function appendStep(rec, step) {
    if (!step) return false;
    // What a site reports is kept up to agentSteps; past it the new one is not recorded (W7, #17),
    // and the recording says a step is missing (ADR 0005).
    if (reported(step) && reportedOn(rec, step.site).length >= LIMITS.agentSteps) {
      promoteTrimmed(rec, step.source);
      return false;
    }
    // At the step limit with only the person's steps, a reported step would go itself: not recorded,
    // and the recording - its revision too - stays as it was (E4; review of #37 R11) but for the mark.
    if (reported(step) && rec.steps.length >= LIMITS.steps && !rec.steps.some(reported)) {
      promoteTrimmed(rec, step.source);
      return false;
    }
    rec.revision = (rec.revision || 0) + 1;
    rec.steps.push(step);
    // Past the step limit the steps the page reported go first, oldest first, whoever added the
    // new one; a reported step with none to give way goes itself. The person's go only after them.
    while (rec.steps.length > LIMITS.steps) promoteTrimmed(rec, rec.steps.splice(nextToDrop(rec), 1)[0].source);
    fitRecord(rec);
    return rec.steps[rec.steps.length - 1] === step;
  }

  /**
   * Cleans and adds a step in one go. Cleaning names new sites; a step that is not
   * recorded - not a step, not kept, or past a limit - leaves them as they were (W7, E4;
   * review of #37 R14). What was redacted is counted from the recording as saved (redactionsOf). A limit that kept it out
   * still marks the recording trimmed (ADR 0005).
   * keep: whether to add the cleaned step at all (a navigation to where the tab already is).
   * Returns { step, changed }: the step when it is recorded (else null), and whether the
   * recording changed at all - the step, or only its trimmed mark. The caller saves on changed.
   */
  function addStep(rec, raw, settings, from, keep = () => true) {
    const aliases = { ...rec.aliases };
    const trimmed = rec.trimmed;
    const step = cleanStep(raw, rec, settings, from);
    if (step && keep(step) && appendStep(rec, step)) return { step, changed: true };
    rec.aliases = aliases;
    return { step: null, changed: rec.trimmed !== trimmed };
  }

  /**
   * The one way a recording is made to fit its share of the session storage
   * (storeBytes): appendStep runs it, and the worker runs it on every save,
   * whatever changed (review R43). reserve: bytes kept free for what the worker adds after it (usage).
   */
  function fitRecord(rec, reserve = 0) {
    if (!rec?.steps) return;
    // More reported steps on a site than agentSteps (a recording saved before the limit): its oldest go (W7).
    let changed = false;
    for (const site of new Set(rec.steps.filter(reported).map((s) => s.site))) {
      const extra = reportedOn(rec, site).slice(0, -LIMITS.agentSteps);
      if (!extra.length) continue;
      rec.steps = rec.steps.filter((s) => !extra.includes(s));
      extra.forEach((s) => promoteTrimmed(rec, s.source));
      changed = true;
    }
    if (changed) rec.revision = (rec.revision || 0) + 1;
    // One full count a step (at most 3 bytes a UTF-16 unit, so most recordings skip even that),
    // then each removed step's own size and its comma.
    const json = JSON.stringify(rec);
    if (json.length * 3 + reserve <= LIMITS.storeBytes) return;
    let bytes = new TextEncoder().encode(json).length;
    // The rest of the recording is bounded (hosts, aliases), so dropping steps always gets under;
    // a single step too large for the room is dropped too rather than break the save (review R41).
    // The steps the page reported go first, oldest first, then the person's (W7, #17).
    const before = rec.steps.length;
    // Steps will go, so the recording gets its trimmed mark: room for it is kept, so the
    // recording still fits once marked (ADR 0005). user is shorter than other.
    const mark = bytes + reserve > LIMITS.storeBytes && !rec.trimmed ? bytesOf({ trimmed: 'other' }) : 0;
    while (rec.steps.length && bytes + mark + reserve > LIMITS.storeBytes) {
      const [gone] = rec.steps.splice(nextToDrop(rec), 1);
      promoteTrimmed(rec, gone.source);
      bytes -= bytesOf(gone) + 1;
    }
    // Steps went: a Markdown made from the recording before is stale now (E4; review R44).
    if (rec.steps.length !== before) rec.revision = (rec.revision || 0) + 1;
  }

  /**
   * What the tester writes for the whole recording (ADR 0005): scope and targetVersion
   * at start, notTested at stop. Masked like a note (T1); an empty one is not kept.
   */
  const RECORDING_TEXTS = { scope: LIMITS.scope, targetVersion: LIMITS.targetVersion, notTested: LIMITS.notTested };
  function setRecordingText(rec, field, value, settings) {
    if (!Object.hasOwn(RECORDING_TEXTS, field) || typeof value !== 'string') return;
    const r = cleanLine(value, { keywords: settings.keywords, maxLength: RECORDING_TEXTS[field] });
    if (!renderRuns(r.runs).trim()) return;
    rec[field] = r.runs;
  }

  // A masked part of a URL as privacy.redactions counts it (M1): an ID in the path is an id, a part starting with @ a
  // user, a query value a query, and a part masked for what it held (a keyword, a URL in it, a pattern) and the URL
  // masked whole a url.
  const URL_COUNT = Object.freeze({ id: 'id', user: 'user', v: 'query', url: 'url', masked: 'url' });

  /**
   * What privacy.redactions says (row M1, ADR 0007): the masked parts the recording holds now, counted
   * from it alone - the steps' runs, typed values and URLs, the tool lists and the tester's texts (the payload's
   * startUrl is a step's URL, startUrlOf, already counted there; rec.startUrl is never sent). A part
   * kept because the tester chose to is no masked part and is not counted; a keyword masked inside one is
   * (keyword). A step that went is no longer counted. The worker sets it on every save (mutate).
   */
  function redactionsOf(rec) {
    const kinds = [];
    const runs = (r) => { kinds.push(...runKinds(r)); };
    const url = (r) => {
      if (!Array.isArray(r)) return;
      for (const p of r) if (p && typeof p === 'object') kinds.push(URL_COUNT[p.redacted] || 'url');
    };
    const value = (v) => {
      if (!v || typeof v !== 'object') return;
      if (typeof v.treatment !== 'string') {
        Object.values(v).forEach(value);
        return;
      }
      if (v.treatment === 'kept') runs(v.text);
      else kinds.push(v.kind);
    };
    for (const s of rec?.steps || []) {
      url(s.url);
      url(s.target?.href);
      runs(s.target?.name);
      value(s.value);
      value(s.args);
      runs(s.tool);
      runs(s.note);
      runs(s.notice);
      runs(s.actual);
    }
    for (const field of Object.keys(RECORDING_TEXTS)) runs(rec?.[field]);
    for (const names of Object.values(rec?.webmcpTools || {})) if (Array.isArray(names)) names.forEach(runs);
    const counts = {};
    // Only the kinds the payload may count, and never past the limit.
    for (const kind of kinds) if (REDACTION_KINDS.includes(kind)) counts[kind] = Math.min((counts[kind] || 0) + 1, LIMITS.redactionCount);
    return counts;
  }

  /**
   * The tester's verdict on an expectation (ADR 0005). It names the recording and the
   * expectation's ref and nothing else: a step or a tool list that arrived meanwhile does
   * not refuse it, and of two updates to one ref the later stays. verdict is 'ok', 'ng'
   * or null (not judged); an NG needs an actual result with text in it once masked.
   * Leaves the recording as it was and says why when it does not update it.
   * revision does not move: a Markdown draft made earlier is not stale for this.
   */
  function setVerdict(rec, update, settings) {
    if (!rec || update?.recordingId !== rec.id) return { ok: false, reason: 'OTHER_RECORDING' };
    const { verdict } = update;
    if (!Object.hasOwn(update, 'verdict') || !(verdict === 'ok' || verdict === 'ng' || verdict === null)) return { ok: false, reason: 'BAD_VERDICT' };
    const step = rec.steps.find((s) => isExpectation(s) && s.ref === update.ref);
    if (!step) return { ok: false, reason: 'NO_REF' };
    if (verdict === 'ng') {
      const r = cleanLine(typeof update.actual === 'string' ? update.actual : '', { keywords: settings.keywords, maxLength: LIMITS.actual });
      if (!renderRuns(r.runs).trim()) return { ok: false, reason: 'NO_ACTUAL' };
      step.verdict = 'ng';
      step.actual = r.runs;
    } else {
      if (verdict === 'ok') step.verdict = 'ok';
      else delete step.verdict;
      delete step.actual;
    }
    return { ok: true };
  }

  /**
   * How full a recording is (ADR 0006): its steps, and its bytes counted as fitRecord counts them, without
   * the usage itself. The worker sets it once a save fits, keeping USAGE_RESERVE_BYTES free for it: the
   * largest usage there can be, with its key and a comma. The panel reads it; the payload never has it.
   */
  const USAGE_RESERVE_BYTES = bytesOf({ usage: { steps: LIMITS.steps, bytes: LIMITS.storeBytes } });
  function usageOf(rec) {
    const { usage, ...rest } = rec;
    return { steps: rest.steps.length, bytes: bytesOf(rest) };
  }

  /** The end of a recording: now, but never before its start, whatever the clock did (ADR 0005). */
  const endAt = (rec, now = Date.now()) => Math.max(now, rec.startedAt);

  const api = {
    policyOf, contextOf, revealsAny, envOf, oneLine, cleanStep, appendStep, addStep, fitRecord, guardReply, webmcpReply,
    isExpectation, setVerdict, setRecordingText, endAt, redactionsOf, usageOf, USAGE_RESERVE_BYTES
  };
  root.OpScribeRecord = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
