import {deviceModule} from './cowNative';

/**
 * Work still under way when the app is left keeps it running a little longer: iOS gives
 * about half a minute and HarmonyOS a few minutes. Android starts a user-visible foreground
 * service with a partial CPU wake lock. The native hold is shared and ends only when every holder releases it.
 */

const native = deviceModule<{holdBackground?(): void; releaseBackground?(): void}>();

let holders = 0;

/** Returns the release; calling it again does nothing. */
export function holdBackground(): () => void {
  holders += 1;
  // Asked again even when held: the system may have ended an earlier hold that ran out.
  native?.holdBackground?.();
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    holders -= 1;
    if (holders === 0) {
      native?.releaseBackground?.();
    }
  };
}
