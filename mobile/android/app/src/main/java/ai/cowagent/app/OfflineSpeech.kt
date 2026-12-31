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
 * One pass is a recording and then a decode, the way OpenBot's transcription host does it:
 * 1. the microphone is opened first and the whole utterance is buffered as PCM (so a slow model
 *    load, or a first pass that still has to unpack it, never eats the beginning of a sentence);
 * 2. the buffer is trimmed to where sound actually is and padded with a little silence;
 * 3. the recognizer decodes the buffer in one go, and a result that is only a repeated
 *    character (an inference loop) is refused rather than typed into the composer.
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
  private const val NO_SPEECH_MS = 12_000
  /** Silence after speech that ends the recording, the way a dictation engine closes a sentence. */
  private const val END_SILENCE_MS = 900
  private const val MIN_SPEECH_MS = 250
  /** RMS of the 16-bit samples above which a chunk counts as speech. */
  private const val VOICE_RMS = 350.0
  /** RMS below which a chunk is treated as silence when trimming the ends of the clip. */
  private const val QUIET_RMS = 120.0
  /** Kept around the speech when trimming, so a soft consonant is not cut off. */
  private const val TRIM_PAD_MS = 200
  /** Trailing silence fed to the model after the clip, so the last token is flushed. */
  private const val TAIL_PAD_SAMPLES = SAMPLE_RATE / 2
  /** A run of one repeated character this long is an inference loop, not speech. */
  private const val REPEAT_RUN = 8
  private const val NUM_THREADS = 2

  private val lock = Any()
  @Volatile private var recognizer: OnlineRecognizer? = null
  @Volatile private var loading: Thread? = null
  @Volatile private var failure: String? = null
  @Volatile private var packing = false
  /** What the last pass did, one line: it ends up in the error message and in the diag file. */
  @Volatile private var lastPass: String = ""

  /** True when a pass can start immediately: the model is already unpacked and loaded. */
  fun ready(): Boolean = recognizer != null

  /** True while the model is still being copied out of the APK or loaded. */
  fun busy(): Boolean = loading?.isAlive == true || packing

  /** The last pass's one-line summary, or an empty string before the first pass. */
  fun diagnostics(): String = lastPass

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
      val started = System.currentTimeMillis()
      if (!File(dir, MARKER).exists() || !File(dir, MODEL_FILE).exists()) {
        packing = true
        try {
          dir.deleteRecursively()
          copyAssets(context.assets, ASSET_DIR, dir)
          File(dir, MARKER).writeText("ok")
        } catch (e: Exception) {
          failure = "离线语音模型解包失败：${e.message ?: e.javaClass.simpleName}"
          android.util.Log.e("OfflineSpeech", "unpack failed", e)
          return null
        } finally {
          packing = false
        }
      }
      val unpackedMs = System.currentTimeMillis() - started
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
        android.util.Log.i("OfflineSpeech", "model ready: unpack ${unpackedMs}ms, load ${System.currentTimeMillis() - started}ms")
        r
      } catch (e: Throwable) {
        failure = "离线语音模型加载失败：${e.message ?: e.javaClass.simpleName}"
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

  /** One recorded pass: the raw samples and what the energy gate saw while recording them. */
  private class Clip(
    val pcm: ShortArray,
    val count: Int,
    val speechMs: Int,
    val peakRms: Double,
    val source: String,
    val firstLoud: Int,
    val lastLoud: Int,
  )

  /**
   * One listening pass for the JS mic button: resolves `{text}` when something was heard and
   * rejects with the codes [SpeechCapture] uses (no_speech_engine, permission_denied, no_match,
   * timeout, failed) so a composer shows the same message whichever engine answered. The
   * rejection message carries what actually went wrong, so a phone that refuses can be told
   * apart from a phone that simply heard nothing.
   */
  fun listen(context: Context, promise: Promise) {
    if (!SpeechCapture.micGranted(context)) {
      promise.reject("permission_denied", "需要麦克风权限才能听写，请在系统设置里允许本应用使用麦克风。")
      return
    }
    val app = context.applicationContext
    Thread({
      val clip = try {
        record(app)
      } catch (e: Throwable) {
        android.util.Log.e("OfflineSpeech", "record failed", e)
        val why = e.message ?: e.javaClass.simpleName
        lastPass = "record failed: $why"
        fail(promise, "failed", "麦克风录音失败：$why")
        return@Thread
      }
      val rec = awaitRecognizer(app, 45_000)
      if (rec == null) {
        val why = failure ?: "离线语音模型尚未就绪。"
        lastPass = "load failed: $why"
        fail(promise, "failed", why)
        return@Thread
      }
      val heard = try {
        decode(rec, clip)
      } catch (e: Throwable) {
        android.util.Log.e("OfflineSpeech", "decode failed", e)
        val why = e.message ?: e.javaClass.simpleName
        lastPass = "decode failed: $why"
        fail(promise, "failed", "离线语音识别出错：$why")
        return@Thread
      }
      lastPass = "pass src=${clip.source} chunks=${clip.count / CHUNK_SAMPLES} speech=${clip.speechMs}ms " +
        "peak=${clip.peakRms.toInt()} loud=${clip.firstLoud}..${clip.lastLoud} text=${heard.length}字"
      android.util.Log.i("OfflineSpeech", lastPass)
      if (heard.isBlank()) {
        fail(promise, "no_match", "没有听到语音（音量峰值 ${clip.peakRms.toInt()}）。")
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
        .put("message", "需要麦克风权限才能听写，请在系统设置里允许本应用使用麦克风。").toString()
    }
    val clip = try {
      record(app)
    } catch (e: Throwable) {
      val why = e.message ?: e.javaClass.simpleName
      lastPass = "record failed: $why"
      return JSONObject().put("error", "failed").put("message", "麦克风录音失败：$why").toString()
    }
    val rec = awaitRecognizer(app, if (timeoutMs > 0) minOf(timeoutMs, 45_000) else 45_000)
      ?: return JSONObject().put("error", "failed")
        .put("message", failure ?: "离线语音模型尚未就绪。").toString()
    return try {
      val heard = decode(rec, clip)
      lastPass = "pass src=${clip.source} speech=${clip.speechMs}ms peak=${clip.peakRms.toInt()} text=${heard.length}字"
      android.util.Log.i("OfflineSpeech", lastPass)
      if (heard.isBlank()) {
        JSONObject().put("error", "no_match")
          .put("message", "没有听到语音（音量峰值 ${clip.peakRms.toInt()}）。").toString()
      } else {
        JSONObject().put("text", heard).toString()
      }
    } catch (e: Throwable) {
      lastPass = "decode failed: ${e.message ?: e.javaClass.simpleName}"
      JSONObject().put("error", "failed")
        .put("message", e.message ?: "离线语音识别出错。").toString()
    }
  }

  /**
   * Records from the microphone in 100 ms chunks and keeps every one of them, ending on the first
   * silence after a sentence, when the phone has been quiet for [NO_SPEECH_MS], or at
   * [MAX_PASS_MS]. Nothing is decoded here: the whole clip is handed to [decode], so the model
   * sees the sentence complete and in one piece.
   */
  private fun record(context: Context): Clip {
    val min = AudioRecord.getMinBufferSize(
      SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
    ).coerceAtLeast(CHUNK_SAMPLES * 2 * 4)
    val opened = openRecorder(min) ?: throw IllegalStateException("麦克风打不开（系统拒绝录音）")
    val recorder = opened.first
    val pcm = ShortArray(MAX_PASS_MS / CHUNK_MS * CHUNK_SAMPLES)
    var count = 0
    var elapsed = 0
    var speechMs = 0
    var silenceMs = 0
    var peak = 0.0
    var firstLoud = -1
    var lastLoud = -1
    try {
      recorder.startRecording()
      while (elapsed < MAX_PASS_MS && count + CHUNK_SAMPLES <= pcm.size) {
        val read = recorder.read(pcm, count, CHUNK_SAMPLES)
        if (read <= 0) break
        val at = count
        count += read
        elapsed += CHUNK_MS
        val level = rms(pcm, at, read)
        if (level > peak) peak = level
        if (level > VOICE_RMS) {
          speechMs += CHUNK_MS
          silenceMs = 0
        } else {
          silenceMs += CHUNK_MS
        }
        if (level > QUIET_RMS) {
          if (firstLoud < 0) firstLoud = elapsed / CHUNK_MS - 1
          lastLoud = elapsed / CHUNK_MS - 1
        }
        if (speechMs >= MIN_SPEECH_MS && silenceMs >= END_SILENCE_MS) break
        if (speechMs == 0 && elapsed >= NO_SPEECH_MS) break
      }
    } finally {
      runCatching { recorder.stop() }
      runCatching { recorder.release() }
    }
    return Clip(pcm, count, speechMs, peak, opened.second, firstLoud, lastLoud)
  }

  /**
   * Decodes a recorded clip: the ends where nothing was said are cut off, a little silence is
   * added after it so the last token flushes, and the model reads the whole thing in one pass.
   * Answers an empty string when the clip holds no sound or when the decode came back as an
   * inference loop (one character repeated over and over).
   */
  private fun decode(rec: OnlineRecognizer, clip: Clip): String {
    if (clip.count <= 0 || clip.firstLoud < 0) return ""
    val pad = TRIM_PAD_MS / CHUNK_MS
    val from = maxOf(0, clip.firstLoud - pad) * CHUNK_SAMPLES
    val to = minOf(clip.count, (clip.lastLoud + 1 + pad) * CHUNK_SAMPLES)
    val body = (to - from).coerceAtLeast(0)
    if (body <= 0) return ""
    val stream = rec.createStream()
    try {
      val floats = FloatArray(CHUNK_SAMPLES)
      var i = from
      while (i < to) {
        val n = minOf(CHUNK_SAMPLES, to - i)
        for (k in 0 until n) floats[k] = clip.pcm[i + k] / 32768.0f
        stream.acceptWaveform(if (n == CHUNK_SAMPLES) floats else floats.copyOf(n), SAMPLE_RATE)
        while (rec.isReady(stream)) rec.decode(stream)
        i += n
      }
      val tail = FloatArray(TAIL_PAD_SAMPLES)
      stream.acceptWaveform(tail, SAMPLE_RATE)
      stream.inputFinished()
      while (rec.isReady(stream)) rec.decode(stream)
      val text = rec.getResult(stream).text.trim()
      return if (looksLooped(text)) "" else text
    } finally {
      runCatching { stream.release() }
    }
  }

  /** A decode that fell into a loop types one character over and over; that is not speech. */
  private fun looksLooped(text: String): Boolean {
    var run = 1
    for (i in 1 until text.length) {
      run = if (text[i] == text[i - 1]) run + 1 else 1
      if (run >= REPEAT_RUN) return true
    }
    return false
  }

  /**
   * Opens the microphone with the source that works: voice recognition first, plain capture and
   * the default source after it, since some ROMs refuse the first one. Answers the recorder and
   * the name of the source that was accepted.
   */
  private fun openRecorder(bufferSize: Int): Pair<AudioRecord, String>? {
    val sources = listOf(
      "VOICE_RECOGNITION" to MediaRecorder.AudioSource.VOICE_RECOGNITION,
      "MIC" to MediaRecorder.AudioSource.MIC,
      "DEFAULT" to MediaRecorder.AudioSource.DEFAULT,
    )
    for ((name, source) in sources) {
      val recorder = try {
        AudioRecord(
          source,
          SAMPLE_RATE,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
          bufferSize
        )
      } catch (e: Throwable) {
        android.util.Log.w("OfflineSpeech", "AudioRecord $name refused: ${e.message}")
        null
      }
      if (recorder == null) continue
      if (recorder.state == AudioRecord.STATE_INITIALIZED) return recorder to name
      runCatching { recorder.release() }
    }
    return null
  }

  private fun rms(samples: ShortArray, from: Int, count: Int): Double {
    if (count <= 0) return 0.0
    var sum = 0.0
    for (i in from until from + count) {
      val v = samples[i].toDouble()
      sum += v * v
    }
    return sqrt(sum / count)
  }

  private fun fail(promise: Promise, code: String, message: String) {
    promise.reject(code, message)
  }
}
