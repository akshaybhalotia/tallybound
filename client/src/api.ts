// The client for the server: JSON over fetch. The caller can give a different
// fetch function. Thus tests can go between the engine and a real server, and
// change what the server says.

import {isRec} from './check.ts';

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
// A request that has no answer after this time counts as offline. Thus a
// connection that stops cannot hold the buttons of the app forever.
export const WAIT_MS = 30_000;
// A download that breaks continues this many times.
const RESUME_TRIES = 3;
// A JSON object from the server, with values that the code did not read yet.
// Read them with check.ts.
export type Json = Record<string, unknown>;

/** An error from a request, with its HTTP status and its error code. */
export class ApiError extends Error {
  status: number;
  code: string;
  data: Json;
  // A change that had no response in time: the server can have done it (review A.13).
  unknown: boolean;
  /**
   * Make the error.
   *
   * @param status - The HTTP status, or 0 if the device is offline.
   * @param code - The error code.
   * @param data - The answer of the server. Its message, if it has one, becomes
   *   the error message.
   * @param unknown - True if the server can have done the request.
   */
  constructor(status: number, code: string, data: Json = {}, unknown = false) {
    super(
      typeof data.message === 'string' && data.message ? data.message : code
    );
    this.status = status;
    this.code = code;
    this.data = data;
    this.unknown = unknown;
  }
  /**
   * Tell if the error ends the session: signed out or revoked.
   *
   * These errors are about the session, not about the request.
   *
   * @returns True for not_signed_in and device_revoked.
   */
  get endsSession(): boolean {
    return this.code === 'not_signed_in' || this.code === 'device_revoked';
  }
}

/**
 * Read the error code from the answer to a request that failed.
 *
 * @param data - The answer.
 * @returns Its error code, or server_error if it has none.
 */
function errorCode(data: Json): string {
  return typeof data.error === 'string' && data.error
    ? data.error
    : 'server_error';
}

/**
 * Make the error for a response that failed.
 *
 * @param res - The response.
 * @returns The error, which the caller throws.
 */
async function failure(res: Response): Promise<ApiError> {
  const got: unknown = await res.json().catch(() => ({}));
  const data = isRec(got) ? got : {};
  return new ApiError(res.status, errorCode(data), data);
}

/** The client for the API of the server, with its CSRF token. */
export class Api {
  private csrf = '';
  private queue: Promise<unknown> = Promise.resolve();
  private fetchFn: Fetch;
  private base: string;

  private wait: number;

  /**
   * Make the client.
   *
   * @param fetchFn - The fetch function.
   * @param base - The start of each URL. The default is the same origin.
   * @param wait - The time in milliseconds before a request counts as offline.
   */
  constructor(fetchFn: Fetch, base = '', wait = WAIT_MS) {
    this.fetchFn = fetchFn;
    this.wait = wait;
    this.base = base;
  }

