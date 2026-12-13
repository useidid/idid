import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { overview } from '../src/core/read.ts';
import {
  listInsights,
  listTopics,
  setTopicLinks,
  undoRun,
  upsertTopic,
  writeAnnotation,
  writeInsight,
} from '../src/core/write.ts';
import { InputError } from '../src/errors.ts';
import { openDatabase } from '../src/schema.ts';
import { ms, rows, seed, turn } from './helpers.ts';

const ENGINE = 'mcp:test';

/** A: three turns. B: forked from A after a2, with one turn of its own. */
function fixture() {
  const db = openDatabase(':memory:');
  const a = seed(db, 'A', [turn('a1', 0, 60), turn('a2', 100, 200), turn('a3', 300, 400)]);
  const b = seed(db, 'B', [turn('b1', 500, 600)], { history: ['a1', 'a2', 'b1'] });
  return { db, a, b };
}

const links = (db: DatabaseSync) =>
  rows(
    db,
    `SELECT l.session_id AS session, t.name AS topic, l.start_turn_id AS start, l.end_turn_id AS end,
            l.source, l.run_id IS NOT NULL AS run
       FROM topic_links l JOIN topics t ON t.id = l.topic_id ORDER BY l.session_id, t.name`,
  );
const count = (db: DatabaseSync, table: string) => rows(db, `SELECT COUNT(*) AS n FROM ${table}`)[0]!.n;

// --- topics ---

test('a topic is created once per name under a parent', () => {
  const { db } = fixture();
  const first = upsertTopic(db, { name: 'Billing', source: 'model' });
  const again = upsertTopic(db, { name: 'Billing', source: 'model', status: 'done' });
  const nested = upsertTopic(db, { name: 'Billing', parentId: first.id, source: 'model' });

  assert.deepEqual(
    [first.name, first.parentId, first.status, first.source],
    ['Billing', null, 'active', 'model'],
  );
  assert.deepEqual(again, first);
  assert.notEqual(nested.id, first.id);
  assert.equal(count(db, 'topics'), 2);
  assert.throws(() => upsertTopic(db, { source: 'model' }), new InputError('a new topic needs a name'));
  assert.throws(() => upsertTopic(db, { name: 'X', parentId: 'nope', source: 'model' }), /parent topic not found/);
});

test('a topic can be renamed, closed, moved under another and back to the top', () => {
  const { db } = fixture();
  const billing = upsertTopic(db, { name: 'Billing', source: 'model' });
  const topic = upsertTopic(db, { name: 'Invoises', source: 'model' });

  const renamed = upsertTopic(db, { id: topic.id, name: 'Invoices', status: 'done', source: 'model' });
  assert.deepEqual([renamed.id, renamed.name, renamed.status], [topic.id, 'Invoices', 'done']);
  assert.equal(upsertTopic(db, { id: topic.id, parentId: billing.id, source: 'model' }).parentId, billing.id);
  // Leaving the parent out keeps it; null takes the topic back to the top.
  assert.equal(upsertTopic(db, { id: topic.id, status: 'active', source: 'model' }).parentId, billing.id);
  assert.equal(upsertTopic(db, { id: topic.id, parentId: null, source: 'model' }).parentId, null);
  assert.deepEqual(
    listTopics(db).map((each) => [each.name, each.status, each.sessions]),
    [
      ['Billing', 'active', 0],
      ['Invoices', 'active', 0],
    ],
  );
  assert.throws(() => upsertTopic(db, { id: 'nope', name: 'X', source: 'model' }), /topic not found: nope/);
});

test('a topic cannot go under itself, nor take a name already in use beside it', () => {
  const { db } = fixture();
  const top = upsertTopic(db, { name: 'Top', source: 'model' });
  const middle = upsertTopic(db, { name: 'Middle', parentId: top.id, source: 'model' });
  const leaf = upsertTopic(db, { name: 'Leaf', parentId: middle.id, source: 'model' });

  assert.throws(() => upsertTopic(db, { id: top.id, parentId: leaf.id, source: 'model' }), /under itself/);
  assert.throws(() => upsertTopic(db, { id: top.id, parentId: top.id, source: 'model' }), /under itself/);
  upsertTopic(db, { name: 'Other', source: 'model' });
  assert.throws(() => upsertTopic(db, { id: top.id, name: 'Other', source: 'model' }), /already exists there/);
  assert.equal(listTopics(db).find((each) => each.id === top.id)!.name, 'Top');
});

