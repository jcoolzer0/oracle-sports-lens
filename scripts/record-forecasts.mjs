import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { readJournalFile, writeJournalFile } from './journal-storage.mjs';
import { loadBank, CODES } from '../modules/data.js';
import { loadHistory, legacySeason2 } from '../modules/legacy-season2.js';
import { adaptivePrecog } from '../modules/learning.js';
import { promotedPrecog } from '../modules/promotion.js';
import { advanceJournal } from '../modules/forecast-journal.js';
const journalPath = new URL('../data/forecast-journal.json', import.meta.url);
// curl preserves system CA trust and the cloud's injected HTTPS proxy.
const payloads = {};
const fetcher = async (url) => {
  try {
    const body = typeof url==='string' && url.startsWith('data/') ? await readFile(new URL('../'+url,import.meta.url),'utf8')
      : execFileSync('curl',['--fail','--silent','--show-error','--location','--max-time','30',String(url)],{encoding:'utf8',maxBuffer:20*1024*1024,stdio:['ignore','pipe','pipe']});
    payloads[String(url)] = body;
    return {ok:true,text:async()=>body};
  } catch { return {ok:false,status:503}; }
};
let journal;
try { journal=await readJournalFile(journalPath); }
catch(e) {
  // Only a missing root index permits initialization; a missing chunk is fatal.
  if(e.code!=='ENOENT' || e.path!==journalPath.pathname) throw e;
  journal={schema:1,events:[]};
}
if(journal.schema!==1||!Array.isArray(journal.events)) throw Error('Invalid existing journal; refusing overwrite');
const bank=await loadBank(2026,fetcher);
const history=Object.fromEntries(await Promise.all(CODES.map(async t=>[t,await loadHistory(t,fetcher)])));
const now=new Date().toISOString();
const lenses=[adaptivePrecog,promotedPrecog,{id:'legacy-season2',version:'1.0.0',predict:args=>legacySeason2({...args,history})}];
const snapshot=JSON.stringify({bank,history,payloads:Object.fromEntries(Object.entries(payloads).sort(([a],[b])=>a.localeCompare(b)))},null,2)+'\n';
const snapshotId=createHash('sha256').update(snapshot).digest('hex');
await mkdir(new URL('../data/forecast-snapshots/',import.meta.url),{recursive:true});
const snapshotPath=new URL(`../data/forecast-snapshots/${snapshotId}.json.gz`,import.meta.url);
const snapshotBytes=gzipSync(snapshot,{level:9});
const events=advanceJournal(journal.events,{bank,lenses,now,snapshot:`data/forecast-snapshots/${snapshotId}.json.gz`});
if(events.length!==journal.events.length) {
  try { await writeFile(snapshotPath,snapshotBytes,{flag:'wx'}); }
  catch(e) { if(e.code!=='EEXIST') throw e; if(!(await readFile(snapshotPath)).equals(snapshotBytes)) throw Error('Archived snapshot content mismatch'); }
}
const index=await writeJournalFile(journalPath,{schema:1,lastCheckedAt:now,sourceCollectedAt:bank.manifest.collected_at,events});
console.log(`${events.length-journal.events.length} appended events; ${events.length} total; checked ${now}`);
console.log(`Journal: ${index.chunks.length} verified gzip chunks, ${index.chunks.reduce((s,c)=>s+c.bytes,0)} stored bytes`);

// Optional market history is separate from analytical inputs and forecast source hashes.
// Preserve genuine quote timestamps; never synthesize observations during an outage.
const { loadMarket } = await import('../modules/market.js');
const marketPath = new URL('../data/market-reference.json', import.meta.url);
let marketArchive={schema_version:1,observations:[]};
try { marketArchive=JSON.parse(await readFile(marketPath,'utf8')); }
catch(e) { if(e.code!=='ENOENT') throw e; }
if(marketArchive.schema_version!==1 || !Array.isArray(marketArchive.observations)) throw Error('Invalid market archive; refusing overwrite');
const market=await loadMarket(2026,fetcher);
const quotes=new Map(marketArchive.observations.map(o=>[`${o.game_id}:${o.observed_at}`,o]));
for(const o of market.observations) if(!quotes.has(`${o.game_id}:${o.observed_at}`)) quotes.set(`${o.game_id}:${o.observed_at}`,o);
await writeFile(marketPath,JSON.stringify({schema_version:1,checkedAt:now,status:market.status,observations:[...quotes.values()]},null,2)+'\n');
