import { readdir, stat } from 'node:fs/promises';
const limit = 90 * 1024 * 1024;
async function check(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = new URL(entry.name + (entry.isDirectory() ? '/' : ''), directory);
    if (entry.isDirectory()) await check(path);
    else if ((await stat(path)).size > limit)
      throw Error(`Data file exceeds the 90 MiB safety limit; split or compress before committing: ${path.pathname}`);
  }
}
await check(new URL('../data/', import.meta.url));
console.log('Data files are below the GitHub file-size safety limit.');
