/* global globalThis */
// Sprint 30.2 — one switch for the Log Book's motion: off for people who asked their device for "reduce motion", and in the tests (which set globalThis.__HOTELOPS_NO_ANIM,
// like the other animated pages). The CSS also has its own prefers-reduced-motion rule; this makes the page say so with data-anim="off" so the tests can see it.
export const animOff = () => {
  try { return !!globalThis.__HOTELOPS_NO_ANIM || !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch { return false; }
};
