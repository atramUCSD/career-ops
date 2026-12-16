import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitHistory, splitPipeline } from '../compact-data.mjs';

test('splitHistory archives only old observational rows', () => {
  const tsv = [
    'url\tfirst_seen\tportal\ttitle\tcompany\tstatus',
    'https://a\t2026-09-01\tx\tt\tc\tadded',
    'https://a\t2026-10-01\tx\tt\tc\tskipped_title',
    'https://b\t2026-10-01\tx\tt\tc\tadded',
    'https://c\t2026-12-10\tx\tt\tc\tskipped_title',
    'https://d\t2026-10-01\tx\tt\tc\tskipped_invalid_url',
  ].join('\n');
  const { keep, archive } = splitHistory(tsv, { days: 30, today: '2026-12-13' });
  assert.deepEqual(archive.map((l) => l.split('\t')[0]), ['https://a']);
  assert.deepEqual(keep.map((l) => l.split('\t')[0]), ['https://a', 'https://b', 'https://c', 'https://d']);
});

test('splitHistory never moves a posting\'s earliest date later', () => {
  const tsv = [
    'url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation\tfingerprint\tposted_at',
    // e: only old observational rows; the earliest one must stay.
    'https://e\t2026-09-01\tx\tt\tc\tskipped_location\t\t\t2026-08-20',
    'https://e\t2026-10-01\tx\tt\tc\tskipped_location\t\t\t',
    // f: a newer added row exists, but the old observational row holds the earlier date.
    'https://f\t2026-09-01\tx\tt\tc\tskipped_title',
    'https://f\t2026-12-12\tx\tt\tc\tadded',
    // g: an added row already holds the earliest date, so the later observational row goes.
    'https://g\t2026-08-01\tx\tt\tc\tadded',
    'https://g\t2026-09-01\tx\tt\tc\tskipped_title',
    // h: carries a requisition id (column 13), so it stays.
    'https://h\t2026-08-01\tx\tt\tc\tadded',
    'https://h\t2026-09-01\tx\tt\tc\tskipped_title\t\t\t\t\t\t\tR-1',
  ].join('\n');
  const { keep, archive } = splitHistory(tsv, { days: 30, today: '2026-12-13' });
  const key = (l) => l.split('\t').slice(0, 2).join(' ');
  assert.deepEqual(archive.map(key), ['https://e 2026-10-01', 'https://g 2026-09-01']);
  assert.deepEqual(keep.map(key), [
    'https://e 2026-09-01', 'https://f 2026-09-01', 'https://f 2026-12-12',
    'https://g 2026-08-01', 'https://h 2026-08-01', 'https://h 2026-09-01',
  ]);
});

test('splitPipeline keeps Pending, the newest processed entries, and entries only the pipeline pins', () => {
  const md = [
    '# Pipeline', '', '## Pending', '- [ ] https://p | Co | Role', '',
    '## Processed', '- [x] https://new | Co | Role', '- [x] https://old | Co | Role', '- [x] https://orphan | Co | Role', '',
  ].join('\n');
  const { doc, archive } = splitPipeline(md, { keepProcessed: 1, historyUrls: new Set(['https://new', 'https://old']) });
  assert.deepEqual(archive, ['- [x] https://old | Co | Role']);
  assert.ok(doc.includes('https://p') && doc.includes('https://new') && doc.includes('https://orphan'));
  assert.ok(!doc.includes('https://old'));
});

test('main replaces the history file and archives only the redundant rows', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { main } = await import('../compact-data.mjs');
  const root = mkdtempSync(join(tmpdir(), 'compact-'));
  try {
    mkdirSync(join(root, 'data'));
    const header = 'url\tfirst_seen\tportal\ttitle\tcompany\tstatus';
    writeFileSync(join(root, 'data', 'scan-history.tsv'), [header,
      'https://g\t2020-08-01\tx\tt\tc\tadded',
      'https://g\t2020-09-01\tx\tt\tc\tskipped_title',
    ].join('\n') + '\n');
    const log = console.log; console.log = () => {};
    try { assert.equal(await main([], root), 0); } finally { console.log = log; }
    assert.equal(readFileSync(join(root, 'data', 'scan-history.tsv'), 'utf8'), `${header}\nhttps://g\t2020-08-01\tx\tt\tc\tadded\n`);
    assert.match(readFileSync(join(root, 'data', 'scan-history-archive.tsv'), 'utf8'), /https:\/\/g\t2020-09-01/);
    assert.deepEqual(readdirSync(join(root, 'data')).filter((n) => n.endsWith('.tmp')), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('main leaves the history whole when the archive cannot be written', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { main } = await import('../compact-data.mjs');
  const root = mkdtempSync(join(tmpdir(), 'compact-'));
  try {
    mkdirSync(join(root, 'data'));
    const header = 'url\tfirst_seen\tportal\ttitle\tcompany\tstatus';
    const text = [header, 'https://g\t2020-08-01\tx\tt\tc\tadded', 'https://g\t2020-09-01\tx\tt\tc\tskipped_title'].join('\n') + '\n';
    writeFileSync(join(root, 'data', 'scan-history.tsv'), text);
    // A directory where the archive should be: every append to it fails.
    mkdirSync(join(root, 'data', 'scan-history-archive.tsv'));
    const log = console.log; console.log = () => {};
    try { await assert.rejects(main([], root)); } finally { console.log = log; }
    assert.equal(readFileSync(join(root, 'data', 'scan-history.tsv'), 'utf8'), text, 'no row is lost when the archive append fails');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
