// Sprint 23 / 23.4 — printable housekeeping sheets: one page per housekeeper (their rooms, priority first, tick-boxes), or all of them.
// Top of each page: a small summary (rooms to clean · rooms to service). Rows are coloured by group (dirty / check-out / priority — colours set
// in Dev, defaults green / yellow / yellow + red side lines); in-house (stay-over) rooms have no colour and show check-in → check-out.
// Sprint 24.9/24.11 — `slips` (a Dev option in Rules): after each housekeeper's sheet comes a RETURN-SLIPS page: two half-page slips the housekeeper hands
// back (one during, one at the end of the shift), each with three columns — Cleaned (vacant dirty / check-outs), Serviced (stay-overs), DND (guest has Do Not
// Disturb on the door). Their own rooms are pre-listed with a tick box so they only tick; DND is a few blank lines to write in.
// Sprint 24.10 — `master`: the ONE-PAGE sheet of every room ("Print all sheets"): 3 × [Room | Status] side by side, room cell coloured green = dirty vacant ·
// yellow = a guest checks out that day · priority = yellow with a red line on each side (pre-assigned to an arrival, still needs work); status = what the room is now, the stay span
// for a staying guest, "Check-out 12 PM" for a departure. Same colours (and Dev colour settings) as the housekeepers' sheets.
// Portaled to <body>; hidden on screen, the only thing on paper while printing (see Housekeeping.css + usePrintSheet).
import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import usePrintSheet from '../shared/usePrintSheet';
import { weightOf, KIND_LABEL, CATS, CAT_LABEL, PRINT_COLOR_DEFAULTS, catOf, FLAG_LABEL, FLAG_TITLE } from './hkWork';

const fmt = (n) => (Math.round(n * 10) / 10).toString();

// Sprint 29.8 — a housekeeper's sheet has no Notes column any more (the front desk's hand-written late check-outs / back-to-backs now come from the reservation notes as a mark on the
// room). More rooms than ONE_COLUMN_MAX → the table flows into TWO columns on the same page instead of running onto a second one.
export const ONE_COLUMN_MAX = 20;
const FlagTags = ({ flags }) => (flags && flags.length ? flags.map(f => <b key={f} className={`hk-flagtag hk-flag-${f}`} title={FLAG_TITLE[f]}> {FLAG_LABEL[f]}</b>) : null);

const DND_LINES = 8;
const Slips = ({ sh, dateLabel, listCleaned = true }) => {
  // Sprint 29.7 (Dev option hk_print_slip_rooms): listCleaned = false → the Cleaned column has blank write-in lines (like DND) instead of the housekeeper's rooms pre-listed
  const cleaned = listCleaned ? sh.rooms.filter(r => r.kind === 'clean' && !r.tbd) : [], serviced = sh.rooms.filter(r => r.kind !== 'clean' && !r.tbd);
  const rows = Math.max(cleaned.length, serviced.length, DND_LINES);
  const col = (title, hint, list, blank) => (
    <div className="hk-slip-col" data-col={title.toLowerCase()}>
      <h3>{title}<small>{hint}</small></h3>
      <ul>{Array.from({ length: rows }, (_, i) => (list[i] ? <li key={i}><span className="hk-box" />{list[i].roomNumber}</li> : <li key={i} className={blank ? 'is-line' : 'is-empty'}>{blank ? <span className="hk-line" /> : null}</li>))}</ul>
    </div>
  );
  return (
    <section className="hk-page hk-slips" data-slips>
      {[1, 2].map(n => (
        <div className="hk-slip" key={n} data-slip={n} style={{ '--hk-slip-rows': rows }}>
          <header><strong>{sh.name}</strong><span>Return slip {n} · {dateLabel}</span><span className="hk-slip-time">Time ______</span></header>
          <div className="hk-slip-cols">
            {col('Cleaned', 'vacant dirty / check-outs', cleaned, !listCleaned)}
            {col('Serviced', 'stay-overs', serviced, false)}
            {col('DND', 'Do Not Disturb', [], true)}
          </div>
        </div>
      ))}
    </section>
  );
};

