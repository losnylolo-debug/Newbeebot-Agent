package ai.cowagent.app

import android.content.Context
import android.content.res.AssetManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import org.json.JSONObject
import org.vosk.Model
import org.vosk.Recognizer
import java.io.File
import java.io.FileOutputStream
import kotlin.math.sqrt

/**
 * Speech to text that needs no recognizer from the phone.
 *
 * Many Chinese ROMs ship no speech recognition engine at all, so [SpeechCapture] (the system
 * recognizer) can fail before a single word is heard. This one is Vosk (Kaldi) driven by a small
 * Chinese model that rides inside the APK's assets: the model is copied into the app's files
 * directory once, then every listening pass is offline and answers on the phone itself.
 *
 * Two entries, mirroring [SpeechCapture]:
 * - [listen] answers a JS promise with `{text}` and rejects with the same small error codes;
 * - [listenBlocking] answers the embedded kernel's voice tool with a JSON string.
 */
object OfflineSpeech {
  private const val ASSET_DIR = "vosk-model-cn"
  private const val MARKER = ".copied"
  private const val SAMPLE_RATE = 16000
  private const val CHUNK_MS = 100
  private const val CHUNK_SAMPLES = SAMPLE_RATE * CHUNK_MS / 1000
  /** Longest single pass; a tap that runs this long ends with whatever it heard. */
  private const val MAX_PASS_MS = 20_000
  /** No speech at all for this long: give up instead of listening to silence. */
  private const val NO_SPEECH_MS = 5_000
  /** Silence after speech that ends the pass, the way a dictation engine closes a sentence. */
  private const val END_SILENCE_MS = 900
  private const val MIN_SPEECH_MS = 300
  /** RMS of the 16-bit samples above which a chunk counts as speech. */
  private const val VOICE_RMS = 550.0

  private val lock = Any()
  @Volatile private var model: Model? = null
  @Volatile private var loading: Thread? = null
  @Volatile private var failure: String? = null
  @Volatile private var packing = false

  /** True when a pass can start immediately: the model is already unpacked and loaded. */
  fun ready(): Boolean = model != null

  /** True while the model is still being copied out of the APK or loaded. */
  fun busy(): Boolean = loading?.isAlive == true || packing

  /**
   * Starts copying and loading the model in the background so the first tap on the mic does not
   * pay for it. Safe to call any number of times, from any thread.
   */
  fun warmUp(context: Context) {
    val app = context.applicationContext
    synchronized(lock) {
      if (model != null || loading?.isAlive == true) return
      loading = Thread({ runCatching { load(app) } }, "vosk-warmup").apply { isDaemon = true }
      loading?.start()
    }
  }

  /** The loaded model, waiting for the warm-up to finish if it is still running. */
  private fun awaitModel(context: Context, waitMs: Long): Model? {
    model?.let { return it }
    val thread = loading
    if (thread != null && thread.isAlive) {
      thread.join(waitMs)
      model?.let { return it }
    }
    if (model == null && failure == null) {
      synchronized(lock) {
        if (model == null && loading?.isAlive != true) {
          load(context.applicationContext)
        }
      }
    }
    return model
  }

  /** Copies the asset model into files/ once, then opens it. */
  private fun load(context: Context): Model? {
    synchronized(lock) {
      model?.let { return it }
      val dir = File(context.filesDir, ASSET_DIR)
      if (!File(dir, MARKER).exists()) {
        packing = true
        try {
          dir.deleteRecursively()
          copyAssets(context.assets, ASSET_DIR, dir)
          File(dir, MARKER).writeText("ok")
        } catch (e: Exception) {
          failure = "The offline speech model could not be unpacked: ${e.message ?: e.javaClass.simpleName}"
          android.util.Log.e("OfflineSpeech", "unpack failed", e)
          return null
        } finally {
          packing = false
        }
      }
      return try {
        val m = Model(dir.absolutePath)
        model = m
        m
      } catch (e: Throwable) {
        failure = "The offline speech model could not be loaded: ${e.message ?: e.javaClass.simpleName}"
        android.util.Log.e("OfflineSpeech", "model load failed", e)
        null
      }
    }
  }

  /** Asset folders are walked by hand: list() answers an empty array for a plain file. */
  private fun copyAssets(assets: AssetManager, path: String, into: File) {
    val children = assets.list(path) ?: return
    if (children.isEmpty()) {
      into.parentFile?.mkdirs()
      assets.open(path).use { input ->
        FileOutputStream(into).use { output -> input.copyTo(output, 1 shl 16) }
      }
      return
    }
    into.mkdirs()
    for (name in children) copyAssets(assets, "$path/$name", File(into, name))
  }

