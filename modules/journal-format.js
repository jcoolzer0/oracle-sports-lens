// The index stays small; every compressed chunk has a bounded decoded size.
// Shared by the browser reader and the Node recorder so both verify the same format.
export const JOURNAL_CHUNK_BYTES = 4 * 1024 * 1024;
const encoder = new TextEncoder();
const chunkName = /^forecast-journal\/([a-f0-9]{64})\.json\.gz$/;

export function validateEvents(events) {
  if (!Array.isArray(events)) throw Error("Invalid journal events");
  const ids = new Set();
  for (const event of events) {
    if (!event || typeof event.id !== "string" || !event.id || ids.has(event.id))
      throw Error("Invalid or duplicate journal event ID");
    ids.add(event.id);
  }
  return events;
}

export async function sha256(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export async function readJournalDocument(index, readChunk) {
  if (index?.schema === 1) {
    validateEvents(index.events);
    return index;
  }
  if (index?.schema !== 2 || !Array.isArray(index.chunks) ||
      !Number.isSafeInteger(index.eventCount) || index.eventCount < 0)
    throw Error("Invalid shared journal index");
  const paths = new Set();
  let total = 0;
  for (const chunk of index.chunks) {
    const match = typeof chunk.path === "string" && chunk.path.match(chunkName);
    if (!match || chunk.sha256 !== match[1] || paths.has(chunk.path) ||
        !Number.isSafeInteger(chunk.eventCount) || chunk.eventCount <= 0 ||
        !Number.isSafeInteger(chunk.bytes) || chunk.bytes <= 0 ||
        chunk.bytes > JOURNAL_CHUNK_BYTES + 65536)
      throw Error("Invalid journal chunk descriptor");
    paths.add(chunk.path);
    total += chunk.eventCount;
  }
  if (total !== index.eventCount) throw Error("Journal index event count mismatch");
  const events = [];
  // Bound concurrent downloads/decompression while preserving the recorded order.
  for (let offset = 0; offset < index.chunks.length; offset += 4) {
    const batch = await Promise.all(index.chunks.slice(offset, offset + 4).map(async chunk => {
      const bytes = new Uint8Array(await readChunk(chunk.path));
      if (bytes.byteLength !== chunk.bytes || await sha256(bytes) !== chunk.sha256)
        throw Error(`Journal chunk checksum mismatch: ${chunk.path}`);
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
      const text = await new Response(stream).text();
      if (encoder.encode(text).byteLength > JOURNAL_CHUNK_BYTES)
        throw Error(`Journal chunk exceeds decoded size limit: ${chunk.path}`);
      const data = JSON.parse(text);
      if (data.schema !== 1 || !Array.isArray(data.events) || data.events.length !== chunk.eventCount)
        throw Error(`Invalid journal chunk events: ${chunk.path}`);
      return data.events;
    }));
    for (const part of batch) for (const event of part) events.push(event);
  }
  validateEvents(events);
  const { chunks, eventCount, schema, ...metadata } = index;
  return { schema: 1, ...metadata, events };
}
