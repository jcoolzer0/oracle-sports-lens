import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { readJournalFile, writeJournalFile } from '../scripts/journal-storage.mjs';
import { readJournalDocument, JOURNAL_CHUNK_BYTES } from '../modules/journal-format.js';
import { frozenRecords, journalReview, loadSharedJournal } from '../modules/forecast-journal.js';

async function temporary(t) {
  const path = await mkdtemp(`${tmpdir()}/oracle-journal-`);
  t.after(() => rm(path, { recursive: true, force: true }));
  return new URL('forecast-journal.json', pathToFileURL(path + '/'));
}
const event = i => ({ id: `event-${i}`, type: 'forecast', note: 'Ω 🏈 '.repeat(20), sequence: i });
const journal = events => ({ schema: 1, lastCheckedAt: '2026-11-30T23:00:00Z', sourceCollectedAt: '2026-11-30T21:00:00Z', events });

test('migration round-trips every original event and frozen score through bounded compressed chunks', async t => {
  const path = await temporary(t);
  const forecast = {
    id: 'precog@1.2.1:game:forecast', type: 'forecast', game: 'game', lens: 'precog', version: '1.2.1',
    createdAt: '2026-11-20T12:00:00Z', kickoff: '2026-11-22T18:00:00Z',
    payload: { probabilityHome: .7, models: [], evidence: { homeGames: ['old'], awayGames: [] } },
  };
  const freeze = {
    id: 'precog@1.2.1:game:freeze', type: 'freeze', game: 'game', lens: 'precog', version: '1.2.1',
    createdAt: '2026-11-22T15:01:00Z', kickoff: forecast.kickoff, deadline: '2026-11-22T15:00:00Z', forecastId: forecast.id,
  };
  const settlement = { id: 'settlement', type: 'settlement', freezeId: freeze.id, homeScore: 20, awayScore: 10, createdAt: '2026-11-23T00:00:00Z' };
  const original = journal([forecast, freeze, settlement]);
  await writeFile(path, JSON.stringify(original, null, 2));
  const legacy = await readJournalFile(path);
  assert.deepEqual(legacy, original);
  const index = await writeJournalFile(path, legacy, { maxChunkBytes: 512 });
  assert.equal(index.schema, 2);
  assert.equal(index.eventCount, original.events.length);
  assert.ok(index.chunks.length > 1);
  for (const chunk of index.chunks) {
    const bytes = await readFile(new URL(chunk.path, path));
    assert.ok(gunzipSync(bytes).length <= 512);
    assert.equal(bytes.length, chunk.bytes);
  }
  const restored = await readJournalFile(path);
  assert.deepEqual(restored, original);
  assert.deepEqual(frozenRecords(restored.events), frozenRecords(original.events));
  assert.deepEqual(journalReview(restored.events, 'precog', '1.2.1'), journalReview(original.events, 'precog', '1.2.1'));
});

test('append and rollover keep sealed chunks stable, prune replaced tails, and preserve order', async t => {
  const path = await temporary(t);
  const first = journal(Array.from({ length: 5 }, (_, i) => event(i)));
  const a = await writeJournalFile(path, first, { maxChunkBytes: 512 });
  assert.ok(a.chunks.length >= 3);
  const b = await writeJournalFile(path, journal([...first.events, event(5), event(6)]), { maxChunkBytes: 512 });
  assert.deepEqual(b.chunks.slice(0, -2), a.chunks.slice(0, -1));
  assert.deepEqual((await readJournalFile(path)).events, [...first.events, event(5), event(6)]);
  const names = await readdir(new URL('forecast-journal/', path));
  assert.deepEqual(names.sort(), b.chunks.map(c => c.path.split('/').at(-1)).sort());
  const before = await readFile(path, 'utf8');
  await writeJournalFile(path, await readJournalFile(path), { maxChunkBytes: 512 });
  assert.equal(await readFile(path, 'utf8'), before);
});

test('missing or corrupted chunks fail closed and cannot initialize an empty journal', async t => {
  const path = await temporary(t);
  const index = await writeJournalFile(path, journal([event(0)]));
  const chunk = new URL(index.chunks[0].path, path);
  const original = await readFile(chunk);
  const damaged = Buffer.from(original);
  damaged[damaged.length - 1] ^= 1;
  await writeFile(chunk, damaged);
  await assert.rejects(readJournalFile(path), /checksum mismatch/);
  await assert.rejects(writeJournalFile(path, journal([event(0)])), /Archived journal chunk mismatch/);
  await unlink(chunk);
  await assert.rejects(readJournalFile(path), e => e.code === 'ENOENT' && e.path === chunk.pathname);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).eventCount, 1);
});

test('invalid counts, duplicate events, and oversized individual events cannot overwrite history', async t => {
  const path = await temporary(t);
  const index = await writeJournalFile(path, journal([event(0), event(1)]));
  const before = await readFile(path, 'utf8');
  await assert.rejects(writeJournalFile(path, journal([event(0), event(0)])), /duplicate/);
  await assert.rejects(writeJournalFile(path, journal([event(0)]), { maxChunkBytes: 64 }), /exceeds chunk/);
  assert.equal(await readFile(path, 'utf8'), before);
  await assert.rejects(readJournalDocument({ ...index, eventCount: 9 }, () => assert.fail('must validate index first')), /count mismatch/);
  const duplicate = { ...index, chunks: [...index.chunks, ...index.chunks], eventCount: 4 };
  await assert.rejects(readJournalDocument(duplicate, () => assert.fail('must reject duplicate paths first')), /descriptor/);
  const invalidPath = { ...index, chunks: [{ ...index.chunks[0], path: '../other.json.gz' }] };
  await assert.rejects(readJournalDocument(invalidPath, () => assert.fail('must reject paths outside the chunk directory')), /descriptor/);
  const invalidChunk = { ...index, eventCount: 1, chunks: [{ ...index.chunks[0], eventCount: 1 }] };
  await assert.rejects(readJournalDocument(invalidChunk, p => readFile(new URL(p, path))), /chunk events/);
  assert.equal(JOURNAL_CHUNK_BYTES, 4 * 1024 * 1024);
});

test('browser reader accepts both formats and retries a deployment race without losing events', async t => {
  const path = await temporary(t);
  const original = journal([event(0), event(1)]);
  const legacy = await loadSharedJournal(async () => Response.json(original));
  assert.deepEqual(legacy, original);
  const index = await writeJournalFile(path, original);
  let roots = 0, chunks = 0;
  const fetcher = async url => {
    if (url.pathname.endsWith('/forecast-journal.json')) {
      roots++;
      return Response.json(index);
    }
    chunks++;
    if (chunks === 1) return new Response('', { status: 404 });
    return new Response(await readFile(new URL('forecast-journal/' + url.pathname.split('/').at(-1), path)));
  };
  assert.deepEqual(await loadSharedJournal(fetcher), original);
  assert.equal(roots, 2);
  await assert.rejects(loadSharedJournal(async url => url.pathname.endsWith('/forecast-journal.json')
    ? Response.json(index) : new Response('', { status: 404 })), /Journal chunk HTTP 404/);
});

test('empty journal has a valid index with no chunk requests', async t => {
  const path = await temporary(t);
  const index = await writeJournalFile(path, journal([]));
  assert.equal(index.eventCount, 0);
  assert.deepEqual(index.chunks, []);
  assert.deepEqual(await readJournalDocument(index, () => assert.fail('no empty chunk fetches')), journal([]));
});