  /**
   * One listening pass for the JS mic button: resolves `{text}` when something was heard and
   * rejects with the codes [SpeechCapture] uses (no_speech_engine, permission_denied, no_match,
   * timeout, failed) so a composer shows the same message whichever engine answered.
   */
  fun listen(context: Context, promise: Promise) {
    if (!SpeechCapture.micGranted(context)) {
      promise.reject("permission_denied", "Microphone access is needed to listen; allow it in the app's permissions.")
      return
    }
    val app = context.applicationContext
    Thread({
      val m = awaitModel(app, 30_000)
      if (m == null) {
        fail(promise, "failed", failure ?: "The offline speech model is not ready yet.")
        return@Thread
      }
      val heard = try {
        transcribe(app, m)
      } catch (e: Throwable) {
        android.util.Log.e("OfflineSpeech", "pass failed", e)
        fail(promise, "failed", e.message ?: "Listening failed.")
        return@Thread
      }
      if (heard.isBlank()) {
        fail(promise, "no_match", "Nothing was understood; tap the mic and speak again.")
      } else {
        val map = Arguments.createMap()
        map.putString("text", heard)
        promise.resolve(map)
      }
    }, "vosk-listen").start()
  }

  /** Waits for the model and then opens the microphone: the JS path with no promise to answer. */
  fun listenBlocking(context: Context, timeoutMs: Long): String {
    val app = context.applicationContext
    if (!SpeechCapture.micGranted(app)) {
      return JSONObject().put("error", "permission_denied")
        .put("message", "Microphone access is needed to listen; allow it in the app's permissions.").toString()
    }
    val m = awaitModel(app, if (timeoutMs > 0) minOf(timeoutMs, 30_000) else 30_000)
      ?: return JSONObject().put("error", "failed")
        .put("message", failure ?: "The offline speech model is not ready yet.").toString()
    return try {
      val heard = transcribe(app, m)
      if (heard.isBlank()) {
        JSONObject().put("error", "no_match")
          .put("message", "Nothing was understood; try listening again.").toString()
      } else {
        JSONObject().put("text", heard).toString()
      }
    } catch (e: Throwable) {
      JSONObject().put("error", "failed")
        .put("message", e.message ?: "Listening failed.").toString()
    }
  }

  /**
   * Records from the microphone in 100 ms chunks and feeds each one to Vosk. Ends on the first
   * silence after a sentence, when the phone has been quiet for [NO_SPEECH_MS], or at
   * [MAX_PASS_MS]; answers the recognized text (possibly empty, which the caller reports).
   */
  private fun transcribe(context: Context, m: Model): String {
    val min = AudioRecord.getMinBufferSize(
      SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
    ).coerceAtLeast(CHUNK_SAMPLES * 2 * 4)
    val recorder = AudioRecord(
      MediaRecorder.AudioSource.VOICE_RECOGNITION,
      SAMPLE_RATE,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
      min
    )
    if (recorder.state != AudioRecord.STATE_INITIALIZED) {
      runCatching { recorder.release() }
      throw IllegalStateException("The microphone could not be opened.")
    }
    val recognizer = Recognizer(m, SAMPLE_RATE.toFloat())
    val buffer = ShortArray(CHUNK_SAMPLES)
    var elapsed = 0
    var speechMs = 0
    var silenceMs = 0
    try {
      recorder.startRecording()
      while (elapsed < MAX_PASS_MS) {
        val read = recorder.read(buffer, 0, CHUNK_SAMPLES)
        if (read <= 0) break
        recognizer.acceptWaveForm(buffer, read)
        elapsed += CHUNK_MS
        if (rms(buffer, read) > VOICE_RMS) {
          speechMs += CHUNK_MS
          silenceMs = 0
        } else {
          silenceMs += CHUNK_MS
        }
        if (speechMs >= MIN_SPEECH_MS && silenceMs >= END_SILENCE_MS) break
        if (speechMs == 0 && elapsed >= NO_SPEECH_MS) break
      }
    } finally {
      runCatching { recorder.stop() }
      runCatching { recorder.release() }
    }
    val json = recognizer.finalResult
    runCatching { recognizer.close() }
    return JSONObject(json).optString("text", "").trim()
  }

  private fun rms(samples: ShortArray, count: Int): Double {
    if (count <= 0) return 0.0
    var sum = 0.0
    for (i in 0 until count) {
      val v = samples[i].toDouble()
      sum += v * v
    }
    return sqrt(sum / count)
  }

  private fun fail(promise: Promise, code: String, message: String) {
    promise.reject(code, message)
  }
}
