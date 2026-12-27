// The tests of the CSRF token of the server. Until a token comes, the requests
// go one at a time. Thus they cannot each set a different cookie.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {Api} from '../src/api.ts';

test("requests made together before there's a token go one at a time, and the first token is used", async () => {
  let inFlight = 0;
  let most = 0;
  const sent: string[] = [];
  const api = new Api(async (url, init) => {
    most = Math.max(most, ++inFlight);
    sent.push(
      `${init?.method} ${url.split('/').pop()} ${new Headers(init?.headers).get('X-CSRFToken') ?? '-'}`
    );
    await new Promise(r => setTimeout(r, 5));
    inFlight--;
    return new Response('{}', {
      headers: {'X-CSRFToken': `token${sent.length}`},
    });
  });
  await Promise.all([
    api.get('setup'),
    api.post('salt', {username: 'someone'}),
  ]);
  assert.equal(most, 1);
  assert.deepEqual(sent, ['GET setup -', 'POST salt token1']);
  await Promise.all([api.get('me'), api.get('devices')]);
  assert.equal(most, 2, "once there's a token, they go together");
});

/**
 * Give no response, and fail when the request is aborted.
 *
 * @param signal - The abort signal of the request.
 * @returns A promise that only rejects, with the reason of the signal.
 */
function stall(signal: AbortSignal): Promise<never> {
  return new Promise<never>((resolve, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason))
  );
}

test("a request with no answer in time counts as offline, its answer's body included, and the next one goes", async () => {
  let calls = 0;
  const api = new Api(
    async (url, init) => {
      calls++;
      if (calls === 1) return stall(init!.signal!); // No response at all.
      if (calls === 2)
        return new Response(
          new ReadableStream({
            start: c => {
              c.enqueue(new TextEncoder().encode('{'));
              init!.signal!.addEventListener('abort', () =>
                c.error(init!.signal!.reason)
              );
            },
          }),
          {headers: {'X-CSRFToken': 't'}}
        ); // Half a response.
      return new Response('{"ok":true}', {headers: {'X-CSRFToken': 't'}});
    },
    '',
    50
  );
  await assert.rejects(api.get('me'), {code: 'offline'});
  await assert.rejects(api.get('me'), {code: 'offline'});
  assert.deepEqual(await api.get('me'), {ok: true});
  await assert.rejects(
    new Api(
      async () => new Response('{"error":"nope"}', {status: 400}),
      '',
      50
    ).get('me'),
    {code: 'nope', status: 400}
  );
});

test('a change with no response in time has an unknown outcome; a read or a refusal does not (review A.13)', async () => {
  const api = new Api(
    async (url, init) =>
      url.endsWith('setup')
        ? new Response('{}', {headers: {'X-CSRFToken': 't'}})
        : stall(init!.signal!),
    '',
    20
  );
  await assert.rejects(api.get('me'), {code: 'offline', unknown: false});
  await assert.rejects(api.post('log', {}), {code: 'offline', unknown: true});
  const down = new Api(async () => {
    throw new TypeError('no network');
  });
  await assert.rejects(down.post('log', {}), {unknown: false});
});

/**
 * Make a body that sends its bytes in parts, then waits for ever if `hang`.
 *
 * @param n - The number of parts of 10 bytes.
 * @param hang - True to send no end.
 * @returns The body.
 */
const body = (n: number, hang = false) =>
  new ReadableStream({
    start: c => {
      for (let i = 0; i < n; i++) c.enqueue(new Uint8Array(10));
      if (!hang) c.close();
    },
  });

test('a download stops past its size, or when no bytes come in time; errors keep their codes (review A.7, C.1.4)', async () => {
  const ok = new Api(async () => new Response(body(3)), '', 50);
  assert.equal((await ok.download('x', () => {}, 30)).length, 30);
  await assert.rejects(
    ok.download('x', () => {}, 29),
    {code: 'too_large'}
  );
  await assert.rejects(
    new Api(async () => new Response(body(1, true)), '', 30).download('x'),
    {code: 'offline'}
  );
  await assert.rejects(
    new Api(
      async () => new Response('{"error":"device_revoked"}', {status: 403}),
      '',
      50
    ).download('x'),
    {code: 'device_revoked'}
  );
  await assert.rejects(
    new Api(async () => new Response('', {status: 404}), '', 50).download('x'),
    {code: 'not_found'}
  );
});

test('a download that breaks continues from the next byte (review C.4)', async () => {
  const asked: Array<string | null> = [];
  let n = 0;
  const api = new Api(
    async (url, init) => {
      assert.equal(url, '/api/v1/x');
      const range = new Headers(init?.headers).get('Range');
      asked.push(range);
      // The first try stops after 20 bytes. Then the rest comes with 206.
      if (n++ === 0) return new Response(body(2, true));
      return new Response(body(1), {
        status: 206,
        headers: {'Content-Range': 'bytes 20-29/30'},
      });
    },
    '',
    30
  );
  assert.equal((await api.download('x')).length, 30);
  assert.deepEqual(asked, [null, 'bytes=20-']);
  // A server that sends the full file again: the parts start again.
  let m = 0;
  const full = new Api(
    async () => new Response(m++ === 0 ? body(2, true) : body(3)),
    '',
    30
  );
  assert.equal((await full.download('x')).length, 30);
});