// `checkoutDates` (Sprint 28.4 / 28.6, Dev option hk_print_checkout_dates, default OFF): show the stay dates (check-in → check-out) on rooms whose guest checks OUT
// today as well; off (default) = dates only for staying (in-house) guests, check-out rooms show no dates.
// `rowColors` (Sprint 29.7, Dev option hk_print_row_colors, default OFF): off = only the ROOM-NUMBER cell of a housekeeper's row is coloured (the priority red lines go on that cell);
// on = the whole row, as before. `slipRooms` (hk_print_slip_rooms, default ON): the return slips pre-list the housekeeper's rooms in the Cleaned column; off = blank lines.
// the rooms of one housekeeper as a table (`compact` = the half-width column of the two-column layout: no Floor column and no explanation text, just the marks)
const RoomTable = ({ rooms, compact, colors, rowColors, checkoutDates }) => (
  <table className={`hk-page-table${rowColors ? '' : ' hk-room-only'}${compact ? ' hk-compact' : ''}`}>
    <thead><tr><th style={{ width: 26 }}>✓</th><th>Room</th>{!compact && <th>Floor</th>}<th>Type</th><th>Task</th></tr></thead>
    <tbody>
      {rooms.map(r => {
        const cat = r.cat || catOf(r), bg = colors[cat] || '';
        return (
          <tr key={r.roomNumber} className={`hk-cat-${cat}${r.priority ? ' hk-first' : ''}`} style={bg && rowColors ? { backgroundColor: bg } : undefined}>
            <td><span className="hk-box" /></td>
            <td className="hk-num" style={bg && !rowColors ? { backgroundColor: bg } : undefined}>{r.tbd ? 'TBD' : r.roomNumber}</td>
            {!compact && <td>{r.floorLabel || ''}</td>}
            <td>{r.typeCode}</td>
            <td>
              {KIND_LABEL[r.kind]}{r.kind === 'clean' ? '' : ' (stay-over)'}
              {r.priority ? <b className="hk-firsttag"> · CLEAN FIRST</b> : null}
              <FlagTags flags={r.flags} />
              {!compact && r.kind === 'clean' && r.why ? <span className="hk-why"> {r.why}</span> : null}
              {r.stay && (r.kind !== 'clean' || checkoutDates) ? <span className="hk-stay"> {r.stay}</span> : null}
            </td>
          </tr>
        );
      })}
    </tbody>
  </table>
);

