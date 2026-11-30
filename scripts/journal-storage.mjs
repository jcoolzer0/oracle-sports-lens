import { readFile, writeFile, mkdir, readdir, unlink, rename } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { JOURNAL_CHUNK_BYTES, readJournalDocument, sha256, validateEvents } from '../modules/journal-format.js';

export async function readJournalFile(indexPath) {
  const index = JSON.parse(await readFile(indexPath, 'utf8'));
  return readJournalDocument(index, path => readFile(new URL(path, indexPath)));
}

// Existing event objects, IDs, order and timestamps are preserved exactly.
// Deterministic boundaries keep sealed chunks unchanged when events are appended.
export async function writeJournalFile(indexPath, journal, { maxChunkBytes = JOURNAL_CHUNK_BYTES } = {}) {
  if (journal?.schema !== 1) throw Error('Invalid existing journal; refusing overwrite');
  validateEvents(journal.events);
  if (!Number.isSafeInteger(maxChunkBytes) || maxChunkBytes < 64 || maxChunkBytes > JOURNAL_CHUNK_BYTES)
    throw Error('Invalid journal chunk size');
  const prefix = '{"schema":1,"events":[';
  const suffix = ']}\n';
  const overhead = Buffer.byteLength(prefix + suffix);
  const chunks = [], bodies = [];
  let parts = [], size = overhead;
  async function seal() {
    if (!parts.length) return;
    const bytes = gzipSync(prefix + parts.join(',') + suffix, { level: 9 });
    const hash = await sha256(bytes);
    chunks.push({ path: `forecast-journal/${hash}.json.gz`, sha256: hash, bytes: bytes.length, eventCount: parts.length });
    bodies.push(bytes);
    parts = [];
    size = overhead;
  }
  for (const event of journal.events) {
    const text = JSON.stringify(event), bytes = Buffer.byteLength(text);
    if (overhead + bytes > maxChunkBytes) throw Error(`Journal event exceeds chunk size: ${event.id}`);
    if (size + bytes + (parts.length ? 1 : 0) > maxChunkBytes) await seal();
    size += bytes + (parts.length ? 1 : 0);
    parts.push(text);
  }
  await seal();
  const directory = new URL('forecast-journal/', indexPath);
  await mkdir(directory, { recursive: true });
  for (let i = 0; i < chunks.length; i++) {
    const target = new URL(chunks[i].path, indexPath);
    try { await writeFile(target, bodies[i], { flag: 'wx' }); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (!(await readFile(target)).equals(bodies[i])) throw Error(`Archived journal chunk mismatch: ${chunks[i].path}`);
    }
  }
  const { schema, events, ...metadata } = journal;
  const index = { schema: 2, ...metadata, eventCount: events.length, chunks };
  const temporary = new URL(indexPath.href + `.tmp-${process.pid}`);
  try {
    await writeFile(temporary, JSON.stringify(index, null, 2) + '\n');
    await rename(temporary, indexPath);
  } finally {
    await unlink(temporary).catch(e => { if (e.code !== 'ENOENT') throw e; });
  }
  // Replaced partial chunks remain in Git history. Keep only the chunks referenced
  // by the current index in the deployed site, avoiding unchecked archive growth.
  const keep = new Set(chunks.map(c => c.path.split('/').at(-1)));
  for (const name of await readdir(directory))
    if (/^[a-f0-9]{64}\.json\.gz$/.test(name) && !keep.has(name)) await unlink(new URL(name, directory));
  return index;
}
