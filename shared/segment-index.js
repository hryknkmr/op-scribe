/**
 * op-scribe - the index of one closed segment of always-on recording (ADR 0008, section 6).
 *
 * An index is made by indexOf from two things only: a payload that passed the exit checks
 * (shared/payload.js checkPayload and the best-effort scan), and closeMeta, the three values the
 * worker decides when it closes a segment (closeReason, groupId, groupSeq). Nothing comes from the
 * recording as the browser holds it or from a raw value: every text and URL in an index is one the
 * payload already carries, as the same runs.
 *
 * checkIndex is the structural check of an index at its exits, in place of checkPayload (ADR 0008,
 * AGENTS.md). Like checkPayload it never calls shared/sanitize.js: it checks the shape of closeMeta and
 * then makes the index again from the payload, and anything that differs is refused. So an index can
 * hold nothing its payload does not.
 *
 * Classic script for the same reasons as shared/sanitize.js.
 */
(function (root) {
  'use strict';

  const D = root.OpScribeDescribe || require('./describe.js');

  const INDEX_SCHEMA = 'op-scribe.index/v1';
  // The values of closeReason, in the order one wins when several hold at once (ADR 0008, section 1).
  const CLOSE_REASONS = Object.freeze(['mode-off', 'day', 'no-tabs', 'usage', 'ops', 'duration', 'idle']);
  // The same form as a recording's id (shared/payload.js, row M2): the worker makes both with one function.
  const GROUP_ID = /^rec-[a-z0-9-]{1,40}$/;
  // A group closes 60 minutes in by default (ADR 0008, section 2); far more segments than that is a bug.
  const GROUP_SEQ_MAX = 100000;
  const STEP_TYPES = Object.freeze(['navigate', 'click', 'input', 'select', 'check', 'upload', 'key', 'tool', 'note', 'notice']);

  /**
   * Every field of an index with the row of ADR 0003 that decides it (X1-X4), for the test that ties
   * the two together as shapeRows does for the payload. The fields and their order are those indexOf writes.
   */
  const INDEX_SHAPE = Object.freeze({
    schema: 'X1',
    id: 'X1',
    startedAt: 'X1',
    endedAt: 'X1',
    lastUserActivityAt: 'X1',
    closeReason: 'X2',
    groupId: 'X2',
    groupSeq: 'X2',
    trimmed: 'X3',
    hosts: 'X4',
    pages: 'X4',
    counts: 'X3',
    notes: 'X3'
  });
  const indexRows = () => Object.entries(INDEX_SHAPE).map(([path, row]) => ({ path, row }));

  // A step a person did on a page: from a trusted event, and not written in the side panel (ADR 0008, section 1).
  const isHumanOp = (step) => step.source === 'user' && !D.isPanelNote(step);
  // As shared/describe.js decides them: a panel note without a kind is an expectation; with one, a memo.
  const isExpectation = (step) => step.type === 'note' && !step.kind && step.source === 'user';
  const isMemo = (step) => D.isPanelNote(step) && !!step.kind;

  /** The origin a URL's runs start with, or '' when its host is not plain text there (a URL masked whole). */
  function originOf(runs) {
    if (!Array.isArray(runs) || typeof runs[0] !== 'string') return '';
    const m = /^(https?:\/\/[^/?#\s]+)/i.exec(runs[0]);
    if (!m) return '';
    try { return new URL(m[1]).origin; } catch { return ''; }
  }

  // A step's time as an ISO date. checkPayload bounds t below only, so a t past what a Date holds is refused
  // here by name (UNINDEXABLE), never a RangeError from toISOString: the worker keeps such a segment (ADR 0008, 4.).
  const UNINDEXABLE = 'UNINDEXABLE';
  function isoAt(startedAt, t) {
    const ms = Date.parse(startedAt) + t;
    if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) throw new Error(UNINDEXABLE);
    return new Date(ms).toISOString();
  }

  // The tab a step happened in. A step without a number (every step of a v3 or v4 payload, which had no
  // tabs, #40) is in the one tab such a recording has: null.
  const tabKey = (step) => (Number.isInteger(step.tab) ? step.tab : null);

  /**
   * The index of a checked payload and its closeMeta. The pages follow each tab: a navigation opens a page
   * of its tab, and the steps of that tab after it belong to that page until its next navigation. Notes
   * written in the side panel belong to no page.
   */
  function indexOf(payload, closeMeta) {
    const rec = payload.recording;
    const steps = rec.steps || [];
    const human = steps.filter(isHumanOp);
    const last = human.length ? human[human.length - 1] : null;

    const hosts = [];
    const pages = [];
    const openPage = new Map();
    for (const step of steps) {
      if (step.type === 'navigate' && Array.isArray(step.url)) {
        // Each host as runs of one origin, as the payload holds a WebMCP site (W6): a list of plain strings
        // would read as one text whose parts are joined (runs), to the best-effort scan too.
        const origin = originOf(step.url);
        if (origin && !hosts.some((h) => h[0] === origin)) hosts.push([origin]);
        const page = { tab: tabKey(step), url: step.url, from: step.n, to: step.n, fromT: step.t, toT: step.t };
        pages.push(page);
        openPage.set(page.tab, page);
      } else if (!D.isPanelNote(step) && openPage.has(tabKey(step))) {
        const page = openPage.get(tabKey(step));
        page.to = step.n;
        page.toT = step.t;
      }
    }

    const byType = {};
    for (const type of STEP_TYPES) {
      const count = steps.filter((s) => s.type === type).length;
      if (count) byType[type] = count;
    }
    const tabs = steps.reduce((max, s) => (Number.isInteger(s.tab) && s.tab > max ? s.tab : max), 0);

    return {
      schema: INDEX_SCHEMA,
      id: rec.id,
      startedAt: rec.startedAt,
      endedAt: rec.endedAt,
      lastUserActivityAt: last ? isoAt(rec.startedAt, last.t) : null,
      closeReason: closeMeta.closeReason,
      groupId: closeMeta.groupId,
      groupSeq: closeMeta.groupSeq,
      trimmed: rec.trimmed || null,
      hosts,
      pages,
      counts: { steps: steps.length, human: human.length, tabs, byType },
      notes: {
        memos: steps.filter(isMemo).map((s) => s.n),
        expectations: steps.filter(isExpectation).map((s) => s.n),
        ng: steps.filter((s) => isExpectation(s) && s.verdict === 'ng').map((s) => s.n)
      }
    };
  }

  /** Why closeMeta is not three values the worker decides, as problems ({ path, problem }). */
  function closeMetaProblems(meta) {
    const problems = [];
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return [{ path: 'closeMeta', problem: 'not an object' }];
    if (!CLOSE_REASONS.includes(meta.closeReason)) problems.push({ path: 'closeReason', problem: 'not a close reason' });
    if (typeof meta.groupId !== 'string' || !GROUP_ID.test(meta.groupId)) problems.push({ path: 'groupId', problem: 'not a group id' });
    if (!Number.isInteger(meta.groupSeq) || meta.groupSeq < 1 || meta.groupSeq > GROUP_SEQ_MAX) problems.push({ path: 'groupSeq', problem: 'not a sequence number' });
    return problems;
  }

  // A plain object, as JSON.parse and structured clone make one: no prototype of its own to lend a field
  // that Object.keys, JSON.stringify and the scan would not see.
  const plain = (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  };

  // Equal as JSON values, whatever the order of an object's keys (an index read back from a file or IndexedDB).
  // Only own fields of plain objects and arrays count: what a prototype lends is never what is saved.
  // An object or array is checked even when both sides are the same one: indexOf hands on the payload's own
  // URL runs and trimmed, so identity would let their named fields or prototypes past the check.
  function same(a, b) {
    if (a === null || typeof a !== 'object') return a === b;
    if (Array.isArray(a) || Array.isArray(b)) {
      // Every index its own and nothing else (no hole, which every() would skip, and no named field).
      const dense = (v) => Array.isArray(v) && Object.getPrototypeOf(v) === Array.prototype && Object.keys(v).length === v.length;
      if (!dense(a) || !dense(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) if (!same(a[i], b[i])) return false;
      return true;
    }
    if (!plain(a) || !plain(b)) return false;
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && same(a[k], b[k]));
  }

  /**
   * The structural check of an index against the payload it was made from (row X1-X4, E1): [] when the
   * index is exactly indexOf(payload, its own closeMeta), else the problems. The payload itself must have
   * passed checkPayload already (the caller's): this check takes its fields as they are.
   */
  function checkIndex(index, payload) {
    if (!plain(index)) return [{ path: '', problem: 'not an object' }];
    const unknown = Object.keys(index).filter((k) => !Object.hasOwn(INDEX_SHAPE, k));
    const problems = unknown.map((k) => ({ path: k, problem: 'unknown field' }));
    // Every field its own: read through a prototype, a field would pass here and be missing from what is saved.
    for (const key of Object.keys(INDEX_SHAPE)) if (!Object.hasOwn(index, key)) problems.push({ path: key, problem: 'missing field' });
    if (index.schema !== INDEX_SCHEMA) problems.push({ path: 'schema', problem: 'unknown schema' });
    const meta = { closeReason: index.closeReason, groupId: index.groupId, groupSeq: index.groupSeq };
    problems.push(...closeMetaProblems(meta));
    if (problems.length) return problems;
    if (!payload?.recording?.endedAt) return [{ path: 'endedAt', problem: 'segment not closed' }];
    let expected;
    try {
      expected = indexOf(payload, meta);
    } catch (error) {
      if (error?.message === UNINDEXABLE) return [{ path: 'lastUserActivityAt', problem: 'payload cannot be indexed' }];
      throw error;
    }
    for (const key of Object.keys(INDEX_SHAPE)) {
      if (!same(index[key], expected[key])) problems.push({ path: key, problem: 'differs from the payload' });
    }
    return problems;
  }

  const api = { UNINDEXABLE, INDEX_SCHEMA, INDEX_SHAPE, CLOSE_REASONS, indexRows, indexOf, closeMetaProblems, checkIndex, isHumanOp };
  root.OpScribeSegmentIndex = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