const HkSheets = ({ dateLabel, master = null, sheets, settings, colors = PRINT_COLOR_DEFAULTS, slips = false, checkoutDates = false, rowColors = false, slipRooms = true, onDone }) => {
  usePrintSheet();
  useEffect(() => {
    const id = setTimeout(() => window.print(), 80);
    const done = () => onDone && onDone();
    window.addEventListener('afterprint', done, { once: true });
    return () => { clearTimeout(id); window.removeEventListener('afterprint', done); };
  }, [onDone]);
  const printed = new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  if (master) {
    const present = CATS.filter(c => (colors[c] || c === 'priority') && master.rooms.some(r => r.cat === c));   // priority always has its red-line mark, even with no colour
    const n = (c) => master.rooms.filter(r => r.cat === c).length;
    const toService = master.rooms.filter(r => r.kind === 'service').length;
    const crewOn = !!(master.roster && master.roster.length);   // Sprint 29.8: an HK column + the roster only once housekeepers have rooms   // Sprint 29.7: stay-overs that need service that day (was: the hotel's room total)
    return createPortal(
      <div className="hk-printroot fc-print-root" aria-hidden="true">
        <section className="hk-page hk-master" data-master>
          <header className="hk-page-head">
            <div><h1>All rooms</h1><p>{master.offset > 0 ? 'Planned room status' : 'Room status'} · {dateLabel}</p></div>
            <div className="hk-page-cards" aria-label="Summary">
              <div className="hk-page-card"><strong>{n('dirty')}</strong><span>Dirty vacant</span></div>
              <div className="hk-page-card"><strong>{n('departure')}</strong><span>Check-outs</span></div>
              <div className="hk-page-card"><strong>{n('priority')}</strong><span>Priority</span></div>
              <div className="hk-page-card"><strong>{toService}</strong><span>Rooms to service</span></div>
            </div>
          </header>
          {present.length > 0 && (
            <p className="hk-page-legend">{present.map(c => <span key={c}><i className={`hk-leg-${c}`} style={{ background: colors[c], backgroundColor: colors[c] }} />{CAT_LABEL[c]}</span>)}</p>
          )}
          <table className="hk-page-table hk-master-table">
            <thead><tr>{Array.from({ length: master.rows[0] ? master.rows[0].length : 0 }, (_, g) => <React.Fragment key={g}><th className="hk-m-room">Room</th>{crewOn && <th className="hk-m-hk">HK</th>}<th className={`hk-m-status${g === 2 ? '' : ' hk-m-gap'}`}>Status</th></React.Fragment>)}</tr></thead>
            <tbody>
              {master.rows.map((row, i) => (
                <tr key={i}>
                  {row.map((c, g) => c ? (
                    <React.Fragment key={g}>
                      <td className={`hk-num hk-m-room${c.cat ? ` hk-cat-${c.cat}` : ''}`} style={c.cat && colors[c.cat] ? { backgroundColor: colors[c.cat] } : undefined}>{c.room}</td>
                      {crewOn && <td className="hk-m-hk">{c.hk}</td>}
                      <td className={`hk-m-status${g === row.length - 1 ? '' : ' hk-m-gap'}${c.cat === 'priority' ? ' hk-pri' : ''}`}>{c.status}</td>
                    </React.Fragment>
                  ) : <React.Fragment key={g}><td className="hk-m-room" />{crewOn && <td className="hk-m-hk" />}<td className={`hk-m-status${g === row.length - 1 ? '' : ' hk-m-gap'}`} /></React.Fragment>)}
                </tr>
              ))}
            </tbody>
          </table>
          {crewOn && (
            <div className="hk-roster" aria-label="Who has which rooms">
              <h2>Housekeeper assignments</h2>
              <table><tbody>
                {master.roster.map(c => (
                  <tr key={c.userId}><th>{c.label}{c.name && c.name !== c.label && !/^Housekeeper \d+$/.test(c.name) && /[A-Za-z]/.test(c.name) ? <small> {c.name}</small> : null}</th><td className="hk-roster-n">{c.rooms.length} rooms</td><td>{c.rooms.join('  ·  ')}</td></tr>
                ))}
              </tbody></table>
              <p>— = needs work but is not assigned to anyone yet.</p>
            </div>
          )}
          <footer className="hk-page-foot">printed {printed}</footer>
        </section>
      </div>,
      document.body
    );
  }
  return createPortal(
    <div className="hk-printroot fc-print-root" aria-hidden="true">
      {sheets.map(sh => {
        const clean = sh.rooms.filter(r => r.kind === 'clean').length, service = sh.rooms.length - clean;
        const units = sh.rooms.reduce((n, r) => n + weightOf(r, settings), 0);
        const present = CATS.filter(c => (colors[c] || c === 'priority') && sh.rooms.some(r => (r.cat || catOf(r)) === c));
        return (
          <React.Fragment key={sh.userId}>
          <section className="hk-page">
            <header className="hk-page-head">
              <div><h1>{sh.name}</h1><p>Housekeeping assignment · {dateLabel}</p></div>
              <div className="hk-page-cards" aria-label="Summary">
                <div className="hk-page-card"><strong>{clean}</strong><span>Rooms to clean</span></div>
                <div className="hk-page-card"><strong>{service}</strong><span>Rooms to service</span></div>
                <div className="hk-page-card"><strong>{fmt(units)}</strong><span>Workload</span></div>
              </div>
            </header>
            {present.length > 0 && (
              <p className="hk-page-legend">{present.map(c => <span key={c}><i className={`hk-leg-${c}`} style={{ background: colors[c], backgroundColor: colors[c] }} />{CAT_LABEL[c]}</span>)}</p>
            )}
            {sh.rooms.some(r => r.flags && r.flags.length) && (
              <p className="hk-page-legend hk-flag-legend">{[...new Set(sh.rooms.flatMap(r => r.flags || []))].map(f => <span key={f}><b className={`hk-flagtag hk-flag-${f}`}>{FLAG_LABEL[f]}</b>{FLAG_TITLE[f]} — check with the front desk</span>)}</p>
            )}
            {sh.rooms.length === 0 ? <p className="hk-page-empty">No rooms assigned.</p> : sh.rooms.length > ONE_COLUMN_MAX ? (
              <div className="hk-twocol">
                {[sh.rooms.slice(0, Math.ceil(sh.rooms.length / 2)), sh.rooms.slice(Math.ceil(sh.rooms.length / 2))].map((part, i) => <RoomTable key={i} rooms={part} compact colors={colors} rowColors={rowColors} checkoutDates={checkoutDates} />)}
              </div>
            ) : <RoomTable rooms={sh.rooms} colors={colors} rowColors={rowColors} checkoutDates={checkoutDates} />}
            <footer className="hk-page-foot">Start ______ &nbsp; Finish ______ &nbsp; Supervisor sign-off ____________ · printed {printed}</footer>
          </section>
          {slips && <Slips sh={sh} dateLabel={dateLabel} listCleaned={slipRooms} />}
          </React.Fragment>
        );
      })}
    </div>,
    document.body
  );
};

export default HkSheets;
