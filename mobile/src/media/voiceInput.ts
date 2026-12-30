import {deviceModule} from './cowNative';
import {holdBackground} from './backgroundHold';

/** What one listening pass heard, or the reason it heard nothing. */
export interface SpeechResult {
  text: string;
  /** A short machine-readable reason, only when [SpeechResult.text] is empty. */
  error?: 'no_engine' | 'permission_denied' | 'no_match' | 'timeout' | 'busy' | 'network' | 'failed';
  message?: string;
}

interface CowVoiceModule {
  /**
   * One on-device listening pass. The native side answers through the callback: an error code
   * and message, or the recognized text.
   */
  listenSpeech?(language: string, preferOffline: boolean, callback: (error: string | null, message: string | null, result: {text: string}) => void): void;
}

const native = deviceModule<CowVoiceModule>();

/** Whether this device can do on-device speech to text at all (Android with the module). */
export function speechAvailable(): boolean {
  return typeof native?.listenSpeech === 'function';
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
export function listenOnce(options: {language?: string; preferOffline?: boolean} = {}): Promise<SpeechResult> {
  return new Promise((resolve) => {
    if (!speechAvailable()) {
      resolve({text: '', error: 'no_engine', message: 'This device has no on-device speech recognition.'});
      return;
    }
    const release = holdBackground();
    let settled = false;
    const done = (result: SpeechResult) => {
      if (settled) return;
      settled = true;
      release();
      resolve(result);
    };
    // The native pass always answers within its own timeout; this only guards a lost callback.
    const guard = setTimeout(() => done({text: '', error: 'failed', message: 'Listening did not answer in time.'}), 20_000);
    try {
      native!.listenSpeech!(options.language ?? 'zh-CN', options.preferOffline ?? false, (error, message, result) => {
        clearTimeout(guard);
        if (error) {
          done({text: '', error: REASONS[error] ?? 'failed', message: message || error});
        } else {
          done({text: result?.text?.trim() ?? ''});
        }
      });
    } catch (e) {
      clearTimeout(guard);
      done({text: '', error: 'failed', message: e instanceof Error ? e.message : String(e)});
    }
  });
}