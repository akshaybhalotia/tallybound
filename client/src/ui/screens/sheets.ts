// The sheets that more than one screen opens: "Confirm it's you" (D6) and the
// sign-out.
import {html, nothing, type TemplateResult} from 'lit';
import type {App} from '../app.ts';
import {
  call,
  deviceWord,
  error,
  screenState,
  sentence,
  showToggle,
} from '../util.ts';
import type {Result} from '../../tallybound.ts';
import {passkeysWork, usePasskey} from '../passkey.ts';
import {forget} from '../push.ts';
import * as readers from '../../check.ts';

/**
 * The state of "Confirm it's you" while it is open: if it checks, the error,
 * and if the password shows.
 */
type Reauth = {busy?: boolean; error?: string; show?: boolean};
const state = screenState<{reauth?: Reauth}>(() => ({}));

/**
 * Show the "Confirm it's you" sheet before a sensitive action.
 *
 * The user gives the password (or uses a passkey), then the action runs again.
 * The app asks again only after 5 minutes.
 *
 * @param app - The app.
 * @param reason - The text that tells why the app asks for the password.
 * @param then - The action to run after the confirmation.
 * @returns The sheet.
 */
export function confirmItsYou(
  app: App,
  reason: string,
  then: () => unknown
): TemplateResult {
  const s = state(app);
  const v = (s.reauth ??= {});
  /**
   * Do a check, then close the sheet and run the action.
   *
   * If the check fails, the sheet shows the error.
   *
   * @param check - The check of the password or the passkey.
   */
  const confirm = async (check: () => Promise<unknown>) => {
    v.busy = true;
    v.error = '';
    app.requestUpdate();
    try {
      await check();
      s.reauth = undefined;
      app.closeSheet();
      await then();
    } catch (err) {
      v.error = sentence(err);
    } finally {
      v.busy = false;
      app.requestUpdate();
    }
  };
  /**
   * Confirm with the password in the form.
   *
   * @param e - The submit event.
   * @throws Malformed if the form has no password.
   */
  const submit = (e: SubmitEvent) => {
    e.preventDefault();
    const password = readers.str(
      new FormData(readers.elementOf(e.target, HTMLFormElement)).get(
        'password'
      ),
      'password'
    );
    void confirm(() => call('reauth', password));
  };
  /**
   * Confirm with a passkey.
   *
   * @returns A promise that resolves after the confirmation ends.
   */
  const passkey = () =>
    confirm(async () =>
      call(
        'reauthWithPasskey',
        await usePasskey(await call('passkeyOptions', 'reauth'))
      )
    );
  return html`<h2 class="title small">Confirm that it is you</h2>
    <p class="dim">${reason}</p>
    <form @submit=${submit} novalidate>
      <div class="group"><label class="field"><span>Password</span><span class="line"><input name="password" type=${v.show ? 'text' : 'password'} autocomplete="current-password" required autofocus>
        ${showToggle(v, app)}</span></label></div>
      ${error(v.error ?? '')}
      <div class="actions"><button type="button" class="pill quiet" @click=${() => app.closeSheet()}>Cancel</button><button class="pill" ?disabled=${v.busy}>Confirm</button></div>
      ${passkeysWork() ? html`<p class="centre"><button type="button" class="link" ?disabled=${v.busy} @click=${passkey}>Use a passkey instead</button></p>` : nothing}
    </form>`;
}

/**
 * Sign out of this device.
 *
 * The sign-out first sends the changes that wait. If the app cannot send a
 * change, it asks before it erases the change.
 *
 * @param app - The app.
 */
export async function signOut(app: App): Promise<void> {
  app.view.signingOut = true;
  await app.run(async () => {
    const unsent = await call('signOut');
    if (unsent.length) app.openSheet(() => unsentSheet(app, unsent));
    else {
      await forget().catch(() => {});
      app.go('/', true);
    }
  });
}

/**
 * Show the sheet that asks before the sign-out erases the changes that did not
 * sync.
 *
 * @param app - The app.
 * @param all - The changes that did not sync, and the device sign-outs that
 *   did not finish.
 * @returns The sheet.
 */
function unsentSheet(app: App, all: Result<'signOut'>): TemplateResult {
  // The device sign-outs that did not finish come apart (review B.1.7).
  const devices = all.filter(u => u.entity_type === 'device');
  const unsent = all.filter(u => u.entity_type !== 'device');
  const names = new Map(
    app.workspaces.map(w => [
      w.id,
      w.name ?? (w.kind === 'personal' ? 'Personal' : 'a household'),
    ])
  );
  const where = [
    ...new Set(unsent.map(u => names.get(u.workspace_id) ?? 'a workspace')),
  ];
  /**
   * Sign out, and erase the changes that did not sync.
   *
   * @returns True if the action worked, as `App.run` tells.
   */
  const erase = () =>
    app.run(async () => {
      await call('signOut', true);
      await forget().catch(() => {});
      app.closeSheet();
      app.go('/', true);
    });
  const one = unsent.length === 1;
  const dev = deviceWord();
  const title = unsent.length
    ? one
      ? '1 change is not synced yet'
      : `${unsent.length} changes are not synced yet`
    : devices.length === 1
      ? 'The sign-out of 1 device did not finish'
      : `The sign-out of ${devices.length} devices did not finish`;
  return html`<h2 class="title small">${title}</h2>
    ${
      unsent.length
        ? html`<p>${one ? 'It is' : 'They are'} only on this ${dev}, in ${where.join(' and ')}. If you sign out now, Tallybound erases ${one ? 'it' : 'them'}.</p>
    <p class="dim">Go back online, and ${one ? 'it will' : 'they will'} sync on ${one ? 'its' : 'their'} own. Then sign out.</p>`
        : nothing
    }
    ${
      devices.length
        ? html`<p>Only this ${dev} can finish ${devices.length === 1 ? 'the sign-out of 1 other device' : `the sign-out of ${devices.length} other devices`}. To finish, go to Devices and select Finish. Then sign out.</p>`
        : nothing
    }
    ${error(app.error)}
    <div class="actions"><button class="pill danger" @click=${erase}>${unsent.length ? `Sign out and erase ${one ? 'it' : 'them'}` : 'Sign out now'}</button><button class="pill" @click=${() => app.closeSheet()}>Stay signed in</button></div>
    ${nothing}`;
}
