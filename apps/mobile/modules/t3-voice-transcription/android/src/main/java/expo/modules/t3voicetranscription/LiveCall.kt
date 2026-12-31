package expo.modules.t3voicetranscription

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Log
import androidx.annotation.RequiresApi
import com.k2fsa.sherpa.onnx.SileroVadModelConfig
import com.k2fsa.sherpa.onnx.Vad
import com.k2fsa.sherpa.onnx.VadModelConfig
import java.io.Closeable
import java.io.DataInputStream
import java.io.File
import java.util.concurrent.Executors
import kotlin.math.sqrt

internal const val LIVE_TAG = "T3LiveCall"

internal enum class LiveState { LISTENING, WORKING, SPEAKING }

private val HEADSETS = listOf(
  AudioDeviceInfo.TYPE_BLE_HEADSET,
  AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
  AudioDeviceInfo.TYPE_HEARING_AID,
  AudioDeviceInfo.TYPE_WIRED_HEADSET,
  AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
  AudioDeviceInfo.TYPE_USB_HEADSET,
  AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
)

/**
 * One live call: Peel hears, Phonon speaks, and both stay ready until [close]. The microphone runs
 * all the time, so nothing said is lost while the rest is still starting.
 */
@RequiresApi(31)
internal class LiveCall(
  private val context: Context,
  private val onState: (LiveState, Float) -> Unit,
  private val onSaid: (String) -> Unit,
  private val onError: (Throwable) -> Unit
) : Closeable {
  private val main = Handler(Looper.getMainLooper())
  private val manager = context.getSystemService(AudioManager::class.java)
  private val speech = PhononSpeech.get(context)
  private val voice = LiveVoice(speech)
  private val transcriber = Executors.newSingleThreadExecutor { Thread(it, "live-peel") }
  private val judge = Executors.newSingleThreadExecutor { Thread(it, "live-turn") }
  private val hurry = Hurry(context, listOf("live-peel", "live-turn", "phonon"))
  private var peel: PeelTranscriber? = null
  private var smartTurn: SmartTurn? = null
  @Volatile private var open = true
  @Volatile private var phoneCall = false
  @Volatile var working = false
  @Volatile private var voiceName: String? = null

  private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
    .setAudioAttributes(
      AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()
    )
    .build()

  private val devices = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(added: Array<AudioDeviceInfo>) = route()
    override fun onAudioDevicesRemoved(removed: Array<AudioDeviceInfo>) = route()
  }

  private val modes = AudioManager.OnModeChangedListener { mode ->
    if (mode == AudioManager.MODE_IN_CALL || mode == AudioManager.MODE_RINGTONE) {
      phoneCall = true
      voice.hold()
    } else if (phoneCall && mode == AudioManager.MODE_NORMAL) {
      phoneCall = false
      manager.mode = AudioManager.MODE_IN_COMMUNICATION
      route()
      voice.resume()
    }
  }

  init {
    // Removes the phone's own voice from what the microphone hears.
    manager.mode = AudioManager.MODE_IN_COMMUNICATION
    manager.requestAudioFocus(focus)
    manager.addOnModeChangedListener(context.mainExecutor, modes)
    manager.registerAudioDeviceCallback(devices, main)
    route()
    transcriber.execute { attempt { peel = PeelTranscriber(context) } }
    judge.execute { attempt { smartTurn = SmartTurn(context) } }
    Thread(::listen, "live-ears").start()
  }

  private fun route() {
    val choices = manager.availableCommunicationDevices
    val device = HEADSETS.firstNotNullOfOrNull { type -> choices.firstOrNull { it.type == type } }
    if (device != null) manager.setCommunicationDevice(device)
  }

  /** A call that lost its hearing must end, not sit there deaf. */
  @Suppress("TooGenericExceptionCaught")
  private fun <T> attempt(work: () -> T): T? = try {
    work()
  } catch (error: Throwable) {
    Log.e(LIVE_TAG, "The call failed", error)
    if (open) main.post { if (open) onError(error) }
    null
  }

  private fun listen() {
    Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
    attempt { ears().use { hear(it) } }
  }

  private fun hear(ears: Ears) {
    val detector = Vad(
      context.assets,
      VadModelConfig(
        sileroVadModelConfig = SileroVadModelConfig(
          model = "live/silero-vad.onnx",
          windowSize = LIVE_FRAME
        ),
        sampleRate = LIVE_SAMPLE_RATE,
        numThreads = 1
      )
    )
    var quietAt = 0L
    val turns = SpokenTurns(
      transcribe = { audio ->
        val began = SystemClock.elapsedRealtime()
        hurry.now()
        attempt { peel?.decode(audio) }.orEmpty().also {
          Log.i(LIVE_TAG, "wrote ${audio.size / 16} ms in ${SystemClock.elapsedRealtime() - began} ms")
        }
      },
      finished = { audio ->
        val began = SystemClock.elapsedRealtime()
        hurry.now()
        (attempt { smartTurn?.finished(audio) } ?: 1f).also {
          Log.i(LIVE_TAG, "finished $it in ${SystemClock.elapsedRealtime() - began} ms")
        }
      },
      transcriber = { if (open) transcriber.execute(it) },
      judge = { if (open) judge.execute(it) },
      onVoice = {
        voice.hold()
        voiceName?.let(speech::prepare)
        hurry.prepare()
      },
      onTurn = { text ->
        Log.i(LIVE_TAG, "turn over ${SystemClock.elapsedRealtime() - quietAt} ms after the last word")
        if (text.isEmpty()) {
          voice.resume()
        } else {
          voice.drop()
          onSaid(text)
        }
      }
    )
    val samples = FloatArray(LIVE_FRAME)
    var shown = 0
    try {
      while (open) {
        if (!ears.read(samples)) error("The microphone stopped.")
        if (phoneCall) continue
        // Without echo removal the phone would answer itself.
        val replying = voice.speaking
        if (replying && !ears.hearsPastTheVoice) samples.fill(0f)
        val chance = detector.compute(samples)
        if (chance >= 0.35f) quietAt = SystemClock.elapsedRealtime()
        turns.frame(samples, chance, replying)
        if (shown++ % 2 == 0) show(samples, turns.talking, replying)
      }
    } finally {
      detector.release()
    }
  }

  private fun show(samples: FloatArray, talking: Boolean, replying: Boolean) {
    val state = when {
      talking -> LiveState.LISTENING
      replying -> LiveState.SPEAKING
      working -> LiveState.WORKING
      else -> LiveState.LISTENING
    }
    val level = when (state) {
      LiveState.LISTENING -> minOf(1f, sqrt(samples.sumOf { (it * it).toDouble() } / samples.size).toFloat() * 10)
      LiveState.SPEAKING -> voice.level()
      LiveState.WORKING -> 0f
    }
    main.post { if (open) onState(state, level) }
  }

  fun say(line: String, name: String, speed: Float) {
    voiceName = name
    hurry.now()
    if (open) voice.say(line, name, speed)
  }

  /** Stops the reply that is playing. */
  fun quiet() = voice.drop()

  override fun close() {
    open = false
    hurry.close()
    voice.close()
    manager.unregisterAudioDeviceCallback(devices)
    manager.removeOnModeChangedListener(modes)
    manager.clearCommunicationDevice()
    manager.abandonAudioFocusRequest(focus)
    manager.mode = AudioManager.MODE_NORMAL
    transcriber.execute { peel?.close() }
    transcriber.shutdown()
    judge.execute { smartTurn?.close() }
    judge.shutdown()
  }

  private fun ears(): Ears {
    if (BuildConfig.LIVE_TEST_AUDIO.isNotEmpty()) return FileEars(File(BuildConfig.LIVE_TEST_AUDIO))
    return MicrophoneEars()
  }
}

