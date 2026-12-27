// A fault of the engine as a code and data. The words are in ui/words.ts
// (review C.3.6).
import {isRec} from './check.ts';

/** The data of a fault: values that go into its words. */
export type FaultData = Record<string, string | number>;

/**
 * An error that has a code and data, and no words.
 *
 * The message is the code and the data, for logs only. A screen gives the
 * words from `ui/words.ts`.
 */
export class Fault extends Error {
  readonly code: string;
  readonly data: FaultData;
  /**
   * Make the fault.
   *
   * @param code - The code.
   * @param data - The values for its words.
   * @param options - The cause, if there is one.
   */
  constructor(code: string, data: FaultData = {}, options?: ErrorOptions) {
    super(
      Object.keys(data).length ? `${code} ${JSON.stringify(data)}` : code,
      options
    );
    this.code = code;
    this.data = data;
  }
}

/**
 * Write a fault as text to keep, as JSON with its code and data.
 *
 * @param e - The error.
 * @returns The text: JSON for a fault, or the message of a different error.
 */
export function keepFault(e: unknown): string {
  if (e instanceof Fault) return JSON.stringify({code: e.code, data: e.data});
  return e instanceof Error ? e.message : String(e);
}

/**
 * Read text that `keepFault` wrote.
 *
 * Text from before codes is not JSON, and stays as it is.
 *
 * @param text - The kept text.
 * @returns The code and data, or the text if it is not a kept fault.
 */
export function readFault(
  text: string
): {code: string; data: FaultData} | {text: string} {
  if (!text.startsWith('{')) return {text};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return {text}; // not JSON: text from before codes
  }
  if (!isRec(v) || typeof v.code !== 'string') return {text};
  const data: FaultData = {};
  if (isRec(v.data))
    for (const [k, x] of Object.entries(v.data))
      if (typeof x === 'string' || typeof x === 'number') data[k] = x;
  return {code: v.code, data};
}