test('a topic the user set is changed by the user only', () => {
  const { db } = fixture();
  const mine = upsertTopic(db, { name: 'Mine', source: 'user' });
  const auto = upsertTopic(db, { name: 'Auto', source: 'model' });

  assert.throws(
    () => upsertTopic(db, { id: mine.id, name: 'Renamed', source: 'model' }),
    new InputError('topic "Mine" was set by the user and can only be changed by them'),
  );
  // Asking for it by name hands it back untouched.
  assert.deepEqual(upsertTopic(db, { name: 'Mine', source: 'model' }), mine);
  // Once the user edits an automatic topic it is theirs.
  assert.equal(upsertTopic(db, { id: auto.id, name: 'Adopted', source: 'user' }).source, 'user');
  assert.throws(() => upsertTopic(db, { id: auto.id, status: 'archived', source: 'rule' }), InputError);
  assert.equal(upsertTopic(db, { id: mine.id, name: 'Renamed', source: 'user' }).name, 'Renamed');
});

// --- topic links ---

test('links are written for several sessions at once, each under a run of its own', () => {
  const { db, a, b } = fixture();
  const x = upsertTopic(db, { name: 'X', source: 'model' }).id;
  const y = upsertTopic(db, { name: 'Y', source: 'model' }).id;

  const results = setTopicLinks(db, {
    sessions: [
      {
        sessionId: a,
        links: [
          { topicId: x },
          { topicId: y, startTurnId: 'claude-code:a2', endTurnId: 'claude-code:a3', reason: 'switched' },
        ],
      },
      // A span may reach into the turns a fork inherited.
      { sessionId: b, links: [{ topicId: x, startTurnId: 'claude-code:a2', endTurnId: 'claude-code:b1' }] },
    ],
    source: 'model',
    engine: ENGINE,
  });

  assert.deepEqual(results.map((each) => [each.sessionId, each.written, each.skipped]), [
    [a, 2, undefined],
    [b, 1, undefined],
  ]);
  assert.deepEqual(links(db), [
    { session: a, topic: 'X', start: null, end: null, source: 'model', run: 1 },
    { session: a, topic: 'Y', start: 'claude-code:a2', end: 'claude-code:a3', source: 'model', run: 1 },
    { session: b, topic: 'X', start: 'claude-code:a2', end: 'claude-code:b1', source: 'model', run: 1 },
  ]);
  assert.deepEqual(rows(db, 'SELECT id, analyzer, engine, session_id, input_fingerprint FROM runs ORDER BY session_id'), [
    { id: results[0]!.runId, analyzer: 'topics', engine: ENGINE, session_id: a, input_fingerprint: `claude-code:a3|${ms(400)}|completed` },
    { id: results[1]!.runId, analyzer: 'topics', engine: ENGINE, session_id: b, input_fingerprint: `claude-code:b1|${ms(600)}|completed` },
  ]);
  assert.equal(rows(db, 'SELECT reason FROM topic_links WHERE reason IS NOT NULL')[0]!.reason, 'switched');
  assert.deepEqual(listTopics(db).map((each) => [each.name, each.sessions]), [['X', 2], ['Y', 1]]);
});

test('an automatic write replaces the earlier automatic links of the session, and only of that session', () => {
  const { db, a, b } = fixture();
  const x = upsertTopic(db, { name: 'X', source: 'model' }).id;
  const y = upsertTopic(db, { name: 'Y', source: 'model' }).id;
  const set = (sessionId: string, topicIds: string[], source: 'rule' | 'model' = 'model') =>
    setTopicLinks(db, {
      sessions: [{ sessionId, links: topicIds.map((topicId) => ({ topicId })) }],
      source,
      engine: ENGINE,
    });
  set(a, [x], 'rule');
  set(b, [x]);

  set(a, [y]);
  assert.deepEqual(links(db).map((each) => [each.session, each.topic, each.source]), [
    [a, 'Y', 'model'],
    [b, 'X', 'model'],
  ]);
  set(a, []);
  assert.deepEqual(links(db).map((each) => each.session), [b]);
});

