// Sprint 29.5 — the logic of the ONE-TIME import of the hotel's Excel "Shift notes for 2026" into the Log Book. Pure (no database, no files) except `commitPlan` / `undoBatch`,
// which take a pg client. The command-line tool is server/scripts/import-shift-notes.js.
//
// The workbook: one sheet per month of CALENDAR 2026 (Jan … Dec). (Sprint 29.5 wrongly dated "November" / "December" as 2025 — Sprint 30.1 corrected it: a note on the November sheet
// says "FedEx on Friday the 27th", and 27 Nov is a Friday in 2026, not 2025; the workbook is also still being written, up to today.) Each day is a block that starts with the day name in column A and the date number in B. Inside a block:
//   D = a note, Q = from, R = to          S = a PRIORITY note, AF = from, AG = to
// Four other sheets (a room-repair list, housekeeper tips, two empty templates) are not shift notes and are ignored.
//
// What an imported note looks like in the Log Book: published, visible to EVERYONE, a plain title + text, the author as a name (no staff account is linked), the date (all day),
// "needs resolving" OFF, nobody notified (no recipients), priority notes = High priority, normal notes = General.
const SHEETS = [
  ['Jan 2026', 2026, 1], ['Feburary', 2026, 2], ['March', 2026, 3], ['April', 2026, 4], ['May', 2026, 5], ['Jun', 2026, 6],
  ['July', 2026, 7], ['August', 2026, 8], ['September', 2026, 9], ['October', 2026, 10], ['November', 2026, 11], ['December', 2026, 12],
];
const DAY_RE = /^(mon|tue|wed|thu|fri|sat|sun)/i;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DEFAULT_BATCH = 'shiftnotes-2026-xlsx';
const UNKNOWN_AUTHOR = 'Unknown (Excel)';
const TITLE_MAX = 110;   // the Log Book title column holds 120

