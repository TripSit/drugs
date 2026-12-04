/*
Adds Wayback Machine copies to the sources in combos.json.

A source can carry "archived": a copy of the page it cites on the Internet Archive's Wayback
Machine (https://web.archive.org/web/<timestamp>/<url>), so the citation still works if the page
moves or disappears. TripSit's website shows it as an "archived copy" link next to the source.

  npm run archive               Find the newest copy of each cited page and record it. Copies that
                                are an error or "checking your browser" page are skipped.
  npm run archive -- --save     Also ask the Wayback Machine to save pages it has no copy of.
                                Needs ARCHIVE_ORG_ACCESS_KEY and ARCHIVE_ORG_SECRET_KEY, from
                                https://archive.org/account/s3.php (log in first).
  npm run archive -- --check    Only list the pages with no archived copy; change nothing.

DOI links are left out (a DOI already is a permanent address), as are sources that already have
"archived". Afterwards, run `npm run compare` to copy the new copies into drugs.json.
*/

import fs from 'fs/promises';
import path from 'path';
import { ComboData } from '../types/tripsit';

type Source = NonNullable<ComboData['sources']>[number];
type Combos = Record<string, Record<string, ComboData>>;

const COMBOS_PATH = path.resolve(__dirname, '../combos.json');
const USER_AGENT = 'TripSit-drugs-archiver (+https://github.com/TripSit/drugs)';
// The Wayback Machine limits how fast one address can ask; this stays well under it.
const PAUSE_MS = 2000;
const SAVE_POLL_MS = 5000;
const SAVE_POLLS = 60;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Web pages that could disappear: not DOIs, and not pages that already are archived copies.
export function needsCopy(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return !['doi.org', 'dx.doi.org', 'web.archive.org'].includes(parsed.hostname);
}

export function copyUrl(timestamp: string, original: string): string {
  return `https://web.archive.org/web/${timestamp}/${original}`;
}

async function getJson(url: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(url, {
    ...init,
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, ...init.headers },
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`${new URL(url).pathname} answered ${response.status}`);
  return response.json();
}

// Pages some sites serve to the Wayback Machine's crawler instead of the real page.
const BOT_CHECK = /captcha|checking your browser|just a moment|access denied|attention required|are you a robot/i;
// How many of the newest captures to choose from, and how many of them to try.
const CAPTURES = 50;
const TRIES = 3;

type Capture = { timestamp: string; original: string; length: number };

// The page's captures that loaded (HTTP 200), newest first. Captures much smaller than the
// largest are left out: they're usually an error or "checking your browser" page.
async function captures(url: string): Promise<Capture[]> {
  const query = new URLSearchParams({
    url,
    output: 'json',
    limit: `-${CAPTURES}`,
    filter: 'statuscode:200',
    fl: 'timestamp,original,length',
  });
  const rows = (await getJson(`https://web.archive.org/cdx/search/cdx?${query}`)) as string[][];
  const found = rows.slice(1).map(([timestamp, original, length]) => ({
    timestamp,
    original,
    length: Number(length) || 0,
  }));
  const largest = Math.max(0, ...found.map((capture) => capture.length));
  return found.filter((capture) => capture.length >= largest / 2).reverse();
}

// Whether the copy opens as itself (not a redirect to another capture) and isn't a bot check.
async function opens({ timestamp, original }: Capture): Promise<boolean> {
  const response = await fetch(`https://web.archive.org/web/${timestamp}id_/${original}`, {
    headers: { 'User-Agent': USER_AGENT },
    redirect: 'manual',
    signal: AbortSignal.timeout(60_000),
  });
  if (response.status !== 200) return false;
  const start = (await response.text()).slice(0, 20_000);
  const title = /<title[^>]*>([^<]*)/i.exec(start)?.[1] ?? '';
  return !BOT_CHECK.test(title);
}

// The newest copy of the page that opens properly, if the Wayback Machine has one.
async function newestCopy(url: string): Promise<string | null> {
  for (const capture of (await captures(url)).slice(0, TRIES)) {
    await sleep(PAUSE_MS);
    if (await opens(capture)) return copyUrl(capture.timestamp, capture.original);
  }
  return null;
}

