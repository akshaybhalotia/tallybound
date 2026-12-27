// The worker that stretches a password with Argon2id (review C.4.7). The
// engine starts it for one stretch and then stops it. Thus its 256 MiB of
// memory goes back to the device at once.

import sodium, {ready} from 'libsodium-wrappers-sumo';
import {workerScope} from './workerscope.ts';

const page = workerScope();

page.addEventListener('message', async ({data}) => {
  try {
    await ready;
    const key = sodium.crypto_pwhash(
      32,
      data.password,
      data.salt,
      data.opslimit,
      data.memlimit,
      sodium.crypto_pwhash_ALG_ARGON2ID13
    );
    page.postMessage({key}, []);
  } catch (e) {
    page.postMessage({error: e instanceof Error ? e.message : String(e)}, []);
  }
});