test('links the user set stand: an automatic write for that session is not applied', () => {
  const { db, a } = fixture();
  const x = upsertTopic(db, { name: 'X', source: 'model' }).id;
  const y = upsertTopic(db, { name: 'Y', source: 'model' }).id;
  const set = (topicIds: string[], source: 'model' | 'user') =>
    setTopicLinks(db, {
      sessions: [{ sessionId: a, links: topicIds.map((topicId) => ({ topicId })) }],
      source,
      engine: ENGINE,
    })[0]!;

  set([x, y], 'model');
  // The user keeps X only. Their write replaces everything and carries no run.
  assert.deepEqual(set([x], 'user'), { sessionId: a, runId: null, written: 1 });
  assert.deepEqual(links(db), [{ session: a, topic: 'X', start: null, end: null, source: 'user', run: 0 }]);

  // The model brings Y back: refused, but the attempt is on record so the session is not analysed over and over.
  const refused = set([x, y], 'model');
  assert.deepEqual([refused.written, refused.skipped], [0, 'the user linked this session by hand']);
  assert.deepEqual(links(db).map((each) => [each.topic, each.source]), [['X', 'user']]);
  assert.equal(rows(db, `SELECT COUNT(*) AS n FROM runs WHERE id = '${refused.runId}'`)[0]!.n, 1);

  // The user can change their mind, and can unlink the session.
  set([y], 'user');
  assert.deepEqual(links(db).map((each) => [each.topic, each.source]), [['Y', 'user']]);
  set([], 'user');
  assert.deepEqual(links(db), []);
});

test('a link must name a topic that exists and turns of its own session, or nothing is written', () => {
  const { db, a, b } = fixture();
  const x = upsertTopic(db, { name: 'X', source: 'model' }).id;
  const attempt = (sessionId: string, link: { topicId: string; startTurnId?: string; endTurnId?: string }) => () =>
    setTopicLinks(db, {
      // The first session is fine: it must not be written either when the second fails.
      sessions: [
        { sessionId: a, links: [{ topicId: x }] },
        { sessionId, links: [link] },
      ],
      source: 'model',
      engine: ENGINE,
    });

  assert.throws(attempt('claude-code:nope', { topicId: x }), new InputError('session not found: claude-code:nope'));
  assert.throws(attempt(b, { topicId: 'nope' }), new InputError('topic not found: nope'));
  // a3 was written after B was forked.
  assert.throws(
    attempt(b, { topicId: x, startTurnId: 'claude-code:a3' }),
    new InputError(`turn claude-code:a3 is not part of session ${b}`),
  );
  assert.throws(attempt(b, { topicId: x, endTurnId: 'claude-code:zz' }), /is not part of session/);
  assert.throws(
    attempt(b, { topicId: x, startTurnId: 'claude-code:b1', endTurnId: 'claude-code:a1' }),
    /before it starts/,
  );
  assert.deepEqual([count(db, 'topic_links'), count(db, 'runs')], [0, 0]);
});

// --- annotations ---

const whole = (sessionId: string) => ({ sessionId, startTurnId: null, endTurnId: null, engine: ENGINE });
const notes = (db: DatabaseSync) =>
  rows(db, 'SELECT kind, start_turn_id AS start, value, source FROM annotations ORDER BY kind, start_turn_id');

test('a note replaces the earlier automatic one for the same kind and span', () => {
  const { db, a } = fixture();
  const first = writeAnnotation(db, { ...whole(a), kind: 'summary', value: { text: 'v1' }, source: 'rule' });
  const second = writeAnnotation(db, { ...whole(a), kind: 'summary', value: { text: 'v2' }, source: 'model' });
  writeAnnotation(db, { ...whole(a), kind: 'outcome', value: { state: 'stalled' }, source: 'model' });
  writeAnnotation(db, {
    ...whole(a),
    startTurnId: 'claude-code:a1',
    endTurnId: 'claude-code:a2',
    kind: 'summary',
    value: { text: 'first half' },
    source: 'model',
  });

  assert.notEqual(second.id, first.id);
  assert.deepEqual(notes(db), [
    { kind: 'outcome', start: null, value: '{"state":"stalled"}', source: 'model' },
    { kind: 'summary', start: null, value: '{"text":"v2"}', source: 'model' },
    { kind: 'summary', start: 'claude-code:a1', value: '{"text":"first half"}', source: 'model' },
  ]);
  assert.equal(count(db, 'runs'), 4);
  assert.deepEqual(rows(db, `SELECT analyzer, engine, session_id FROM runs WHERE id = '${second.runId}'`), [
    { analyzer: 'summary', engine: ENGINE, session_id: a },
  ]);
});

