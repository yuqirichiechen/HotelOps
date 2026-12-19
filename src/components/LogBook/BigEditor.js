// Sprint 30.2 — the description in a larger window. The note form's "Enlarge" button opens this: the SAME rich editor and the SAME document (`doc` / `onChange` are the form's own),
// just roomy — for long notes. Nothing is copied back: whatever is typed here is already in the form, so Done / Esc / a click outside only close the window.
// Portaled to <body>; sits above the page and below the colour palettes (z-index 400) that the toolbar opens.
import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import RichEditor from './RichEditor';
import { Ic } from './pickers';
import { plainLength } from './richModel';
import { MAX_BODY } from './logbookModel';
import { animOff } from './motion';


const BigEditor = ({ doc, onChange, onClose, title = '' }) => {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };      // a colour palette handles (and swallows) its own Escape first
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow; document.body.style.overflow = 'hidden';      // the page behind does not scroll while this is open
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
  }, [onClose]);
  const n = plainLength(doc);
  return createPortal(
    <div className="lb-big-scrim" data-anim={animOff() ? 'off' : 'on'} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <section className="lb-big" role="dialog" aria-modal="true" aria-label="Description, enlarged">
        <header className="lb-big-head">
          <span className="lb-panel-icon"><Ic.Pencil size={20} /></span>
          <div className="lb-big-titles"><h2>Description</h2>{title && <small>{title}</small>}</div>
          <span className={`lb-big-count${n > MAX_BODY ? ' over' : ''}`}>{n} / {MAX_BODY}</span>
          <button type="button" className="lb-iconbtn" aria-label="Close the larger window" title="Back to the form" onClick={onClose}><Ic.Shrink size={18} /></button>
        </header>
        <RichEditor value={doc} onChange={onChange} ariaLabel="Description (larger window)" placeholder="What does the team need to know?" autoFocus />
        <footer className="lb-big-foot">
          <small>Your text is kept as you type — it is part of the note form.</small>
          <button type="button" className="lb-btn lb-btn-primary" onClick={onClose}><Ic.Check size={16} />Done</button>
        </footer>
      </section>
    </div>,
    document.body
  );
};

export default BigEditor;
