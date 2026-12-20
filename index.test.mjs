import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, cpSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const checkpoint = '2026-12-18T00%3A00%3A00_000Z';
const tweet = { id: '101', text: 'sample', createdAt: '2026-12-19T00:00:00Z' };
const page = (tweets, next_cursor = '') => ({
  status: 'success', tweets, has_next_page: !!next_cursor, next_cursor
});

// Run the actual CLI and all its file writes in a throwaway directory.
function run(t, pages, { enabled = true, key = 'new', maxPages = 3, since = checkpoint } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'scraper-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  cpSync(new URL('./index.js', import.meta.url), join(cwd, 'index.js'));
  writeFileSync(join(cwd, 'local.json'), JSON.stringify({
    apiKey: 'old', maxPages, users: [{ username: 'sample', lastTimestampScrape: since }],
    storageFolder: { json: 'out', csv: 'out' }
  }));
  writeFileSync(join(cwd, 'mock.cjs'), `
    const pages = ${JSON.stringify(pages)};
    global.fetch = async (url, options) => {
      require('node:fs').appendFileSync('calls', JSON.stringify({url, ...options}) + '\\n');
      const result = pages.shift();
      if (!result) throw new Error('Unexpected request');
      return Response.json(result, { status: result.code || 200 });
    };
  `);
  const args = ['--require', './mock.cjs', 'index.js', 'local.json'];
  if (enabled) args.push('--blipbird');
  const result = spawnSync(process.execPath, args, {
    cwd, encoding: 'utf8', env: { BLIPBIRD_API_KEY: key }, timeout: 10000
  });
  assert.ifError(result.error);
  const read = name => existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), 'utf8') : '';
  const calls = read('calls').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { ...result, calls, config: JSON.parse(read('local.json')), output: read('out/sample.json'), csv: read('out/sample.csv') };
}

test('410 fails the job even with another key in the environment', t => {
  const r = run(t, [{ code: 410 }], { enabled: false });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /410/);
  assert.doesNotMatch(r.stdout, /Scraping complete/);
  assert.equal(r.calls.length, 1);
  assert.equal(new URL(r.calls[0].url).host, 'api.twitterapi.io');
  assert.equal(r.calls[0].headers['X-API-Key'], 'old');
});

test('separate key, bounded search, duplicate ID and both checkpoint formats', t => {
  const r = run(t, [page([tweet], 'cursor/+'), page([tweet, { ...tweet, id: '102' }])],
    { since: '2026-12-18_00:00:00_UTC' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.calls.length, 2);
  for (const [i, call] of r.calls.entries()) {
    const url = new URL(call.url);
    assert.equal(url.origin + url.pathname, 'https://api.blipbird.com/twitter/tweet/advanced_search');
    assert.equal(call.headers['X-API-Key'], 'new');
    assert.equal(call.redirect, 'error');
    assert.equal(url.searchParams.get('query'), 'from:sample since_time:1797552000');
    assert.equal(url.searchParams.get('cursor'), i ? 'cursor/+' : null);
  }
  assert.deepEqual(JSON.parse(r.output).map(t => t.id), ['101', '102']);
  assert.equal(r.csv.trim().split('\n').length, 3);
  assert.equal(r.config.users[0].lastTimestampScrape, '2026-12-19T00%3A00%3A00_000Z');
  assert.equal(r.config.apiKey, 'old');
});

test('the saved boundary is excluded and the final page stops pagination', t => {
  const r = run(t, [page([{ ...tweet, createdAt: '2026-12-18T00:00:00Z' }])]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.calls.length, 1);
  assert.equal(r.output + r.csv, '');
  assert.equal(r.config.users[0].lastTimestampScrape, checkpoint);
});

for (const [name, pages, options, count] of [
  ['missing key', [], { key: ' ' }, 0],
  ['reused key', [], { key: 'old' }, 0],
  ['bad checkpoint', [], { since: 'invalid' }, 0],
  ['bad page cap', [], { maxPages: 0 }, 0],
  ['invalid date', [page([{ ...tweet, createdAt: 'invalid' }])], {}, 1],
  ['error envelope', [{ ...page([]), status: 'error' }], {}, 1],
  ['missing cursor', [{ ...page([tweet]), has_next_page: true }], {}, 1],
  ['cap reached', [page([tweet], 'next')], { maxPages: 1 }, 1],
  ['repeated cursor', [page([], 'next'), page([tweet], 'next')], {}, 2],
  ['failed second page', [page([tweet], 'next'), { code: 429 }], {}, 2]
]) {
  test(name + ' leaves no partial results or advanced checkpoint', t => {
    const r = run(t, pages, options);
    assert.equal(r.status, 1);
    assert.equal(r.calls.length, count);
    assert.equal(r.output + r.csv, '');
    assert.equal(r.config.users[0].lastTimestampScrape, options.since || checkpoint);
  });
}
