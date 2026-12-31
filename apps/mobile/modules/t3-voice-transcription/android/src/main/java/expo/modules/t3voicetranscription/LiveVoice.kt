package expo.modules.t3voicetranscription

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import androidx.annotation.RequiresApi
import java.io.Closeable
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.sqrt

private const val VOICE_RATE = 24_000
private const val WAIT_MS = 8L

/** Plays Phonon as it speaks. The phone knows this sound, so the microphone can leave it out. */
@RequiresApi(31)
internal class LiveVoice(private val speech: PhononSpeech) : Closeable {
  private val lock = Any()
  private val waiting = AtomicInteger()
  private var written = 0
  private var closed = false
  private var speed = 1f
  private val levels = ArrayDeque<Pair<Int, Float>>()
  @Volatile private var talk = 0

  private val track = AudioTrack.Builder()
    .setAudioAttributes(
      AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()
    )
    .setAudioFormat(
      AudioFormat.Builder()
        .setSampleRate(VOICE_RATE)
        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
        .build()
    )
    // Room to make the next sentence while this one plays.
    .setBufferSizeInBytes(VOICE_RATE * 2 * 3)
    .build()
    .apply {
      // Otherwise nothing is heard until the whole buffer is full.
      startThresholdInFrames = VOICE_RATE / 50
      play()
    }

  /** True from the first sentence asked for until the last one was heard, also while held. */
  val speaking get() = waiting.get() > 0 || synchronized(lock) { playing() }

  // A released player cannot be asked, and nothing is written once this is closed.
  private fun playing() = written > 0 && track.playbackHeadPosition < written

  /** How loud the voice is right now, from 0 to 1. */
  fun level(): Float = synchronized(lock) {
    if (!playing()) return 0f
    val now = track.playbackHeadPosition
    while (levels.size > 1 && levels[1].first <= now) levels.removeFirst()
    levels.firstOrNull()?.second ?: 0f
  }

  fun say(line: String, voice: String, pace: Float) {
    val current = talk
    waiting.incrementAndGet()
    speech.say(voice, line, { pcm -> play(pcm, current, pace) }) { waiting.decrementAndGet() }
  }

  private fun play(pcm: ByteArray, current: Int, pace: Float): Boolean {
    var position = 0
    while (position < pcm.size) {
      val count = synchronized(lock) {
        if (talk != current) return false
        if (pace != speed) {
          track.playbackParams = track.playbackParams.setSpeed(pace)
          speed = pace
        }
        val sent = track.write(
          pcm, position, pcm.size - position, AudioTrack.WRITE_NON_BLOCKING
        )
        if (sent < 0) return false
        if (sent > 0) levels += written to loudness(pcm, position, sent)
        written += sent / 2
        sent
      }
      position += count
      if (position < pcm.size) Thread.sleep(WAIT_MS)
    }
    return true
  }

  private fun loudness(pcm: ByteArray, from: Int, count: Int): Float {
    var sum = 0.0
    var samples = 0
    for (i in from until from + count - 1 step 8) {
      val sample = ((pcm[i].toInt() and 255) or (pcm[i + 1].toInt() shl 8)) / 32768.0
      sum += sample * sample
      samples++
    }
    return minOf(1.0, sqrt(sum / maxOf(1, samples)) * 8).toFloat()
  }

  /** Stops mid-word but keeps the rest, in case it was only a cough. */
  fun hold() = synchronized(lock) { if (!closed) track.pause() }

  fun resume() = synchronized(lock) { if (!closed) track.play() }

  /** Forgets everything that was still to be said. */
  fun drop() = synchronized(lock) {
    if (closed) return
    talk++
    track.pause()
    track.flush()
    written = 0
    levels.clear()
    track.play()
  }

  override fun close() = synchronized(lock) {
    if (closed) return
    closed = true
    talk++
    written = 0
    track.pause()
    track.release()
  }
}