// Asks the Wayback Machine to save the page now (its "Save Page Now" API) and waits for it.
async function saveCopy(url: string, keys: string): Promise<string> {
  const authorization = { Authorization: `LOW ${keys}` };
  const job = (await getJson('https://web.archive.org/save', {
    method: 'POST',
    headers: { ...authorization, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ url }),
  })) as { job_id?: string; message?: string };
  if (!job.job_id) throw new Error(job.message ?? 'the save was refused');
  for (let poll = 0; poll < SAVE_POLLS; poll++) {
    await sleep(SAVE_POLL_MS);
    const status = (await getJson(`https://web.archive.org/save/status/${job.job_id}`, {
      headers: authorization,
    })) as { status?: string; timestamp?: string; original_url?: string; message?: string };
    if (status.status === 'success' && status.timestamp) {
      return copyUrl(status.timestamp, status.original_url ?? url);
    }
    if (status.status === 'error') throw new Error(status.message ?? 'the save failed');
  }
  throw new Error('the save took too long');
}

// Every page cited without an archived copy, once each (each pair is in combos.json twice).
export function pagesToArchive(combos: Combos): string[] {
  const pages = new Set<string>();
  for (const interactions of Object.values(combos)) {
    for (const combo of Object.values(interactions)) {
      for (const source of combo.sources ?? []) {
        const url = source.url?.trim();
        if (url && !source.archived && needsCopy(url)) pages.add(url);
      }
    }
  }
  return [...pages];
}

// Records the copies. "archived" goes first, keeping each source's keys in alphabetical order.
export function addCopies(combos: Combos, copies: ReadonlyMap<string, string>): number {
  let added = 0;
  for (const interactions of Object.values(combos)) {
    for (const combo of Object.values(interactions)) {
      if (!combo.sources) continue;
      combo.sources = combo.sources.map((source): Source => {
        const archived = source.url ? copies.get(source.url.trim()) : undefined;
        if (!archived || source.archived) return source;
        added++;
        return { archived, ...source };
      });
    }
  }
  return added;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const save = args.includes('--save');
  const { ARCHIVE_ORG_ACCESS_KEY: access, ARCHIVE_ORG_SECRET_KEY: secret } = process.env;
  const keys = access && secret ? `${access}:${secret}` : null;
  if (save && !keys) {
    console.error('--save needs ARCHIVE_ORG_ACCESS_KEY and ARCHIVE_ORG_SECRET_KEY: see https://archive.org/account/s3.php');
    process.exit(1);
  }

  const combos = JSON.parse(await fs.readFile(COMBOS_PATH, 'utf8')) as Combos;
  const pages = pagesToArchive(combos);
  console.log(`${pages.length} cited pages have no archived copy.`);
  if (args.includes('--check')) {
    for (const page of pages) console.log(`  ${page}`);
    return;
  }

  const copies = new Map<string, string>();
  const missing: string[] = [];
  for (const page of pages) {
    try {
      const copy = (await newestCopy(page)) ?? (save && keys ? await saveCopy(page, keys) : null);
      if (copy) {
        copies.set(page, copy);
        console.log(`+ ${page}\n    ${copy}`);
      } else {
        missing.push(page);
        console.log(`- ${page}: no copy yet`);
      }
    } catch (error) {
      missing.push(page);
      console.error(`! ${page}: ${error instanceof Error ? error.message : error}`);
    }
    await sleep(PAUSE_MS);
  }

  if (copies.size > 0) {
    const added = addCopies(combos, copies);
    await fs.writeFile(COMBOS_PATH, JSON.stringify(combos, null, 2));
    console.log(`\nAdded ${copies.size} archived copies to ${added} sources in combos.json.`);
    console.log('Check a few of them, then run `npm run compare` to update drugs.json.');
  }
  if (missing.length > 0) {
    console.log(`\n${missing.length} pages still have no archived copy.`);
    if (!save) console.log('Run with --save to ask the Wayback Machine to save them.');
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