  /**
   * Send a request with a JSON body.
   *
   * @param method - The HTTP method.
   * @param path - The path after /api/v1/.
   * @param body - The JSON body, if there is one.
   * @returns The JSON answer.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  async request(method: string, path: string, body?: Json): Promise<Json> {
    if (this.csrf) return this.send(method, path, body);
    // There is no token yet. Thus send one request at a time until a response
    // brings a token. If requests with no cookie go together, each one gets its
    // own CSRF cookie. Then the token that the client keeps can be for a
    // different cookie than the cookie that the browser keeps.
    const turn = this.queue.then(async () => {
      if (method !== 'GET' && !this.csrf) await this.send('GET', 'setup');
      return this.send(method, path, body);
    });
    this.queue = turn.catch(() => {});
    return turn;
  }

  /**
   * Send one request now.
   *
   * @param method - The HTTP method.
   * @param path - The path after /api/v1/.
   * @param body - The JSON body, if there is one.
   * @returns The JSON answer.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  private async send(method: string, path: string, body?: Json): Promise<Json> {
    let res: Response;
    let text: string;
    try {
      res = await this.fetchFn(`${this.base}/api/v1/${path}`, {
        method,
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(method === 'GET' ? {} : {'X-CSRFToken': this.csrf}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.wait), // the body of the answer also
      });
      text = await res.text();
    } catch (e) {
      // A change that timed out can be on the server. The caller reads again
      // before it tries again.
      const late = e instanceof Error && e.name === 'TimeoutError';
      throw new ApiError(0, 'offline', {}, late && method !== 'GET');
    }
    this.csrf = res.headers.get('X-CSRFToken') || this.csrf;
    let got: unknown;
    try {
      got = JSON.parse(text);
    } catch {
      got = {};
    }
    const data = isRec(got) ? got : {};
    if (!res.ok) throw new ApiError(res.status, errorCode(data), data);
    return data;
  }

  /**
   * Send a file as the raw body, with its details in headers.
   *
   * A snapshot uses this.
   *
   * @param path - The path after /api/v1/.
   * @param bytes - The file.
   * @param headers - The details of the file.
   * @returns The JSON answer.
   * @throws ApiError if the device is offline or the server gives an error.
   */
  async upload(
    path: string,
    bytes: Uint8Array,
    headers: Record<string, string>
  ): Promise<Json> {
    if (!this.csrf) await this.request('GET', 'setup');
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/api/v1/${path}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-CSRFToken': this.csrf,
          ...headers,
        },
        body:
          bytes.buffer instanceof ArrayBuffer
            ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length)
            : new Uint8Array(bytes),
      });
    } catch {
      throw new ApiError(0, 'offline');
    }
    this.csrf = res.headers.get('X-CSRFToken') || this.csrf;
    if (!res.ok) throw await failure(res);
    const got: unknown = await res.json().catch(() => ({}));
    return isRec(got) ? got : {};
  }

  /**
   * Get the bytes of a file. The code reads them as they come, thus `progress`
   * can tell how much came.
   *
   * A download that brings no bytes for `wait` milliseconds counts as offline,
   * and a download stops past `max` bytes (review A.7). Errors from the server
   * keep their codes, as in `send` (review C.1.4).
   *
   * @param path - The path after /api/v1/.
   * @param progress - The function that gets the number of bytes until now.
   * @param max - The most bytes to accept.
   * @returns The bytes.
   * @throws ApiError if the device is offline, if the file is more than `max`
   *   bytes (`too_large`), or if the server gives an error.
   */
  async download(
    path: string,
    progress: (got: number) => void = () => {},
    max = Infinity
  ): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    let got = 0;
    // A break after some bytes continues from the next byte (review C.4).
    for (let tries = 0; ; tries++) {
      try {
        got = await this.downloadPart(path, parts, got, progress, max);
        break;
      } catch (e) {
        got = parts.reduce((t, p) => t + p.length, 0);
        const lost = e instanceof ApiError && e.code === 'offline';
        if (!lost || got === 0 || tries >= RESUME_TRIES) throw e;
      }
    }
    const out = new Uint8Array(got);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }

  /**
   * Download a file from a byte, and add its parts to a list.
   *
   * If the server sends the full file, the list starts again.
   *
   * @param path - The path after /api/v1/.
   * @param parts - The parts until now. This function adds to the list.
   * @param from - The number of bytes in the list.
   * @param progress - The function that gets the number of bytes until now.
   * @param max - The most bytes to accept.
   * @returns The number of bytes in the list at the end of the file.
   * @throws ApiError as `download` tells. After a break, the list keeps the
   *   bytes that came.
   */
  private async downloadPart(
    path: string,
    parts: Uint8Array[],
    from: number,
    progress: (got: number) => void,
    max: number
  ): Promise<number> {
    const stop = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    /** Stop the request and the read of its body. */
    const end = () => {
      stop.abort();
      reader?.cancel().catch(() => {});
    };
    let idle = setTimeout(end, this.wait);
    /** Start the wait again, because bytes came. */
    const alive = () => {
      clearTimeout(idle);
      idle = setTimeout(end, this.wait);
    };
    let got = from;
    try {
      let res: Response;
      try {
        res = await this.fetchFn(`${this.base}/api/v1/${path}`, {
          credentials: 'same-origin',
          signal: stop.signal,
          ...(from ? {headers: {Range: `bytes=${from}-`}} : {}),
        });
      } catch {
        throw new ApiError(0, 'offline');
      }
      if (res.status === 404) throw new ApiError(404, 'not_found');
      if (!res.ok || !res.body) throw await failure(res);
      const range = /^bytes (\d+)-/.exec(
        res.headers.get('Content-Range') ?? ''
      );
      if (res.status !== 206 || Number(range?.[1]) !== from) {
        // The full file: start again.
        parts.length = 0;
        got = 0;
      }
      reader = res.body.getReader();
      try {
        for (;;) {
          const {value, done} = await reader.read();
          if (done) {
            if (stop.signal.aborted) throw new ApiError(0, 'offline');
            break;
          }
          alive();
          got += value.length;
          if (got > max) {
            end();
            throw new ApiError(0, 'too_large');
          }
          parts.push(value);
          progress(got);
        }
      } catch (e) {
        if (e instanceof ApiError) throw e;
        throw new ApiError(0, 'offline');
      }
      return got;
    } finally {
      clearTimeout(idle);
    }
  }

  /**
   * Send a GET request.
   *
   * @param path - The path after /api/v1/.
   * @returns The JSON answer.
   */
  get = (path: string): Promise<Json> => this.request('GET', path);
  /**
   * Send a POST request.
   *
   * @param path - The path after /api/v1/.
   * @param body - The JSON body.
   * @returns The JSON answer.
   */
  post = (path: string, body: Json = {}): Promise<Json> =>
    this.request('POST', path, body);

  /**
   * Read Server-Sent Events from a fetch stream. This works in workers and in
   * Node.
   *
   * This calls `onEvent` until the signal aborts the stream, or until the
   * server ends it.
   *
   * @param signal - The signal that stops the stream.
   * @param onEvent - The function that gets each event and its data.
   * @throws ApiError if the server gives an error. Errors from fetch, from the
   *   stream and from the parse also go to the caller.
   */
  async events(
    signal: AbortSignal,
    onEvent: (event: string, data: Json) => void
  ): Promise<void> {
    const res = await this.fetchFn(`${this.base}/api/v1/stream`, {
      credentials: 'same-origin',
      signal,
    });
    if (!res.ok || !res.body) throw await failure(res);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    for (;;) {
      const {value, done} = await reader.read();
      if (done) return;
      buffer += value;
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event = /^event: (.*)$/m.exec(frame)?.[1];
        const data = /^data: (.*)$/m.exec(frame)?.[1];
        if (event && data) {
          const got: unknown = JSON.parse(data);
          onEvent(event, isRec(got) ? got : {});
        }
      }
    }
  }
}
