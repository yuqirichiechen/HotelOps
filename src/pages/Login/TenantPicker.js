import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { KNOWN_TENANTS, DEFAULT_TENANT_SLUG } from '../../config/tenant';
import AuthFrame, { PropertyMark } from './InntrioFrame';
import Icon from './InntrioIcons';
import { withTransition, prefersReducedMotion } from './viewTransition';
import Splash, { splashSeen, markSplashSeen } from './Splash';

// Sprint 27.1: step 1 of the Inntrio login — "Select a property". Same destinations as before (only the look changed):
//   signed-out visitors:  Continue → /:slug/login   (step 2, the access chooser, lives there)
//   `kind="dev"` (after dev sign-in, the /dev route): Continue → /:slug/admin, remembering the slug
// With one property it is preselected; the search box filters by name or place.
// Sprint 29.6: a signed-out tablet that ends up here (a lost session, "Change property", the crash screen …) must not sit on this page — if nothing is pressed for 15 s it goes to
// that property's Clock in & out keypad (`/:slug/login?mode=clockin`): the property chosen here, else the one this device used last, else the default. Any press, key or scroll starts the
// 15 s again, so someone choosing a property is never hurried. Silent (no countdown, no hint). Never for the developer picker, and not while the welcome splash is playing.
export const PICKER_IDLE_MS = 15000;
const TenantPicker = ({ kind, idleMs = PICKER_IDLE_MS }) => {
  const nav = useNavigate();
  const isDevPick = kind === 'dev';
  const tenants = useMemo(() => Object.values(KNOWN_TENANTS), []);
  // Sprint 27.4: the welcome splash plays once per page load, before the first property screen (never for the dev picker, never with reduced motion)
  const [phase, setPhase] = useState(() => {
    if (isDevPick || splashSeen() || prefersReducedMotion()) return 'ready';
    markSplashSeen();
    return 'splash';
  });
  const reveal = useCallback(() => setPhase(p => (p === 'splash' ? 'revealing' : p)), []);
  const done = useCallback(() => setPhase('ready'), []);
  const [q, setQ] = useState('');
  const [chosen, setChosen] = useState(tenants.length === 1 ? tenants[0].slug : null);
  const shown = tenants.filter(t => `${t.name} ${t.location || ''}`.toLowerCase().includes(q.trim().toLowerCase()));

  const go = () => {
    const t = KNOWN_TENANTS[chosen];
    if (!t) return;
    if (isDevPick) { try { localStorage.setItem('hotelops-tenant-slug', t.slug); } catch { /* ignore */ } nav(`/${t.slug}/admin`); return; }
    withTransition(() => nav(`/${t.slug}/login`), 'forward');
  };

  useEffect(() => {
    if (isDevPick || phase !== 'ready') return undefined;
    let timer = null;
    const toClockIn = () => {
      let stored = null; try { stored = localStorage.getItem('hotelops-tenant-slug'); } catch { /* storage unavailable */ }
      const t = KNOWN_TENANTS[chosen] || KNOWN_TENANTS[stored] || KNOWN_TENANTS[DEFAULT_TENANT_SLUG] || tenants[0];
      if (t) withTransition(() => nav(`/${t.slug}/login?mode=clockin`, { replace: true }), 'forward');
    };
    const arm = () => { clearTimeout(timer); timer = setTimeout(toClockIn, idleMs); };
    const events = ['pointerdown', 'keydown', 'touchstart', 'wheel'];
    events.forEach(e => window.addEventListener(e, arm, { passive: true, capture: true }));
    arm();
    return () => { clearTimeout(timer); events.forEach(e => window.removeEventListener(e, arm, { capture: true })); };
  }, [isDevPick, phase, idleMs, chosen, tenants, nav]);

  const picker = (
    <AuthFrame step="property">
      <h1 className="in-h1">Select a property</h1>
      <p className="in-subtitle">{isDevPick ? 'Choose which property to open. You will see its manager layout with the Dev tools added.' : 'Choose where you work to continue.'}</p>
      <div className="in-gap-lg" />
      <section className="in-surface in-select-card">
        <div className="in-card-head">
          <div className="in-label-small">Available properties</div>
          <span className="in-count-pill">{tenants.length} {tenants.length === 1 ? 'property' : 'properties'}</span>
        </div>
        <div className="in-search-wrap">
          <Icon name="search" size={19} />
          <input type="search" value={q} onChange={e => setQ(e.target.value)} placeholder="Search properties..." aria-label="Search properties" />
        </div>
        {shown.map(t => (
          <button key={t.slug} type="button" className={`in-property-row${chosen === t.slug ? ' selected' : ''}`} aria-pressed={chosen === t.slug} onClick={() => setChosen(t.slug)}>
            <PropertyMark tenant={t} iconSize={23} />
            <span><span className="in-property-title">{t.name}</span><span className="in-property-sub">{t.location || ''}</span></span>
            <span className="in-spacer" />
            {t.status && <span className="in-small-state">{t.status}</span>}
            <span className="in-selected-circle">{chosen === t.slug && <Icon name="check" size={16} />}</span>
          </button>
        ))}
        {shown.length === 0 && <p className="in-none">No matching properties.</p>}
        <button type="button" className="in-primary in-property-go" disabled={!chosen || !shown.some(t => t.slug === chosen)} onClick={go}>Continue <Icon name="arrow" size={19} /></button>
      </section>
    </AuthFrame>
  );

  return (
    <>
      {phase !== 'splash' && picker}
      {phase !== 'ready' && <Splash fading={phase === 'revealing'} onReveal={reveal} onDone={done} />}
    </>
  );
};

export default TenantPicker;
