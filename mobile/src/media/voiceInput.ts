import {PermissionsAndroid, Platform} from 'react-native';
import {deviceModule} from './cowNative';
import {holdBackground} from './backgroundHold';
import {readJSON, writeJSON} from '../storage/kv';

/** What one listening pass heard, or the reason it heard nothing. */
export interface SpeechResult {
  text: string;
  /** A short machine-readable reason, only when [SpeechResult.text] is empty. */
  error?: 'no_engine' | 'permission_denied' | 'no_match' | 'timeout' | 'busy' | 'network' | 'failed';
  message?: string;
}

interface CowVoiceModule {
  /**
   * One on-device listening pass, answered as a promise: `{text}` when something was heard,
   * or a rejection whose `code` is one of the REASONS keys below.
   */
  listenSpeech?(language: string, silent: boolean): Promise<{text: string}>;
}

const native = deviceModule<CowVoiceModule>();

/** Whether this device can do on-device speech to text at all (Android with the module). */
export function speechAvailable(): boolean {
  return typeof native?.listenSpeech === 'function';
}

/**
 * False once a pass has shown this phone has no speech engine that answers. Saved, so a phone
 * with no engine is not asked again after a restart: a tap on the mic goes straight to
 * hold-to-talk (server recognition) instead of failing once more first. The verdict is kept
 * for a week only, so installing a speech engine later brings the on-device path back.
 *
 * The key changed with 2.7.13: the app now carries its own offline engine (OfflineSpeech), so
 * a verdict remembered against the old build — which only had the system recognizer — must not
 * keep the microphone off it for a week.
 */
const ENGINE_KEY = 'speech.engine_broken_at.v2';
const ENGINE_RETRY_MS = 7 * 24 * 60 * 60 * 1000;

let engineUsable = true;
let engineLoaded = false;

/** Reads the remembered verdict once, before the first dictation of the run. */
export async function loadSpeechEngine(): Promise<void> {
  if (engineLoaded) {
    return;
  }
  engineLoaded = true;
  const brokenAt = await readJSON<number>(ENGINE_KEY, 0);
  if (brokenAt) {
    engineUsable = Date.now() - brokenAt > ENGINE_RETRY_MS;
  }
}

/** Whether a dictation pass is still worth trying on the phone's own engine. */
export function speechEngineUsable(): boolean {
  return engineUsable;
}

/** Remembers that this phone's own engine does not answer, so the next tap skips it. */
function rememberEngineBroken(): void {
  engineUsable = false;
  writeJSON(ENGINE_KEY, Date.now()).catch(() => undefined);
}

const REASONS: Record<string, SpeechResult['error']> = {
  audio_error: 'failed',
  client_error: 'failed',
  permission_denied: 'permission_denied',
  network_error: 'network',
  network_timeout: 'network',
  no_match: 'no_match',
  busy: 'busy',
  server_error: 'failed',
  timeout: 'timeout',
  no_speech_engine: 'no_engine',
  failed: 'failed',
};

/**
 * One listening pass: resolves with what was heard, or with the reason it heard nothing — it
 * never rejects, so a composer can show the reason without a catch. The pass holds the app's
 * background work so the mic is not cut off when the user leaves the app mid-sentence.
 *
 * `language` defaults to Simplified Chinese; `preferOffline` asks the engine to stay off the
 * network when it can. Returns empty text when the device has no recognizer, so a caller that
 * only checks `text` still works.
 */
export async function listenOnce(options: {language?: string; preferOffline?: boolean} = {}): Promise<SpeechResult> {
  if (!speechAvailable()) {
    rememberEngineBroken();
    return {text: '', error: 'no_engine', message: 'This device has no on-device speech recognition.'};
  }
  // The phone's recognizer reads the microphone from the app process, so ask for the
  // permission up front instead of letting the pass fail and sending the user to Settings.
  if (Platform.OS === 'android') {
    const granted = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
    if (granted !== PermissionsAndroid.RESULTS.GRANTED) {
      return {text: '', error: 'permission_denied', message: 'Microphone access was not granted.'};
    }
  }
  return new Promise((resolve) => {
    const release = holdBackground();
    let settled = false;
    const done = (result: SpeechResult) => {
      if (settled) return;
      settled = true;
      if (result.text) {
        engineUsable = true;
      } else if (
        result.error === 'no_engine' ||
        result.error === 'failed' ||
        result.error === 'busy' ||
        result.error === 'network'
      ) {
        rememberEngineBroken();
      }
      release();
      resolve(result);
    };
    // The native pass answers itself within its own timeout; this only guards a lost reply. The
    // first pass on a fresh install also copies the offline model out of the APK, hence the
    // generous window: the native side waits for that model before it opens the microphone.
    const guard = setTimeout(() => done({text: '', error: 'failed', message: 'Listening did not answer in time.'}), 60_000);
    native!
      .listenSpeech!(options.language ?? 'zh-CN', options.preferOffline ?? false)
      .then(result => {
        clearTimeout(guard);
        done({text: result?.text?.trim() ?? ''});
      })
      .catch((e: unknown) => {
        clearTimeout(guard);
        const err = (e ?? {}) as {code?: unknown; message?: unknown};
        const code = typeof err.code === 'string' ? err.code : 'failed';
        done({text: '', error: REASONS[code] ?? 'failed', message: typeof err.message === 'string' && err.message ? err.message : code});
      });
  });
}