/** tidy a cell: Windows line breaks → \n, runs of spaces → one, trim */
const clean = (s) => String(s === undefined || s === null ? '' : s).replace(/\r\n?/g, '\n').replace(/[ \t ]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
/** for comparing two notes: one line, lower case */
const norm = (s) => clean(s).replace(/\s+/g, ' ').toLowerCase();
const pad = (n) => String(n).padStart(2, '0');
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const utc = (y, m, d) => Date.UTC(y, m - 1, d);
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pretty = (isoDate) => `${MONTH_NAMES[+isoDate.slice(5, 7) - 1]} ${+isoDate.slice(8, 10)}, ${isoDate.slice(0, 4)}`;

/** the first line, cut at a word boundary to fit the title column */
const makeTitle = (text) => {
  const first = clean(text).split('\n')[0].trim();
  if (first.length <= TITLE_MAX) return first;
  const cut = first.slice(0, TITLE_MAX); const sp = cut.lastIndexOf(' ');
  return (sp > 60 ? cut.slice(0, sp) : cut).trimEnd() + '…';
};

/** @param {object} note  {text, to, overflowDay, sheet, repeat:{first,last,days}|null} */
const makeBody = (note, title) => {
  const parts = [];
  const text = clean(note.text);
  if (text !== title) parts.push(text);   // a one-line note is just its title
  if (note.overflowDay) parts.push(`[Excel: this was written under day ${note.overflowDay} of the ${note.sheet} sheet, which has fewer days — placed on the last day of the month]`);
  if (note.repeat) parts.push(`(Written again every day in the Excel sheet: ${pretty(note.repeat.first)} – ${pretty(note.repeat.last)})`);
  const to = clean(note.to); if (to) parts.push(`To: ${to}`);
  return parts.join('\n\n');
};

// Scores for resolveBlockDates (lower total = more believable): a weekday name that is not that date's weekday, a typed number that is not that date, a skipped day, and a first block far from the 1st.
const W_LABEL = 2, W_TYPED = 2.5, W_GAP = 1.5, W_START = 0.4;
/**
 * Which calendar day each day-block of a month sheet is. The blocks run in order, one per day, so the dates must strictly increase; among the ways to do that, take the cheapest by how well
 * each block's typed number and weekday name agree with its date (a skipped day is allowed, at a cost — December has no block for the 22nd). Blocks after the last typed number simply
 * continue from the previous date. A day outside 1…monthLen is allowed ("Tue 31 Mar" for April's first block; 32+ for the template's spill-over blocks).
 * @param {{label?: string, typed?: string|number}[]} blocks  label = first three letters of the day name, lower case
 * @returns {{day: number, moved: boolean}[]}  day = day of month (may be ≤ 0 or > the month length); moved = it differs from a valid typed number
 */
function resolveBlockDates(blocks, year, month) {
  const monthLen = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const typedOf = (b) => { const t = parseInt(b.typed, 10); return Number.isInteger(t) && t >= 1 && t <= 31 ? t : null; };
  let last = -1; blocks.forEach((b, i) => { if (typedOf(b) !== null) last = i; });
  const n = last + 1; const days = new Array(blocks.length).fill(null);
  if (n > 0) {
    const cand = []; for (let d = -2; d <= Math.max(monthLen + 3, n + 3); d += 1) cand.push(d);
    const wd = (d) => WEEKDAYS[new Date(utc(year, month, d)).getUTCDay()];
    const node = (i, d) => { const b = blocks[i], t = typedOf(b); return (b.label && wd(d) !== b.label ? W_LABEL : 0) + (t !== null && t !== d ? W_TYPED : 0) + (i === 0 ? W_START * Math.abs(d - 1) : 0); };
    const INF = 1e9, cost = Array.from({ length: n }, () => new Array(cand.length).fill(INF)), from = Array.from({ length: n }, () => new Array(cand.length).fill(-1));
    for (let c = 0; c < cand.length; c += 1) cost[0][c] = node(0, cand[c]);
    for (let i = 1; i < n; i += 1) for (let c = 0; c < cand.length; c += 1) {
      let best = INF, bp = -1;
      for (let q = 0; q < c; q += 1) { if (cost[i - 1][q] >= INF) continue; const v = cost[i - 1][q] + W_GAP * (cand[c] - cand[q] - 1); if (v < best) { best = v; bp = q; } }
      if (bp >= 0) { cost[i][c] = best + node(i, cand[c]); from[i][c] = bp; }
    }
    let c = 0; for (let k = 1; k < cand.length; k += 1) if (cost[n - 1][k] < cost[n - 1][c]) c = k;
    for (let i = n - 1; i >= 0; i -= 1) { days[i] = cand[c]; c = from[i][c]; }
    for (let i = n; i < blocks.length; i += 1) days[i] = days[n - 1] + (i - (n - 1));
  } else blocks.forEach((b, i) => { days[i] = i + 1; });      // no typed number at all: the block's place in the month
  return days.map((day, i) => { const t = typedOf(blocks[i]); return { day, moved: t !== null && t !== day }; });
}

/**
 * Reads the workbook into dated notes.
 * @param {object} XLSX  the `xlsx` module   @param {object} wb  XLSX.readFile(...)
 * @param {{dateShift?: Record<string, number>}} [opts]  dateShift: days to move every note of a sheet (e.g. { April: -1 }) if a sheet turns out to be off by a day
 */
function parseWorkbook(XLSX, wb, opts = {}) {
  const shift = opts.dateShift || {}; const notes = []; const warnings = []; const notices = []; const stats = { sheets: 0, blocks: 0, junkSkipped: 0, orphanAuthors: 0 };
  const colIdx = (c) => XLSX.utils.decode_col(c);
  SHEETS.forEach(([sheet, year, month], sheetOrder) => {
    const ws = wb.Sheets[sheet]; if (!ws || !ws['!ref']) { warnings.push(`sheet "${sheet}" not found`); return; }
    stats.sheets += 1; const ref = XLSX.utils.decode_range(ws['!ref']);
    const get = (r, c) => { const x = ws[XLSX.utils.encode_cell({ r: r - 1, c: colIdx(c) })]; return x && x.v !== undefined ? String(x.v) : ''; };
    const blocks = []; for (let r = 8; r <= ref.e.r + 1; r += 1) { const a = clean(get(r, 'A')); if (DAY_RE.test(a)) blocks.push({ r, label: a.slice(0, 3).toLowerCase(), typed: clean(get(r, 'B')) }); }
    stats.blocks += blocks.length; const monthLen = new Date(Date.UTC(year, month, 0)).getUTCDate();
    // Which calendar day is each block? The typed number and the weekday name are each wrong in different places (April starts on Tue 31 Mar but the first four blocks are typed 1–4;
    // August types 16 twice; December has no block for the 22nd; May's weekday names belong to another year) — see resolveBlockDates.
    const resolved = resolveBlockDates(blocks, year, month); const moved = [];
    resolved.forEach((x, i) => { if (x.moved) moved.push(`typed "${blocks[i].typed}" → ${iso(utc(year, month, x.day))}`); });
    if (moved.length) notices.push(`${sheet}: ${moved.length} day-block(s) dated by the weekday names / the order of the days instead of their typed number (${moved.slice(0, 4).join(', ')}${moved.length > 4 ? ', …' : ''}) — flagged in the review file`);
    const real = resolved.filter((x, i) => blocks[i].label && x.day >= 1 && x.day <= monthLen);   // the template's spill-over blocks past the end of the month do not count
    const badLabels = real.filter(x => WEEKDAYS[new Date(utc(year, month, x.day)).getUTCDay()] !== blocks[resolved.indexOf(x)].label).length;
    const staleLabels = real.length > 0 && badLabels / real.length > 0.5;
    if (badLabels) notices.push(`${sheet}: the weekday names disagree with the ${year} calendar on ${badLabels} of ${real.length} days${staleLabels ? ' (copied template text) — the dates are used, individual days are not flagged' : ' — those days are flagged'}`);
    blocks.forEach((b, i) => {
      const end = (blocks[i + 1] ? blocks[i + 1].r : ref.e.r + 2) - 1;
      let d = resolved[i].day, overflowDay = null; if (d > monthLen) { overflowDay = d; d = monthLen; }   // a block past the end of the month: the last day, with a line saying so
      const baseMs = utc(year, month, d); const dateMs = baseMs + (shift[sheet] || 0) * 86400000; const flags = [];
      if (overflowDay) flags.push(`day ${overflowDay} on a ${monthLen}-day sheet`);
      else {
        if (resolved[i].moved) flags.push(`typed "${b.typed}" but dated ${iso(baseMs)} (by the weekday names / order of the days)`);
        if (!staleLabels && b.label && WEEKDAYS[new Date(baseMs).getUTCDay()] !== b.label) flags.push(`weekday name "${b.label}" but ${iso(baseMs)} is ${WEEKDAYS[new Date(baseMs).getUTCDay()]}`);
      }
      for (let r = b.r; r <= end; r += 1) {
        for (const [kind, tc, fc, oc] of [['note', 'D', 'Q', 'R'], ['priority', 'S', 'AF', 'AG']]) {
          const text = clean(get(r, tc)); const from = clean(get(r, fc)); const to = clean(get(r, oc));
          if (!text) { if (kind === 'note' && from) stats.orphanAuthors += 1; continue; }
          if (text.length < 2) { stats.junkSkipped += 1; continue; }
          notes.push({ sheet, sheetOrder, row: r, kind, text, from, to, date: iso(dateMs), overflowDay, flags: [...flags, ...(from ? [] : ['no author'])], key: `${sheet}!R${r}:${kind}` });
        }
      }
    });
  });
  return { notes, warnings, notices, stats };
}

/** folds identical consecutive-day repeats (same kind, text and author on the next day, or the same day) into one multi-day note */
function mergeRepeats(notes) {
  const sorted = [...notes].sort((a, b) => a.date.localeCompare(b.date) || a.sheetOrder - b.sheetOrder || a.row - b.row);
  const open = new Map(); const out = [];
  for (const n of sorted) {
    const k = `${n.kind}|${norm(n.text)}|${norm(n.from)}`; const cur = open.get(k);
    if (cur && (Date.parse(n.date) - Date.parse(cur.last)) <= 86400000) { cur.last = n.date > cur.last ? n.date : cur.last; cur.members.push(n); }
    else { const g = { first: n.date, last: n.date, members: [n] }; open.set(k, g); out.push(g); }
  }
  return out;
}

/** @returns {{rows: object[], summary: object}}  rows are ready for `commitPlan` */
function buildPlan(parsed, { merge = true, batch = DEFAULT_BATCH, since = null } = {}) {
  if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new Error('--since must be YYYY-MM-DD');
  const all = parsed.notes; if (since) parsed = { ...parsed, notes: all.filter(n => n.date >= since) };   // a "top-up" run: only the days from `since` on
  const groups = merge ? mergeRepeats(parsed.notes) : [...parsed.notes].sort((a, b) => a.date.localeCompare(b.date) || a.sheetOrder - b.sheetOrder || a.row - b.row).map(n => ({ first: n.date, last: n.date, members: [n] }));
  const rows = groups.map((g) => {
    const m = g.members[0]; const days = new Set(g.members.map(x => x.date)).size;
    const repeat = days > 1 ? { first: g.first, last: g.last, days } : null; const title = makeTitle(m.text);
    const flags = [...new Set(g.members.flatMap(x => x.flags))];
    return {
      import_key: m.key, import_batch: batch, title, body: makeBody({ ...m, repeat }, title), priority: m.kind === 'priority' ? 'high' : 'general',
      start_date: g.first, end_date: g.last, author_label: m.from || UNKNOWN_AUTHOR, source: g.members.length > 1 ? `${m.key} (+${g.members.length - 1} more)` : m.key, merged: g.members.length, flags,
    };
  });
  const perMonth = {}; rows.forEach(r => { const k = r.start_date.slice(0, 7); perMonth[k] = (perMonth[k] || 0) + 1; });
  return { rows, summary: {
    read: parsed.notes.length, skippedBefore: all.length - parsed.notes.length, since, notes: rows.length, folded: parsed.notes.length - rows.length, mergedGroups: rows.filter(r => r.merged > 1).length, high: rows.filter(r => r.priority === 'high').length, general: rows.filter(r => r.priority === 'general').length,
    noAuthor: rows.filter(r => r.author_label === UNKNOWN_AUTHOR).length, flagged: rows.filter(r => r.flags.length).length, junkSkipped: parsed.stats.junkSkipped, perMonth,
  } };
}

const INSERT_SQL = `INSERT INTO logbook_notes
  (property_id, title, body, priority, start_date, start_time, end_date, end_time, audience_all, audience_departments, audience_staff, show_on_calendar, require_ack, pinned, status,
   author_user_id, author_label, created_at, updated_at, published_at, import_key, import_batch)
  VALUES ($1, $2, $3, $4, $5::date, NULL, $6::date, NULL, TRUE, '{}', '{}', TRUE, FALSE, FALSE, 'published', NULL, $7,
   ($5::date + time '12:00') AT TIME ZONE 'America/Los_Angeles', ($5::date + time '12:00') AT TIME ZONE 'America/Los_Angeles', ($5::date + time '12:00') AT TIME ZONE 'America/Los_Angeles', $8, $9)
  ON CONFLICT (property_id, import_key) WHERE import_key IS NOT NULL DO NOTHING`;

/** inserts the plan in ONE transaction; a note that was already imported (same key) is skipped, so running it twice adds nothing. Nobody is notified: no recipients, no "needs resolving". */
async function commitPlan(client, rows, { property = 'default', meta = {} } = {}) {
  let inserted = 0, skipped = 0;
  await client.query('BEGIN');
  try {
    for (const r of rows) {
      const res = await client.query(INSERT_SQL, [property, r.title, r.body, r.priority, r.start_date, r.end_date, r.author_label, r.import_key, r.import_batch]);
      if (res.rowCount) inserted += 1; else skipped += 1;
    }
    await audit(client, 'logbook_import', { property, batch: rows[0] ? rows[0].import_batch : null, inserted, skipped, planned: rows.length, ...meta });
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  return { inserted, skipped };
}

/** removes every note of one import run (and nothing else) */
async function undoBatch(client, { property = 'default', batch = DEFAULT_BATCH } = {}) {
  await client.query('BEGIN');
  try {
    const res = await client.query('DELETE FROM logbook_notes WHERE property_id = $1 AND import_batch = $2', [property, batch]);
    await audit(client, 'logbook_import_undo', { property, batch, removed: res.rowCount });
    await client.query('COMMIT'); return { removed: res.rowCount };
  } catch (e) { await client.query('ROLLBACK'); throw e; }
}

/** one audit_logs row per import / undo ("who ran what, when, how many") — skipped quietly on a database that has no audit_logs (the throwaway test one) */
async function audit(client, action, data) {
  const has = await client.query("SELECT to_regclass('audit_logs') AS t");
  if (!has.rows[0] || !has.rows[0].t) return;
  await client.query("INSERT INTO audit_logs (actor_id, action, table_name, record_id, old_data, new_data) VALUES (NULL, $1, 'logbook_notes', NULL, NULL, $2::jsonb)", [action, JSON.stringify(data)]);
}

const csvCell = (v) => { const s = String(v === undefined || v === null ? '' : v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
/** the review file: one line per note-to-be, in date order */
const toCsv = (rows) => ['start_date,end_date,days_merged,priority,author,title,body,source,flags', ...rows.map(r => [r.start_date, r.end_date, r.merged, r.priority, r.author_label, r.title, r.body, r.source, r.flags.join(' | ')].map(csvCell).join(','))].join('\n') + '\n';

module.exports = { SHEETS, resolveBlockDates, DEFAULT_BATCH, UNKNOWN_AUTHOR, TITLE_MAX, clean, norm, makeTitle, makeBody, parseWorkbook, mergeRepeats, buildPlan, commitPlan, undoBatch, toCsv };