private interface Ears : Closeable {
  /** False when the phone removes too little of its own voice to hear someone talk over it. */
  val hearsPastTheVoice: Boolean
  fun read(into: FloatArray): Boolean
}

private class MicrophoneEars : Ears {
  // Four seconds of room, so a busy phone loses nothing.
  @SuppressLint("MissingPermission")
  private val recorder = AudioRecord(
    MediaRecorder.AudioSource.VOICE_COMMUNICATION,
    LIVE_SAMPLE_RATE,
    AudioFormat.CHANNEL_IN_MONO,
    AudioFormat.ENCODING_PCM_16BIT,
    LIVE_SAMPLE_RATE * 2 * 4
  )
  private val echo =
    if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(recorder.audioSessionId) else null
  private val noise =
    if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(recorder.audioSessionId) else null
  private val buffer = ShortArray(LIVE_FRAME)
  override val hearsPastTheVoice = echo != null

  init {
    echo?.enabled = true
    noise?.enabled = true
    check(recorder.state == AudioRecord.STATE_INITIALIZED) { "The microphone is busy." }
    recorder.startRecording()
    check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "The microphone is busy." }
  }

  override fun read(into: FloatArray): Boolean {
    if (recorder.read(buffer, 0, buffer.size) != buffer.size) return false
    for (i in buffer.indices) into[i] = buffer[i] / 32768f
    return true
  }

  override fun close() {
    echo?.release()
    noise?.release()
    recorder.release()
  }
}

private class FileEars(file: File) : Ears {
  private val input = DataInputStream(file.inputStream().buffered())
  private val began = SystemClock.elapsedRealtime()
  private var frames = 0L
  override val hearsPastTheVoice = true

  override fun read(into: FloatArray): Boolean {
    val due = began + ++frames * LIVE_FRAME * 1000 / LIVE_SAMPLE_RATE
    Thread.sleep(maxOf(0, due - SystemClock.elapsedRealtime()))
    val bytes = ByteArray(LIVE_FRAME * 2)
    if (input.read(bytes) < 0) bytes.fill(0)
    for (i in into.indices) {
      into[i] = ((bytes[i * 2].toInt() and 255) or (bytes[i * 2 + 1].toInt() shl 8)) / 32768f
    }
    return true
  }

  override fun close() = input.close()
}
