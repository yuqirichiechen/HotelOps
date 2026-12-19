// Sprint 29.5 — the one-time Excel → Log Book import: logic on a synthetic workbook, the real workbook (if present), and the database path on a throwaway Postgres.
//   node tests/shiftnotes-import.test.js "$PWD"
const ROOT = process.argv[2]; const assert = require('assert'); const { execSync } = require('child_process'); const fs = require('fs'); const os = require('os'); const path = require('path');
const XLSX = require(ROOT + '/node_modules/xlsx'); const pg = require(ROOT + '/server/node_modules/pg'); const lib = require(ROOT + '/server/scripts/shiftNotesImport');
let pass = 0; const t = async (n, f) => { try { await f(); pass++; console.log('  ok  ', n); } catch (e) { console.log('  FAIL', n, '\n      ', e.message.split('\n').slice(0, 4).join('\n       ')); process.exitCode = 1; } };
const PGBIN = '/opt/homebrew/opt/postgresql@14/bin', DIR = '/tmp/hopdb_shiftnotes', PORT = 5441; const sh = (c) => execSync(c, { stdio: 'pipe' }).toString();

// a tiny workbook with the real layout: only the sheets/cells that matter
const SHEET_NAMES = lib.SHEETS.map(s => s[0]);
function workbook(cells) {   // cells: { 'Jan 2026': { A8:'Thursday', B8:1, D10:'note', Q10:'Wylie', ... } }
  const wb = XLSX.utils.book_new();
  SHEET_NAMES.forEach((n) => { const ws = {}; let maxR = 20; Object.entries(cells[n] || {}).forEach(([a, v]) => { ws[a] = { t: typeof v === 'number' ? 'n' : 's', v }; maxR = Math.max(maxR, +a.replace(/\D/g, '')); }); ws['!ref'] = 'A1:AI' + (maxR + 2); XLSX.utils.book_append_sheet(wb, ws, n); });
  return wb;
}
const jan = { A8: 'Thursday', B8: 1, D9: 'Happy new year 2026', Q9: 'Wylie', R9: 'All', S10: 'Cleusia called out today', AF10: 'Wylie', AG10: 'FD',
  A20: 'Friday', B20: 2, D21: '  Room 312 TV was left on.\r\nGuest complained  ', Q21: 'Luke', R21: 'MGMT', D22: 'x', S22: 'Res: ABC123XYZ  Smith needs a manager', A32: 'Saturday', B32: 3 };

