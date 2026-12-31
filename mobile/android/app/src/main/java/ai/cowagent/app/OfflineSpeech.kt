package ai.cowagent.app

import android.content.Context
import android.content.res.AssetManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineRecognizer
import com.k2fsa.sherpa.onnx.OnlineRecognizerConfig
import com.k2fsa.sherpa.onnx.OnlineZipformer2CtcModelConfig
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import kotlin.math.sqrt

/**
 * Speech to text that needs no recognizer from the phone.
 *
 * Many Chinese ROMs ship no speech recognition engine at all, so [SpeechCapture] (the system
 * recognizer) can fail before a single word is heard. This one is sherpa-onnx (ONNX Runtime)
 * driving a streaming Zipformer CTC Chinese model that rides inside the APK's assets: the model
 * files (about 25 MB) are copied into the app's files directory once, then every listening pass
 * runs on the phone itself, offline, with no JNA and no runtime download.
 *
 * Two entries, mirroring [SpeechCapture]:
 * - [listen] answers a JS promise with `{text}` and rejects with the same small error codes;
 * - [listenBlocking] answers the embedded kernel's voice tool with a JSON string.
 */
object OfflineSpeech {
  private const val ASSET_DIR = "sherpa-asr"
  private const val MODEL_FILE = "model.int8.onnx"
  private const val TOKENS_FILE = "tokens.txt"
  private const val MARKER = ".copied"
  private const val SAMPLE_RATE = 16000
  private const val CHUNK_MS = 100
  private const val CHUNK_SAMPLES = SAMPLE_RATE * CHUNK_MS / 1000
  /** Longest single pass; a tap that runs this long ends with whatever it heard. */
  private const val MAX_PASS_MS = 20_000
  /** No speech at all for this long: give up instead of listening to silence. */
  private const val NO_SPEECH_MS = 6_000
  /** Silence after speech that ends the pass, the way a dictation engine closes a sentence. */
  private const val END_SILENCE_MS = 900
  private const val MIN_SPEECH_MS = 250
  /** RMS of the 16-bit samples above which a chunk counts as speech. */
  private const val VOICE_RMS = 350.0
  private const val NUM_THREADS = 2

  private val lock = Any()
  @Volatile private var recognizer: OnlineRecognizer? = null
  @Volatile private var loading: Thread? = null
  @Volatile private var failure: String? = null
  @Volatile private var packing = false

  /** True when a pass can start immediately: the model is already unpacked and loaded. */
  fun ready(): Boolean = recognizer != null

  /** True while the model is still being copied out of the APK or loaded. */
  fun busy(): Boolean = loading?.isAlive == true || packing

  /**
   * Starts copying and loading the model in the background so the first tap on the mic does not
   * pay for it. Safe to call any number of times, from any thread.
   */
  fun warmUp(context: Context) {
    val app = context.applicationContext
    synchronized(lock) {
      if (recognizer != null || loading?.isAlive == true) return
      loading = Thread({ runCatching { load(app) } }, "sherpa-warmup").apply { isDaemon = true }
      loading?.start()
    }
  }

  /** The loaded recognizer, waiting for the warm-up to finish if it is still running. */
  private fun awaitRecognizer(context: Context, waitMs: Long): OnlineRecognizer? {
    recognizer?.let { return it }
    val thread = loading
    if (thread != null && thread.isAlive) {
      thread.join(waitMs)
      recognizer?.let { return it }
    }
    if (recognizer == null) {
      synchronized(lock) {
        if (recognizer == null && loading?.isAlive != true) {
          load(context.applicationContext)
        }
      }
    }
    return recognizer
  }