test('a note the user wrote stands until the user changes it', () => {
  const { db, a } = fixture();
  const summary = (text: string, source: 'model' | 'user') =>
    writeAnnotation(db, { ...whole(a), kind: 'summary', value: { text }, source });

  summary('by the model', 'model');
  const mine = summary('by me', 'user');
  assert.equal(mine.runId, null);
  assert.deepEqual(notes(db).map((each) => [each.value, each.source]), [['{"text":"by me"}', 'user']]);

  const refused = summary('by the model again', 'model');
  assert.deepEqual([refused.id, refused.skipped], [null, 'the user wrote this one by hand']);
  assert.deepEqual(notes(db).map((each) => each.value), ['{"text":"by me"}']);
  assert.equal(overview(db).sessions.find((each) => each.id === a)!.summary, 'by me');

  // Another kind, or another span, is another target: the model may still write those.
  assert.equal(
    writeAnnotation(db, { ...whole(a), kind: 'outcome', value: { state: 'active' }, source: 'model' }).skipped,
    undefined,
  );
  summary('by me, again', 'user');
  assert.deepEqual(notes(db).map((each) => each.value), ['{"state":"active"}', '{"text":"by me, again"}']);
});

test('a note on a span that does not fit its session is refused', () => {
  const { db, b } = fixture();
  assert.throws(
    () =>
      writeAnnotation(db, {
        ...whole(b),
        startTurnId: 'claude-code:a3',
        kind: 'summary',
        value: { text: 'x' },
        source: 'model',
      }),
    InputError,
  );
  assert.deepEqual([count(db, 'annotations'), count(db, 'runs')], [0, 0]);
});

// --- runs ---

test('a run remembers the state of the session it saw, unless the last turn was still running', () => {
  const { db, a } = fixture();
  const open = seed(db, 'O', [turn('o1', 700, 800), turn('o2', 900, null, { status: 'open', conclusionText: null })]);
  const x = upsertTopic(db, { name: 'X', source: 'model' }).id;
  const [seenA, seenOpen] = setTopicLinks(db, {
    sessions: [
      { sessionId: a, links: [{ topicId: x }] },
      { sessionId: open, links: [{ topicId: x }] },
    ],
    source: 'model',
    engine: ENGINE,
  });
  const fingerprint = (runId: string | null) =>
    rows(db, `SELECT input_fingerprint AS f FROM runs WHERE id = '${runId}'`)[0]!.f;

  assert.equal(fingerprint(seenA!.runId), `claude-code:a3|${ms(400)}|completed`);
  assert.equal(fingerprint(seenOpen!.runId), null);

  const stale = (analyzer?: string) =>
    overview(db, { only: 'stale', analyzer }).sessions.map((each) => each.id).sort();
  // B was never analysed. The open session was, but in a state not worth remembering.
  assert.deepEqual(stale(), ['claude-code:B', open]);
  assert.deepEqual(stale('topics'), ['claude-code:B', open]);
  assert.deepEqual(stale('summary'), [a, 'claude-code:B', open]);

  // A goes on: what was seen is out of date.
  seed(db, 'A', [turn('a1', 0, 60), turn('a2', 100, 200), turn('a3', 300, 400), turn('a4', 1000, 1100)]);
  assert.deepEqual(stale(), [a, 'claude-code:B', open]);
});

// --- insights ---

