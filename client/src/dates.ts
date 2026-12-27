// The locale of the app, and the dates in the words of alerts and notices.
// The engine and the alerts use these, not a locale of their own (review
// C.3.6).

export const LOCALE = 'en-GB';

const SHORT = new Intl.DateTimeFormat(LOCALE, {day: 'numeric', month: 'short'});
const MONTH = new Intl.DateTimeFormat(LOCALE, {month: 'long'});
const MONTH_YEAR = new Intl.DateTimeFormat(LOCALE, {
  month: 'long',
  year: 'numeric',
});

/**
 * Make a date from a day or a month (`YYYY-MM-DD` or `YYYY-MM`), at noon.
 *
 * @param iso - The day or the month.
 * @returns The date, on the first day for a month.
 */
const at = (iso: string): Date =>
  new Date(
    +iso.slice(0, 4),
    +iso.slice(5, 7) - 1,
    +(iso.slice(8, 10) || 1),
    12
  );

/**
 * Write a day as its day and short month, for example "1 Dec".
 *
 * @param d - The time in milliseconds, or the day as `YYYY-MM-DD`.
 * @returns The words.
 */
export const shortDay = (d: number | string): string =>
  SHORT.format(typeof d === 'number' ? new Date(d) : at(d));

/**
 * Write the month of a day or month, for example "January".
 *
 * @param iso - The day or the month.
 * @returns The words.
 */
export const monthLong = (iso: string): string => MONTH.format(at(iso));

/**
 * Write the month and the year, for example "January 2027".
 *
 * @param iso - The day or the month.
 * @returns The words.
 */
export const monthYear = (iso: string): string => MONTH_YEAR.format(at(iso));