  /** Copies the asset model into files/ once, then opens it. */
  private fun load(context: Context): OnlineRecognizer? {
    synchronized(lock) {
      recognizer?.let { return it }
      val dir = File(context.filesDir, ASSET_DIR)
      if (!File(dir, MARKER).exists() || !File(dir, MODEL_FILE).exists()) {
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
        val config = OnlineRecognizerConfig(
          featConfig = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 80),
          modelConfig = OnlineModelConfig(
            zipformer2Ctc = OnlineZipformer2CtcModelConfig(model = File(dir, MODEL_FILE).absolutePath),
            tokens = File(dir, TOKENS_FILE).absolutePath,
            numThreads = NUM_THREADS,
            provider = "cpu",
          ),
          decodingMethod = "greedy_search",
        )
        val r = OnlineRecognizer(assetManager = null, config = config)
        recognizer = r
        failure = null
        r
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
      val rec = awaitRecognizer(app, 45_000)
      if (rec == null) {
        fail(promise, "failed", failure ?: "The offline speech model is not ready yet.")
        return@Thread
      }
      val heard = try {
        transcribe(app, rec)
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
    }, "sherpa-listen").start()
  }

  /** Waits for the model and then opens the microphone: the JS path with no promise to answer. */
  fun listenBlocking(context: Context, timeoutMs: Long): String {
    val app = context.applicationContext
    if (!SpeechCapture.micGranted(app)) {
      return JSONObject().put("error", "permission_denied")
        .put("message", "Microphone access is needed to listen; allow it in the app's permissions.").toString()
    }
    val rec = awaitRecognizer(app, if (timeoutMs > 0) minOf(timeoutMs, 45_000) else 45_000)
      ?: return JSONObject().put("error", "failed")
        .put("message", failure ?: "The offline speech model is not ready yet.").toString()
    return try {
      val heard = transcribe(app, rec)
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
   * Records from the microphone in 100 ms chunks, feeds each one to sherpa-onnx's streaming
   * recognizer and decodes as it goes. Ends on the first silence after a sentence, when the phone
   * has been quiet for [NO_SPEECH_MS], or at [MAX_PASS_MS]; answers the recognized text (possibly
   * empty, which the caller reports).
   */
  private fun transcribe(context: Context, rec: OnlineRecognizer): String {
    val min = AudioRecord.getMinBufferSize(
      SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
    ).coerceAtLeast(CHUNK_SAMPLES * 2 * 4)
    val recorder = openRecorder(min) ?: throw IllegalStateException("The microphone could not be opened.")
    val stream = rec.createStream()
    val chunk = ShortArray(CHUNK_SAMPLES)
    val floats = FloatArray(CHUNK_SAMPLES)
    var elapsed = 0
    var speechMs = 0
    var silenceMs = 0
    try {
      recorder.startRecording()
      while (elapsed < MAX_PASS_MS) {
        val read = recorder.read(chunk, 0, CHUNK_SAMPLES)
        if (read <= 0) break
        for (i in 0 until read) floats[i] = chunk[i] / 32768.0f
        stream.acceptWaveform(floats.copyOf(read), SAMPLE_RATE)
        while (rec.isReady(stream)) rec.decode(stream)
        elapsed += CHUNK_MS
        if (rms(chunk, read) > VOICE_RMS) {
          speechMs += CHUNK_MS
          silenceMs = 0
        } else {
          silenceMs += CHUNK_MS
        }
        if (speechMs >= MIN_SPEECH_MS && silenceMs >= END_SILENCE_MS) break
        if (speechMs == 0 && elapsed >= NO_SPEECH_MS) break
      }
      stream.inputFinished()
      while (rec.isReady(stream)) rec.decode(stream)
      return rec.getResult(stream).text.trim()
    } finally {
      runCatching { stream.release() }
      runCatching { recorder.stop() }
      runCatching { recorder.release() }
    }
  }

  /**
   * Opens the microphone with the source that works: voice recognition first, plain capture and
   * the default source after it, since some ROMs refuse the first one.
   */
  private fun openRecorder(bufferSize: Int): AudioRecord? {
    val sources = intArrayOf(
      MediaRecorder.AudioSource.VOICE_RECOGNITION,
      MediaRecorder.AudioSource.MIC,
      MediaRecorder.AudioSource.DEFAULT,
    )
    for (source in sources) {
      val recorder = try {
        AudioRecord(
          source,
          SAMPLE_RATE,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
          bufferSize
        )
      } catch (e: Throwable) {
        android.util.Log.w("OfflineSpeech", "AudioRecord source $source refused: ${e.message}")
        null
      }
      if (recorder == null) continue
      if (recorder.state == AudioRecord.STATE_INITIALIZED) return recorder
      runCatching { recorder.release() }
    }
    return null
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
