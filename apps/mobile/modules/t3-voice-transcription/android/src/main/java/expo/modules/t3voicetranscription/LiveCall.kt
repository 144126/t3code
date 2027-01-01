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
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import kotlin.math.sqrt

internal const val LIVE_TAG = "T3LiveCall"

internal enum class LiveState { LISTENING, WORKING, SPEAKING }

internal data class LiveCallInfo(
  val id: Int,
  val thread: String?,
  val muted: Boolean
)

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
 * The shared microphone and models behind every live call. One AudioRecord, one Silero VAD, one
 * Peel and one Smart Turn serve all calls; each call has its own turn detector, mute switch and
 * Phonon player. Unmuted calls all receive the same audio frames.
 */
@RequiresApi(31)
internal class LiveCall(
  private val context: Context,
  private val onState: (LiveState, Float) -> Unit,
  private val onSaid: (Int, String) -> Unit,
  private val onError: (Throwable) -> Unit
) : Closeable {
  private val main = Handler(Looper.getMainLooper())
  private val manager = context.getSystemService(AudioManager::class.java)
  private val speech = PhononSpeech.get(context)
  private val transcriber = Executors.newSingleThreadExecutor { Thread(it, "live-peel") }
  private val judge = Executors.newSingleThreadExecutor { Thread(it, "live-turn") }
  private val hurry = Hurry(context, listOf("live-peel", "live-turn", "phonon"))
  private val calls = CopyOnWriteArrayList<Session>()
  private var nextId = 1
  private var peel: PeelTranscriber? = null
  private var smartTurn: SmartTurn? = null
  @Volatile private var open = true
  @Volatile private var phoneCall = false
  @Volatile private var quietAt = 0L

  val count: Int get() = calls.size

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
      for (call in calls) call.voice.hold()
    } else if (phoneCall && mode == AudioManager.MODE_NORMAL) {
      phoneCall = false
      manager.mode = AudioManager.MODE_IN_COMMUNICATION
      route()
      for (call in calls) call.voice.resume()
    }
  }

  private inner class Session(val id: Int, @Volatile var thread: String?) {
    val voice = LiveVoice(speech)
    @Volatile var muted = false
    @Volatile var held = false
    @Volatile var mutedByDictation = false
    @Volatile var working = false
    @Volatile var voiceName: String? = null

    val turns = SpokenTurns(
      transcribe = { audio -> decode(audio) },
      finished = { audio -> judgeFinished(audio) },
      transcriber = transcriber,
      judge = judge,
      onVoice = {
        voice.hold()
        voiceName?.let(speech::prepare)
        hurry.prepare()
      },
      onTurn = { text -> turn(this, text) }
    )

    fun reset() = turns.reset()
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

  /** Starts another call. Existing calls stay on, muted, and this one starts unmuted. */
  fun startCall(thread: String?): Int {
    for (call in calls) {
      call.mutedByDictation = false
      if (!call.muted) {
        call.muted = true
        call.reset()
      }
    }
    val call = Session(nextId++, thread)
    calls += call
    return call.id
  }

  /** The call for this thread, if any. A null target means a new, separate thread. */
  fun findCallForThread(thread: String?): Int? =
    if (thread == null) null else calls.firstOrNull { it.thread == thread }?.id

  fun ids(): List<Int> = calls.map { it.id }

  fun infos(): List<LiveCallInfo> = calls.map { LiveCallInfo(it.id, it.thread, it.muted) }

  fun endCall(id: Int) {
    val call = calls.firstOrNull { it.id == id } ?: return
    calls -= call
    call.reset()
    call.voice.close()
  }

  fun setThread(id: Int, thread: String?) {
    calls.firstOrNull { it.id == id }?.thread = thread
  }

  fun setMuted(id: Int, muted: Boolean) {
    val call = calls.firstOrNull { it.id == id } ?: return
    call.mutedByDictation = false
    if (muted && !call.muted) call.reset()
    call.muted = muted
  }

  /** Dictation takes the microphone: every call mutes; the ones it muted come back afterwards. */
  fun setDictation(active: Boolean) {
    for (call in calls) {
      if (active) {
        if (!call.muted) {
          call.muted = true
          call.mutedByDictation = true
          call.reset()
        }
      } else if (call.mutedByDictation) {
        call.mutedByDictation = false
        call.muted = false
      }
    }
  }

  /** While dictating into the same thread, the dictation owns the message; the call only hears. */
  fun setHeld(id: Int, held: Boolean) {
    val call = calls.firstOrNull { it.id == id } ?: return
    if (call.held == held) return
    call.held = held
    if (!held) call.reset()
  }

  fun say(id: Int, line: String, name: String, speed: Float) {
    val call = calls.firstOrNull { it.id == id } ?: return
    call.voiceName = name
    hurry.now()
    call.voice.say(line, name, speed)
  }

  fun setWorking(id: Int, value: Boolean) {
    calls.firstOrNull { it.id == id }?.working = value
  }

  private fun turn(call: Session, text: String) {
    Log.i(LIVE_TAG, "turn over ${SystemClock.elapsedRealtime() - quietAt} ms after the last word")
    if (text.isEmpty()) {
      call.voice.resume()
      return
    }
    call.voice.drop()
    if (!call.held) onSaid(call.id, text)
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

  private fun decode(audio: FloatArray): String {
    val began = SystemClock.elapsedRealtime()
    hurry.now()
    return attempt { peel?.decode(audio) }.orEmpty().also {
      Log.i(LIVE_TAG, "wrote ${audio.size / 16} ms in ${SystemClock.elapsedRealtime() - began} ms")
    }
  }

  private fun judgeFinished(audio: FloatArray): Float {
    val began = SystemClock.elapsedRealtime()
    hurry.now()
    return (attempt { smartTurn?.finished(audio) } ?: 1f).also {
      Log.i(LIVE_TAG, "finished $it in ${SystemClock.elapsedRealtime() - began} ms")
    }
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
    val samples = FloatArray(LIVE_FRAME)
    val silence = FloatArray(LIVE_FRAME)
    var shown = 0
    try {
      while (open) {
        if (!ears.read(samples)) error("The microphone stopped.")
        if (phoneCall) continue
        val active = calls.toList()
        // Without echo removal the phone would answer itself.
        if (active.any { it.voice.speaking } && !ears.hearsPastTheVoice) samples.fill(0f)
        val chance = detector.compute(samples)
        if (chance >= 0.35f) quietAt = SystemClock.elapsedRealtime()
        for (call in active) {
          if (call.muted) continue
          val replying = call.voice.speaking
          val muffled = replying && !ears.hearsPastTheVoice
          call.turns.frame(if (muffled) silence else samples, if (muffled) 0f else chance, replying)
        }
        if (shown++ % 2 == 0) show(samples, active)
      }
    } finally {
      detector.release()
    }
  }

  private fun show(samples: FloatArray, active: List<Session>) {
    val talking = active.any { !it.muted && it.turns.talking }
    val replying = active.any { it.voice.speaking }
    val working = active.any { it.working }
    val state = when {
      talking -> LiveState.LISTENING
      replying -> LiveState.SPEAKING
      working -> LiveState.WORKING
      else -> LiveState.LISTENING
    }
    val level = when (state) {
      LiveState.LISTENING -> minOf(1f, sqrt(samples.sumOf { (it * it).toDouble() } / samples.size).toFloat() * 10)
      LiveState.SPEAKING -> active.maxOfOrNull { it.voice.level() } ?: 0f
      LiveState.WORKING -> 0f
    }
    main.post { if (open) onState(state, level) }
  }

  override fun close() {
    open = false
    hurry.close()
    for (call in calls.toList()) {
      call.reset()
      call.voice.close()
    }
    calls.clear()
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