(async () => {
  await t('reads notes (D) and priority notes (S) with their from / to, ties them to the block date, cleans whitespace, skips 1-character junk', () => {
    const p = lib.parseWorkbook(XLSX, workbook({ 'Jan 2026': jan })); const by = Object.fromEntries(p.notes.map(n => [n.key, n]));
    assert.strictEqual(p.notes.length, 4); assert.strictEqual(p.stats.junkSkipped, 1);
    assert.deepStrictEqual([by['Jan 2026!R9:note'].date, by['Jan 2026!R9:note'].from, by['Jan 2026!R9:note'].to], ['2026-01-01', 'Wylie', 'All']);
    assert.strictEqual(by['Jan 2026!R10:priority'].kind, 'priority'); assert.strictEqual(by['Jan 2026!R10:priority'].date, '2026-01-01');
    assert.strictEqual(by['Jan 2026!R21:note'].text, 'Room 312 TV was left on.\nGuest complained'); assert.strictEqual(by['Jan 2026!R21:note'].date, '2026-01-02');
    assert.strictEqual(by['Jan 2026!R22:priority'].from, ''); assert(by['Jan 2026!R22:priority'].flags.includes('no author'));
  });
  await t('an undated block takes its place in the month; day 31 on a 30-day sheet lands on the last day with a note saying so', () => {
    const c = { A8: 'Sat', B8: 1, D9: 'first', Q9: 'A' }; let r = 20; for (let d = 2; d <= 30; d++, r += 2) c['A' + r] = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][(d - 1 + 6) % 7];   // days 2..30, no typed dates
    c['A' + r] = 'Tue'; c['D' + (r + 1)] = 'written under a 31st'; c['Q' + (r + 1)] = 'B';
    const p = lib.parseWorkbook(XLSX, workbook({ April: c })); const last = p.notes.find(n => n.text.startsWith('written'));
    assert.strictEqual(last.date, '2026-04-30'); assert.strictEqual(last.overflowDay, 31);
    const plan = lib.buildPlan(p).rows.find(x => x.title.startsWith('written')); assert(/day 31 of the April sheet/.test(plan.body), plan.body);
  });
  await t('maps to the Log Book: priority column → High, note column → General; one-line note is title only; "To" kept as a visible line; no author → "Unknown (Excel)"', () => {
    const { rows } = lib.buildPlan(lib.parseWorkbook(XLSX, workbook({ 'Jan 2026': jan })), { merge: false }); const by = Object.fromEntries(rows.map(r => [r.import_key, r]));
    const ny = by['Jan 2026!R9:note']; assert.deepStrictEqual([ny.priority, ny.title, ny.body, ny.author_label, ny.start_date, ny.end_date], ['general', 'Happy new year 2026', 'To: All', 'Wylie', '2026-01-01', '2026-01-01']);
    assert.strictEqual(by['Jan 2026!R10:priority'].priority, 'high'); assert.strictEqual(by['Jan 2026!R10:priority'].body, 'To: FD');
    const two = by['Jan 2026!R21:note']; assert.strictEqual(two.title, 'Room 312 TV was left on.'); assert.strictEqual(two.body, 'Room 312 TV was left on.\nGuest complained\n\nTo: MGMT');
    assert.strictEqual(by['Jan 2026!R22:priority'].author_label, lib.UNKNOWN_AUTHOR); assert.strictEqual(by['Jan 2026!R22:priority'].title, 'Res: ABC123XYZ Smith needs a manager'); assert.strictEqual(by['Jan 2026!R22:priority'].body, '', 'a one-line note with no "To" is title only');
  });
  await t('a long first line is cut at a word to fit the title column, and the FULL text is kept in the body', () => {
    const long = 'word '.repeat(60).trim(); const title = lib.makeTitle(long); assert(title.length <= lib.TITLE_MAX + 1 && title.endsWith('…')); assert(!/wor…$/.test(title), 'cut on a word boundary');
    const { rows } = lib.buildPlan(lib.parseWorkbook(XLSX, workbook({ 'Jan 2026': { A8: 'Thu', B8: 1, D9: long, Q9: 'Wylie' } }))); assert.strictEqual(rows[0].body, long);
  });
  await t('the same note written on consecutive days becomes ONE multi-day note (with a line saying so); a gap, another author or other text starts a new one; --no-merge keeps all', () => {
    const c = { A8: 'Thu', B8: 1, A20: 'Fri', B20: 2, A32: 'Sat', B32: 3, A44: 'Sun', B44: 4, A56: 'Mon', B56: 5 };
    [[9, 'same note', 'Wylie'], [21, 'same note', 'Wylie'], [33, 'same note', 'Wylie'], [57, 'same note', 'Wylie'], [45, 'same note', 'Luke']].forEach(([r, x, a]) => { c['S' + r] = x; c['AF' + r] = a; });
    const p = lib.parseWorkbook(XLSX, workbook({ 'Jan 2026': c })); const { rows, summary } = lib.buildPlan(p); const mine = rows.map(r => [r.start_date, r.end_date, r.author_label]).sort();
    assert.deepStrictEqual(mine, [['2026-01-01', '2026-01-03', 'Wylie'], ['2026-01-04', '2026-01-04', 'Luke'], ['2026-01-05', '2026-01-05', 'Wylie']]); assert.strictEqual(summary.folded, 2);
    assert(/Written again every day in the Excel sheet: Jan 1, 2026 – Jan 3, 2026/.test(rows.find(r => r.end_date === '2026-01-03').body));
    assert.strictEqual(lib.buildPlan(p, { merge: false }).rows.length, 5);
  });
  await t('--date-shift moves a whole sheet; the CSV review file quotes commas, quotes and line breaks', () => {
    const wb = workbook({ 'Jan 2026': { A8: 'Thu', B8: 1, D9: 'a, "b"\nc', Q9: 'W' } });
    assert.strictEqual(lib.buildPlan(lib.parseWorkbook(XLSX, wb, { dateShift: { 'Jan 2026': -1 } })).rows[0].start_date, '2025-12-31');
    const csv = lib.toCsv(lib.buildPlan(lib.parseWorkbook(XLSX, wb)).rows); assert(csv.includes('"a, ""b""\nc"'), csv);
  });

  // ---- Sprint 30.1: dates, years, --since, audit -------------------------------------------------------------------------------------------------------------------
  const WD = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']; const wdOf = (y, m, d) => WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  const days = (blocks, y, m) => lib.resolveBlockDates(blocks, y, m).map(x => x.day);
  await t('30.1 DATES: the typed day number wins when the sheet is consistent — even when its weekday names are copied from another year (May 2026: names are a day early, numbers run 1…31)', () => {
    const blocks = Array.from({ length: 31 }, (_, i) => ({ label: wdOf(2026, 5, i), typed: String(i + 1) }));   // the name of the PREVIOUS day: the 2025 template
    const r = lib.resolveBlockDates(blocks, 2026, 5); assert.deepStrictEqual(r.map(x => x.day), Array.from({ length: 31 }, (_, i) => i + 1)); assert(r.every(x => !x.moved));
  });
  await t('30.1 DATES: APRIL — the sheet starts on Tue 31 Mar but the first four blocks are typed 1–4 (then 4 again): the weekday names put them on Mar 31, Apr 1, 2, 3; the three untyped blocks at the end continue to Apr 28, 29, 30', () => {
    const typed = [1, 2, 3, 4, ...Array.from({ length: 24 }, (_, i) => i + 4), '', '', '']; const blocks = typed.map((t, i) => ({ label: wdOf(2026, 4, i), typed: String(t) }));   // block i is Apr (i) — i = 0 is 31 Mar
    const r = lib.resolveBlockDates(blocks, 2026, 4); assert.deepStrictEqual(r.map(x => x.day), Array.from({ length: 31 }, (_, i) => i), 'days 0 (= 31 Mar) … 30'); assert.deepStrictEqual(r.map(x => x.moved).slice(0, 5), [true, true, true, true, false]);
  });
  await t('30.1 DATES: AUGUST — a repeated number (… 15, 16, 16, 17 …) with 31 blocks for 31 days: the sequence is kept (each block one day later than the one before), nothing lands on the same day twice', () => {
    const typed = [...Array.from({ length: 16 }, (_, i) => i + 1), 16, 17, 18, 19, 20, ...Array.from({ length: 10 }, (_, i) => i + 22)]; assert.strictEqual(typed.length, 31);
    const d = days(typed.map((t, i) => ({ label: wdOf(2026, 8, i + 1), typed: String(t) })), 2026, 8); assert.deepStrictEqual(d, Array.from({ length: 31 }, (_, i) => i + 1)); assert.strictEqual(new Set(d).size, 31);
  });
  await t('30.1 DATES: DECEMBER — a day with no block at all (the 22nd) stays missing: the typed 23… keep their dates; the untyped blocks after the last typed one continue from it (29, 30, 31, then the spill-over past the month)', () => {
    const typed = [...Array.from({ length: 21 }, (_, i) => i + 1), ...Array.from({ length: 6 }, (_, i) => i + 23), '', '', '', '', '']; const dates = typed.map((t, i) => (i < 21 ? i + 1 : i < 27 ? i + 2 : i + 2));
    const d = days(typed.map((t, i) => ({ label: wdOf(2026, 12, dates[i]), typed: String(t) })), 2026, 12); assert.deepStrictEqual(d, [...Array.from({ length: 21 }, (_, i) => i + 1), 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33], d.join(','));
  });
  await t('30.1 DATES: no typed number anywhere = the block\'s place in the month; dates always strictly increase (200 random damaged sheets)', () => {
    assert.deepStrictEqual(days([{ label: 'wed' }, { label: 'thu' }, { label: 'fri' }], 2026, 4), [1, 2, 3]);
    let seed = 7; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    for (let k = 0; k < 200; k += 1) { const len = 28 + Math.floor(rnd() * 12); const blocks = Array.from({ length: len }, (_, i) => ({ label: rnd() < 0.3 ? WD[Math.floor(rnd() * 7)] : wdOf(2026, 9, i + 1), typed: rnd() < 0.15 ? '' : String(Math.max(1, i + 1 + Math.floor(rnd() * 3) - 1)) }));
      const d = days(blocks, 2026, 9); assert.strictEqual(d.length, len); for (let i = 1; i < d.length; i += 1) assert(d[i] > d[i - 1], 'strictly increasing: ' + d.join(',')); }
  });
  await t('30.1 PARSER: a re-dated block is flagged on its notes (typed "1" but dated 2026-03-31), the sheet gets one notice, and the note really lands on that date; stale weekday names are one notice per sheet, not a flag on every note', () => {
    const c = { A8: 'Tue', B8: 1, D9: 'first block', Q9: 'A', A20: 'Wed', B20: 2, D21: 'second', Q21: 'A', A32: 'Thu', B32: 3, D33: 'third', Q33: 'A', A44: 'Fri', B44: 4, D45: 'fourth', Q45: 'A', A56: 'Sat', B56: 4, D57: 'fifth', Q57: 'A', A68: 'Sun', B68: 5, D69: 'sixth', Q69: 'A' };
    const p = lib.parseWorkbook(XLSX, workbook({ April: c })); const by = Object.fromEntries(p.notes.map(n => [n.text, n])); assert.deepStrictEqual([by['first block'].date, by['fourth'].date, by['fifth'].date, by['sixth'].date], ['2026-03-31', '2026-04-03', '2026-04-04', '2026-04-05']);
    assert(by['first block'].flags.some(f => /typed "1" but dated 2026-03-31/.test(f))); assert(!by['fifth'].flags.some(f => /typed/.test(f))); assert(p.notices.some(x => /April: 4 day-block/.test(x)));
    const may = {}; for (let i = 0; i < 31; i += 1) { may['A' + (8 + i * 12)] = WD[(new Date(Date.UTC(2026, 4, i)).getUTCDay())]; may['B' + (8 + i * 12)] = i + 1; if (i < 3) { may['D' + (9 + i * 12)] = 'n' + i; may['Q' + (9 + i * 12)] = 'A'; } }
    const q = lib.parseWorkbook(XLSX, workbook({ May: may })); assert(q.notices.some(x => /May: .*copied template text/.test(x)), q.notices.join('|')); assert(q.notes.every(n => !n.flags.some(f => /weekday name/.test(f))), 'no per-note weekday flags on a stale sheet');
  });
  await t('30.1 --since: only the days from that date on (a top-up run after the first import); a bad date is refused; the summary says how many were left out', () => {
    const p = lib.parseWorkbook(XLSX, workbook({ 'Jan 2026': jan })); const all = lib.buildPlan(p, { merge: false });
    const part = lib.buildPlan(p, { merge: false, since: '2026-01-02' }); assert.strictEqual(part.rows.length, all.rows.filter(r => r.start_date >= '2026-01-02').length); assert(part.rows.every(r => r.start_date >= '2026-01-02')); assert.strictEqual(part.summary.skippedBefore, all.rows.length - part.rows.length); assert.strictEqual(part.summary.since, '2026-01-02');
    assert.throws(() => lib.buildPlan(p, { since: 'yesterday' }), /YYYY-MM-DD/);
  });
  const REAL = ROOT + '/database/shiftnotes/Shift notes for 2026.xlsx';
  if (fs.existsSync(REAL)) await t('the REAL workbook (still being written, so no exact counts): every month sheet is read, all of it is calendar 2026, nothing breaks the Log Book rules (title ≤ 120, dates ordered, unique keys)', () => {
    const p = lib.parseWorkbook(XLSX, XLSX.readFile(REAL)); const { rows, summary } = lib.buildPlan(p);
    assert.strictEqual(p.stats.sheets, 12); assert.deepStrictEqual(p.warnings, []); assert(p.notes.length >= 2100, 'every non-empty note + priority cell: ' + p.notes.length);
    assert(rows.every(r => r.title && r.title.length <= 120 && r.end_date >= r.start_date && ['high', 'general'].includes(r.priority) && r.author_label)); assert.strictEqual(new Set(rows.map(r => r.import_key)).size, rows.length);
    assert.strictEqual(summary.read - summary.folded, summary.notes); assert(summary.folded > 200 && summary.folded < 500, 'daily repeats folded: ' + summary.folded);
    assert(rows.every(r => r.start_date >= '2026-01-01' && r.end_date <= '2026-12-31'), 'every date is in 2026'); assert(rows.some(r => r.start_date === '2026-03-31'), 'April\'s first block (typed 1) is 31 March'); assert(rows.some(r => r.start_date >= '2026-11-01') && rows.some(r => r.start_date >= '2026-12-01'), 'November and December are 2026 too'); assert(!rows.some(r => r.start_date.startsWith('2025')), 'nothing is dated 2025 any more');
    assert.strictEqual(lib.buildPlan(p, { merge: false }).rows.length, p.notes.length); assert.deepStrictEqual(lib.SHEETS.map(x => x[1]), Array(12).fill(2026), 'the year of every sheet');
    assert(p.notices.every(x => typeof x === 'string'));
  });

  // ---- the database path -------------------------------------------------------------------------------------------------------------------------------------------
  try { sh(`${PGBIN}/pg_ctl -D ${DIR} stop -m fast`); } catch { /* not running */ } sh(`rm -rf ${DIR}`); sh(`${PGBIN}/initdb -D ${DIR} -A trust -U postgres`);
  sh(`${PGBIN}/pg_ctl -D ${DIR} -o "-p ${PORT} -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" -l /tmp/hopdb_shiftnotes.log -w start`);
  try {
    const psql = (db, a) => sh(`${PGBIN}/psql -h 127.0.0.1 -p ${PORT} -U postgres -d ${db} ${a} 2>&1`); const file = (db, f) => psql(db, `-v ON_ERROR_STOP=1 -q -f "${f}"`);
    psql('postgres', '-c "CREATE DATABASE sn"'); file('sn', ROOT + '/database/migrations/032_sprint26_logbook.sql'); file('sn', ROOT + '/database/migrations/033_sprint26_1_logbook_rich_notify.sql');
    const c = new pg.Client({ host: '127.0.0.1', port: PORT, user: 'postgres', database: 'sn' }); await c.connect();
    const MIG = ROOT + '/database/migrations/037_sprint29_5_logbook_import.sql';
    await c.query("INSERT INTO logbook_notes (property_id, title, start_date, end_date, author_label) VALUES ('default', 'Written in the app', '2026-01-01', '2026-01-01', 'Richie')");
    await c.query("INSERT INTO logbook_notes (property_id, title, start_date, end_date, author_label) VALUES ('other-hotel', 'Other hotel', '2026-01-01', '2026-01-01', 'X')");
    const plan = lib.buildPlan(lib.parseWorkbook(XLSX, workbook({ 'Jan 2026': jan }))).rows;

    await t('MIGRATION 037 adds the two columns + the unique index, runs twice without error, and leaves existing notes alone', async () => {
      const before = (await c.query('SELECT to_jsonb(n) AS j FROM logbook_notes n ORDER BY title')).rows.map(r => r.j); file('sn', MIG); file('sn', MIG);
      const after = (await c.query('SELECT to_jsonb(n) AS j FROM logbook_notes n ORDER BY title')).rows.map(r => r.j);
      assert.deepStrictEqual(after.map(j => ({ ...j, import_key: undefined, import_batch: undefined })), before.map(j => ({ ...j, import_key: undefined, import_batch: undefined })), 'existing rows unchanged');
      assert(after.every(j => j.import_key === null && j.import_batch === null));
      await c.query("INSERT INTO logbook_notes (title, start_date, end_date, import_key) VALUES ('k1','2026-01-01','2026-01-01','dup')");
      await assert.rejects(c.query("INSERT INTO logbook_notes (title, start_date, end_date, import_key) VALUES ('k2','2026-01-01','2026-01-01','dup')"), /uq_logbook_import_key/);
      await c.query("INSERT INTO logbook_notes (property_id, title, start_date, end_date, import_key) VALUES ('other-hotel','k3','2026-01-01','2026-01-01','dup')");   // another property may reuse a key
      await c.query("DELETE FROM logbook_notes WHERE import_key = 'dup'");
    });
    await t('COMMIT imports the plan: published, everyone, all day, NOT needs-resolve, not pinned, no recipients / reads (nobody is notified), author as a plain name, batch + key recorded', async () => {
      const r = await lib.commitPlan(c, plan); assert.deepStrictEqual(r, { inserted: plan.length, skipped: 0 });
      const rows = (await c.query("SELECT * FROM logbook_notes WHERE import_batch = $1 ORDER BY start_date, title", [lib.DEFAULT_BATCH])).rows; assert.strictEqual(rows.length, plan.length);
      assert(rows.every(n => n.status === 'published' && n.audience_all === true && n.audience_departments.length === 0 && n.audience_staff.length === 0 && n.require_ack === false && n.pinned === false && n.show_on_calendar === true));
      assert(rows.every(n => n.start_time === null && n.end_time === null && n.author_user_id === null && n.recipients.length === 0 && n.published_at && n.property_id === 'default'));
      assert.strictEqual((await c.query('SELECT count(*)::int n FROM logbook_reads')).rows[0].n, 0);
      const ny = rows.find(n => n.title === 'Happy new year 2026'); assert.deepStrictEqual([ny.priority, ny.author_label, ny.body, String(ny.start_date.toISOString ? ny.start_date.toISOString().slice(0, 10) : ny.start_date)].slice(0, 3), ['general', 'Wylie', 'To: All']);
      assert.strictEqual(rows.find(n => n.title.startsWith('Cleusia')).priority, 'high');
    });
    await t('the imported note appears under its own day: created / published at noon Pacific on that date, so it sorts with the day it belongs to', async () => {
      const r = (await c.query("SELECT to_char(created_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD HH24:MI') AS ts, to_char(start_date, 'YYYY-MM-DD') AS d FROM logbook_notes WHERE title = 'Happy new year 2026'")).rows[0];
      assert.deepStrictEqual([r.d, r.ts], ['2026-01-01', '2026-01-01 12:00']);
    });
    await t('RUNNING IT AGAIN adds nothing (same keys are skipped) and changes nothing', async () => {
      const before = (await c.query('SELECT count(*)::int n FROM logbook_notes')).rows[0].n; const r = await lib.commitPlan(c, plan); assert.deepStrictEqual(r, { inserted: 0, skipped: plan.length });
      assert.strictEqual((await c.query('SELECT count(*)::int n FROM logbook_notes')).rows[0].n, before);
    });
    await t('a failure half-way rolls the WHOLE import back (all or nothing)', async () => {
      const before = (await c.query('SELECT count(*)::int n FROM logbook_notes')).rows[0].n;
      const bad = [{ ...plan[0], import_key: 'new-1' }, { ...plan[1], import_key: 'new-2', title: 'x'.repeat(200) }];
      await assert.rejects(lib.commitPlan(c, bad)); assert.strictEqual((await c.query('SELECT count(*)::int n FROM logbook_notes')).rows[0].n, before); assert.strictEqual((await c.query("SELECT count(*)::int n FROM logbook_notes WHERE import_key = 'new-1'")).rows[0].n, 0);
    });
    await t('UNDO removes exactly the imported batch — notes written in the app and other hotels\' notes stay', async () => {
      const r = await lib.undoBatch(c, { batch: lib.DEFAULT_BATCH }); assert.strictEqual(r.removed, plan.length);
      assert.deepStrictEqual((await c.query('SELECT title FROM logbook_notes ORDER BY title')).rows.map(x => x.title), ['Other hotel', 'Written in the app']);
      const again = await lib.commitPlan(c, plan); assert.strictEqual(again.inserted, plan.length, 'after an undo the import can be run again');
    });
    await t('30.1 AUDIT LOG: every commit and every undo writes ONE audit_logs row (batch, counts, source) in the same transaction; none when the table does not exist (the earlier tests ran without it); a failed commit leaves no row', async () => {
      await lib.undoBatch(c, { batch: lib.DEFAULT_BATCH });   // start from an empty batch (no audit table yet, so this undo logs nothing)
      await c.query('CREATE TABLE audit_logs (log_id UUID PRIMARY KEY DEFAULT gen_random_uuid(), actor_id UUID, action VARCHAR(100) NOT NULL, table_name VARCHAR(100), record_id UUID, old_data JSONB, new_data JSONB, ip_address INET, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
      const log = async () => (await c.query('SELECT action, table_name, new_data FROM audit_logs ORDER BY created_at, log_id')).rows;
      const r1 = await lib.commitPlan(c, plan, { meta: { source: 'x.xlsx' } }); let rows = await log(); assert.strictEqual(rows.length, 1); assert.strictEqual(rows[0].action, 'logbook_import'); assert.strictEqual(rows[0].table_name, 'logbook_notes'); assert.deepStrictEqual([rows[0].new_data.inserted, rows[0].new_data.skipped, rows[0].new_data.batch, rows[0].new_data.source], [r1.inserted, 0, lib.DEFAULT_BATCH, 'x.xlsx']);
      await lib.commitPlan(c, plan); rows = await log(); assert.strictEqual(rows.length, 2); assert.deepStrictEqual([rows[1].new_data.inserted, rows[1].new_data.skipped], [0, plan.length], 'a repeat run is logged too, with 0 inserted');
      await assert.rejects(lib.commitPlan(c, [{ ...plan[0], import_key: 'bad-1', title: 'x'.repeat(200) }])); assert.strictEqual((await log()).length, 2, 'a failed import writes no audit row');
      const u = await lib.undoBatch(c, { batch: lib.DEFAULT_BATCH }); rows = await log(); assert.strictEqual(rows.length, 3); assert.deepStrictEqual([rows[2].action, rows[2].new_data.removed, rows[2].new_data.batch], ['logbook_import_undo', u.removed, lib.DEFAULT_BATCH]);
      await lib.commitPlan(c, plan); await c.query('DROP TABLE audit_logs');   // leave the database as the next test expects it (batch present, no audit table)
    });
    await t('a second property (multi-tenant) gets its own copy without clashing', async () => {
      const r = await lib.commitPlan(c, plan, { property: 'other-hotel' }); assert.strictEqual(r.inserted, plan.length); assert.strictEqual((await lib.undoBatch(c, { property: 'other-hotel' })).removed, plan.length);
      assert.strictEqual((await c.query("SELECT count(*)::int n FROM logbook_notes WHERE property_id = 'default' AND import_batch IS NOT NULL")).rows[0].n, plan.length);
    });
    await c.end();
  } finally { try { sh(`${PGBIN}/pg_ctl -D ${DIR} stop -m fast`); } catch { /* ignore */ } }
  console.log(`\n${pass} tests ran${process.exitCode ? ' — SOME FAILED' : ' — all passed'}`);
})();
