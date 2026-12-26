// The logo as a loader (design.md, "The loader"): the classes for each state.
// This file has no imports, thus the unit tests can load it without a browser.

/** How the logo moves (design.md, "The loader"). */
export type LogoState = 'still' | 'loading' | 'drawing' | 'sealing';

/**
 * Give the classes of the logo for its state.
 *
 * With a part done, the cover fills in steps of 10%, and the state does not
 * apply.
 *
 * @param state - How the logo moves.
 * @param done - The part of a wait with a known size that is done, from 0 to 1.
 * @returns The classes, or an empty string for a still logo.
 */
export function logoClass(state: LogoState, done?: number): string {
  if (done !== undefined)
    return `filling fill-${Math.min(10, Math.max(0, Math.floor((Number.isFinite(done) ? done : 0) * 10)))}`;
  if (state === 'still') return '';
  // At the start, the tally loops after the logo draws.
  return state === 'drawing' ? 'drawing loading' : state;
}