test("reports are only ever added, and the one shown is the user's, or else the latest", () => {
  const { db, a } = fixture();
  const basis = { spans: [{ sessionId: a, startTurnId: null, endTurnId: null }], stats: { timezone: 'UTC', presenceGapMinutes: 10 } };
  const write = (body: string, source: 'model' | 'user', dayStart = 0) =>
    writeInsight(db, {
      kind: 'daily',
      periodStart: ms(dayStart),
      periodEnd: ms(dayStart + 86_400),
      body,
      basis,
      source,
      engine: ENGINE,
    });
  const shown = () => listInsights(db).map((each) => [each.body, each.source]);

  const first = write('v1', 'model');
  assert.deepEqual(shown(), [['v1', 'model']]);
  write('v2', 'model');
  assert.deepEqual(shown(), [['v2', 'model']]);
  const mine = write('v3, edited by hand', 'user');
  write('v4', 'model');
  assert.deepEqual(shown(), [['v3, edited by hand', 'user']]);
  assert.equal(count(db, 'insights'), 4);
  assert.equal(mine.runId, null);
  assert.deepEqual(rows(db, `SELECT analyzer, engine, session_id FROM runs WHERE id = '${first.runId}'`), [
    { analyzer: 'daily', engine: ENGINE, session_id: null },
  ]);

  // Another period is another report. Newest period first.
  write('next day', 'model', 86_400);
  writeInsight(db, {
    kind: 'weekly',
    periodStart: ms(0),
    periodEnd: ms(7 * 86_400),
    body: 'the week',
    basis,
    source: 'model',
    engine: ENGINE,
  });
  assert.deepEqual(shown(), [
    ['next day', 'model'],
    ['v3, edited by hand', 'user'],
    ['the week', 'model'],
  ]);
  assert.deepEqual(listInsights(db, { kind: 'weekly' }).map((each) => each.body), ['the week']);
  assert.deepEqual(listInsights(db, { kind: 'daily', from: ms(86_400) }).map((each) => each.body), ['next day']);
  assert.deepEqual(listInsights(db, { kind: 'daily', to: ms(86_400) }).map((each) => each.body), ['v3, edited by hand']);
  assert.deepEqual(listInsights(db, { limit: 1 }).map((each) => each.body), ['next day']);
  assert.deepEqual(listInsights(db, { kind: 'weekly' })[0]!.basis, basis);
});

test('a report resting on a span that does not exist is refused', () => {
  const { db, b } = fixture();
  assert.throws(
    () =>
      writeInsight(db, {
        kind: 'daily',
        periodStart: ms(0),
        periodEnd: ms(86_400),
        body: 'x',
        basis: {
          spans: [{ sessionId: b, startTurnId: 'claude-code:a3', endTurnId: null }],
          stats: { timezone: 'UTC', presenceGapMinutes: 10 },
        },
        source: 'model',
        engine: ENGINE,
      }),
    InputError,
  );
  assert.deepEqual([count(db, 'insights'), count(db, 'runs')], [0, 0]);
});

// --- undo ---

test('undoing a run removes what it wrote, and nothing the user holds', () => {
  const { db, a, b } = fixture();
  const x = upsertTopic(db, { name: 'X', source: 'model' }).id;
  const [onA, onB] = setTopicLinks(db, {
    sessions: [
      { sessionId: a, links: [{ topicId: x }, { topicId: x, startTurnId: 'claude-code:a2' }] },
      { sessionId: b, links: [{ topicId: x }] },
    ],
    source: 'model',
    engine: ENGINE,
  });
  const note = writeAnnotation(db, { ...whole(a), kind: 'summary', value: { text: 'v1' }, source: 'model' });
  const report = writeInsight(db, {
    kind: 'daily',
    periodStart: ms(0),
    periodEnd: ms(86_400),
    body: 'v1',
    basis: { spans: [], stats: { timezone: 'UTC', presenceGapMinutes: 10 } },
    source: 'model',
    engine: ENGINE,
  });
  // One of the run's links has since been taken over by the user.
  db.exec(`UPDATE topic_links SET source = 'user' WHERE session_id = '${a}' AND start_turn_id IS NOT NULL`);

  assert.deepEqual(undoRun(db, onA!.runId!), { topicLinks: 1, annotations: 0, insights: 0 });
  assert.deepEqual(links(db).map((each) => [each.session, each.start, each.source]), [
    [a, 'claude-code:a2', 'user'],
    [b, null, 'model'],
  ]);
  assert.deepEqual(undoRun(db, note.runId!), { topicLinks: 0, annotations: 1, insights: 0 });
  assert.deepEqual(undoRun(db, report.runId!), { topicLinks: 0, annotations: 0, insights: 1 });
  assert.deepEqual([count(db, 'annotations'), count(db, 'insights')], [0, 0]);

  // The runs are gone with their rows, so the sessions count as not analysed.
  assert.deepEqual(rows(db, 'SELECT id FROM runs'), [{ id: onB!.runId }]);
  assert.throws(() => undoRun(db, onA!.runId!), new InputError(`run not found: ${onA!.runId}`));
  // Topics are not tied to a run and stay.
  assert.equal(count(db, 'topics'), 1);
});
