package ai.cowagent.app

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The phone's own speech to text, one listen at a time, so a spoken message becomes composer
 * text without a server round trip. Which engine answers is the phone's choice (Google speech
 * services, a vendor engine or another installed recognizer); nothing is sent anywhere by this
 * code beyond what that engine itself does.
 *
 * Two entries over one listening pass:
 * - [listen] serves the JS side through [CowDeviceModule.listenSpeech]'s promise;
 * - [listenBlocking] serves the embedded kernel (a phone tool calling in from Python), waiting
 *   on the calling thread and answering with a small JSON string.
 *
 * RECORD_AUDIO is asked for before the first pass; without it a pass rejects with
 * permission_denied rather than listening in silence.
 */
class SpeechCapture(
  private val context: ReactApplicationContext,
  private val promise: Promise,
) {
  private val latch = CountDownLatch(1)

  @Volatile private var finished = false
  @Volatile private var answered = false
  @Volatile private var recognizer: SpeechRecognizer? = null

  /**
   * The engine to hand the pass to when the phone's own recognizer is missing or fails: on the
   * phones this app is made for that is usually the case, and [OfflineSpeech] then listens
   * itself, offline, without the promise ever being answered here.
   */
  var fallback: (() -> Unit)? = null

  /** One listening pass; the answer arrives within LISTEN_TIMEOUT_MS. */
  fun listen(language: String, preferOffline: Boolean) {
    if (!SpeechRecognizer.isRecognitionAvailable(context)) {
      fail("no_speech_engine", "This phone has no speech recognition engine installed.")
      return
    }
    if (!micGranted(context)) {
      fail("permission_denied", "Microphone access is needed to listen; allow it in the app's permissions.")
      return
    }
    main {
      val r = SpeechRecognizer.createSpeechRecognizer(context) ?: run {
        fail("failed", "The speech recognizer could not start.")
        return@main
      }
      recognizer = r
      r.setRecognitionListener(object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) = Unit
        override fun onBeginningOfSpeech() = Unit
        override fun onRmsChanged(rmsdB: Float) = Unit
        override fun onBufferReceived(buffer: ByteArray?) = Unit
        override fun onEndOfSpeech() = Unit
        override fun onError(error: Int) = fail(Companion.errorCode(error), Companion.errorMessage(error))
        override fun onResults(results: Bundle?) {
          val heard = results
            ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
            ?.firstOrNull()?.trim().orEmpty()
          success(heard)
        }
        override fun onPartialResults(partialResults: Bundle?) = Unit
        override fun onEvent(eventType: Int, params: Bundle?) = Unit
      })
      r.startListening(Companion.request(context, language, preferOffline))
    }
    // A pass that never answers ends here rather than leaving the mic claimed. The
    // watchdog posts ahead instead of waiting: the recognizer answers on the main
    // thread, so blocking it would hold back the very callbacks being waited for.
    main {
      Handler(Looper.getMainLooper()).postDelayed({
        if (!answered) {
          fail("timeout", "Nothing was heard in time; tap the mic and speak again.")
        }
      }, LISTEN_TIMEOUT_MS)
    }
  }

  private fun success(heard: String) {
    if (heard.isBlank()) {
      fail("no_match", "Nothing was understood; speak a little closer.")
      return
    }
    finish()
    if (!answered) {
      answered = true
      val map = Arguments.createMap()
      map.putString("text", heard)
      main { promise.resolve(map) }
    }
  }

  private fun fail(code: String, message: String) {
    val next = fallback
    // A phone without a recognizer, one whose engine errors, or one that came back empty is
    // handed to the offline engine instead of being left with nothing. A missing microphone
    // permission is the one failure the fallback could not fix either.
    if (next != null && code != "permission_denied" && !answered) {
      fallback = null
      answered = true
      finish()
      next()
      return
    }
    finish()
    if (!answered) {
      answered = true
      main { promise.reject(code, message) }
    }
  }

  /** Hands the outcome over once and releases the recognizer. */
  private fun finish() {
    if (!finished) {
      finished = true
      latch.countDown()
      val r = recognizer
      recognizer = null
      main {
        runCatching { r?.cancel() }
        runCatching { r?.destroy() }
      }
    }
  }

  private fun main(block: () -> Unit) = Handler(Looper.getMainLooper()).post(block)

  companion object {
    private const val LISTEN_TIMEOUT_MS = 15_000L

    /** The application context, set once at module registration so static callers need none. */
    @Volatile private var app: Context? = null

    internal fun setContext(context: Context) {
      app = context.applicationContext
    }

    /** Whether the app may hold the microphone right now. */
    internal fun micGranted(context: Context) =
      Build.VERSION.SDK_INT < Build.VERSION_CODES.M ||
        ContextCompat.checkSelfPermission(context, android.Manifest.permission.RECORD_AUDIO) ==
        PackageManager.PERMISSION_GRANTED

    /** The intent one pass listens with; [preferOffline] asks the engine to stay off the network. */
    internal fun request(context: Context, language: String, preferOffline: Boolean) =
      Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE, language.ifBlank { "zh-CN" })
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)
        putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
        if (preferOffline) putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
      }

    internal fun errorCode(error: Int) = when (error) {
      SpeechRecognizer.ERROR_AUDIO -> "audio_error"
      SpeechRecognizer.ERROR_CLIENT -> "client_error"
      SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "permission_denied"
      SpeechRecognizer.ERROR_NETWORK -> "network_error"
      SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "network_timeout"
      SpeechRecognizer.ERROR_NO_MATCH -> "no_match"
      SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "busy"
      SpeechRecognizer.ERROR_SERVER -> "server_error"
      SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "timeout"
      else -> "failed"
    }

    internal fun errorMessage(error: Int) = when (error) {
      SpeechRecognizer.ERROR_AUDIO -> "The microphone could not be read."
      SpeechRecognizer.ERROR_CLIENT -> "Listening was stopped before it heard anything."
      SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Microphone access is needed to listen."
      SpeechRecognizer.ERROR_NETWORK -> "The speech engine could not reach its service."
      SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "The speech engine timed out."
      SpeechRecognizer.ERROR_NO_MATCH -> "Nothing was understood; speak a little closer."
      SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "Another listening pass is running; try once more."
      SpeechRecognizer.ERROR_SERVER -> "The speech engine returned an error."
      SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "No speech was heard; tap the mic and speak again."
      else -> "Listening failed."
    }

    /**
     * The same pass for the embedded kernel: blocks the calling thread until the engine answers
     * or [timeoutMs] passes, and answers with `{"text": ...}` or `{"error", "message"}`. The
     * application context comes from [setContext], so a static caller passes no context.
     */
    @JvmStatic
    fun listenBlocking(language: String, timeoutMs: Long): String {
      val context = app ?: return JSONObject().put("error", "failed")
        .put("message", "The app is not ready to listen yet; try once more.").toString()
      if (!SpeechRecognizer.isRecognitionAvailable(context)) {
        // No system engine: the offline model in the APK listens instead.
        return OfflineSpeech.listenBlocking(context, timeoutMs)
      }
      if (!micGranted(context)) {
        return JSONObject().put("error", "permission_denied")
          .put("message", "Microphone access is needed to listen; allow it in the app's permissions.").toString()
      }
      val latch = CountDownLatch(1)
      val heard = arrayOf<String?>(null)
      val error = arrayOf<Int?>(null)
      Handler(Looper.getMainLooper()).post {
        val r = SpeechRecognizer.createSpeechRecognizer(context) ?: run {
          error[0] = SpeechRecognizer.ERROR_CLIENT
          latch.countDown()
          return@post
        }
        r.setRecognitionListener(object : RecognitionListener {
          override fun onReadyForSpeech(params: Bundle?) = Unit
          override fun onBeginningOfSpeech() = Unit
          override fun onRmsChanged(rmsdB: Float) = Unit
          override fun onBufferReceived(buffer: ByteArray?) = Unit
          override fun onEndOfSpeech() = Unit
          override fun onError(code: Int) {
            error[0] = code
            latch.countDown()
          }
          override fun onResults(results: Bundle?) {
            heard[0] = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
              ?.firstOrNull()?.trim().orEmpty()
            latch.countDown()
          }
          override fun onPartialResults(partialResults: Bundle?) = Unit
          override fun onEvent(eventType: Int, params: Bundle?) = Unit
        })
        r.startListening(request(context, language, false))
      }
      if (!latch.await(if (timeoutMs <= 0) LISTEN_TIMEOUT_MS else timeoutMs, TimeUnit.MILLISECONDS)) {
        return JSONObject().put("error", "timeout")
          .put("message", "Nothing was heard in time; try listening again.").toString()
      }
      val code = error[0]
      val text = heard[0]?.trim().orEmpty()
      return if (code != null) {
        if (code == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) {
          JSONObject().put("error", errorCode(code)).put("message", errorMessage(code)).toString()
        } else {
          OfflineSpeech.listenBlocking(context, timeoutMs)
        }
      } else if (text.isEmpty()) {
        OfflineSpeech.listenBlocking(context, timeoutMs)
      } else {
        JSONObject().put("text", text).toString()
      }
    }
  }
}
