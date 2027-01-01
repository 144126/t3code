package expo.modules.t3voicetranscription

import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executor

internal const val LIVE_SAMPLE_RATE = 16_000
/** Silero reads 32 ms at a time. */
internal const val LIVE_FRAME = 512

/** Kept from before a voice was noticed, so the first word is whole. */
private const val LEAD_IN = LIVE_SAMPLE_RATE
private const val VOICE = 0.5f
private const val SILENCE = 0.35f
/** About 100 ms of voice starts a turn. Over a reply it takes 260 ms, so a cough does not stop it. */
private const val STARTS = 3
private const val INTERRUPTS = 8
/** Peel and Smart Turn are as good 130 ms into a silence as later, so waiting longer gains nothing. */
private const val PAUSE = 4
/** After this long, 2 seconds, someone who sounded unfinished is not going on. */
private const val GIVES_UP = 62
/** Smart Turn hears the last 8 seconds. */
private const val JUDGED = 8 * LIVE_SAMPLE_RATE
/** Words this long before a pause are written down for good, so there is never much left to do. */
private const val SETTLES = 8 * LIVE_SAMPLE_RATE
private const val LONGEST = 25 * LIVE_SAMPLE_RATE

/**
 * Turns a microphone that never stops into what was said, one turn at a time. Speech is written
 * down at its pauses while the person goes on talking, and only the words are kept, so a turn can
 * last for hours. Call [frame] from one thread; [transcribe] and [finished] run on their own.
 */
internal class SpokenTurns(
  private val transcribe: (FloatArray) -> String,
  private val finished: (FloatArray) -> Float,
  private val transcriber: Executor,
  private val judge: Executor,
  private val onVoice: () -> Unit,
  private val onTurn: (String) -> Unit
) {
  private class Pause(val length: Int, val cuts: Int) {
    var text: String? = null
    var ended: Boolean? = null
  }

  private val results = ConcurrentLinkedQueue<() -> Unit>()
  @Volatile private var generation = 0
  private var audio = FloatArray(LONGEST * 2)
  private var size = 0
  private val recent = FloatArray(JUDGED)
  private var turn = 0L
  private val texts = mutableListOf<String>()
  private var voiced = 0
  private var silent = 0
  private var cuts = 0
  @Volatile private var pause: Pause? = null

  var talking = false
    private set

  /** Drops any unfinished turn and ignores work already queued for it. */
  @Synchronized
  fun reset() {
    generation += 1
    results.clear()
    size = 0
    turn = 0L
    texts.clear()
    voiced = 0
    silent = 0
    cuts = 0
    pause = null
    talking = false
  }

  /** [voice] is how likely it is that someone talks in [samples]; [replying] while a reply plays. */
  @Synchronized
  fun frame(samples: FloatArray, voice: Float, replying: Boolean) {
    while (true) results.poll()?.invoke() ?: break
    append(samples)
    if (!talking) {
      drop(size - LEAD_IN)
      voiced = if (voice >= VOICE) voiced + 1 else maxOf(0, voiced - 1)
      if (voiced < if (replying) INTERRUPTS else STARTS) return
      talking = true
      silent = 0
      turn = size.toLong()
      onVoice()
      return
    }
    if (voice >= VOICE) {
      silent = 0
      pause = null
    } else if (voice < SILENCE) {
      silent++
    }
    if (silent >= PAUSE && pause == null) check()
    pause?.let {
      if (it.text != null && (it.ended == true || silent >= GIVES_UP)) return end(it)
    }
    if (size > LONGEST) cut()
  }

  private fun append(samples: FloatArray) {
    if (size + samples.size > audio.size) audio = audio.copyOf(audio.size * 2)
    samples.copyInto(audio, size)
    size += samples.size
    recent.copyInto(recent, 0, samples.size)
    samples.copyInto(recent, JUDGED - samples.size)
    turn += samples.size
  }

  private fun drop(count: Int) {
    if (count <= 0) return
    audio.copyInto(audio, 0, count, size)
    size -= count
  }

  /** Writes down and judges at once, so the words are ready the moment the turn is over. */
  private fun check() {
    val gen = generation
    val current = Pause(size, cuts)
    pause = current
    val words = audio.copyOf(size)
    val last = recent.copyOfRange(JUDGED - minOf(JUDGED.toLong(), turn).toInt(), JUDGED)
    judge.execute {
      val ended = generation == gen && pause === current && finished(last) > 0.5f
      results += { if (generation == gen) current.ended = ended }
    }
    transcriber.execute {
      if (generation != gen) return@execute
      // The person went on, and what was said is still short: it is read again with the rest.
      if (pause !== current && words.size < SETTLES) return@execute
      val text = transcribe(words)
      results += {
        if (generation == gen) {
          if (words.size >= SETTLES && current.cuts == cuts) {
            texts += text
            drop(words.size)
            cuts++
            current.text = ""
            // A later pause was read together with these words, so it is read again without them.
            if (pause !== current) pause = null
          } else {
            current.text = text
          }
        }
      }
    }
  }

  /** Nobody paused for a long time, so the audio is cut at its quietest moment. */
  private fun cut() {
    val gen = generation
    val length = quietestCut(audio)
    val words = audio.copyOf(length)
    drop(length)
    cuts++
    pause = null
    transcriber.execute {
      if (generation != gen) return@execute
      val text = transcribe(words)
      results += { if (generation == gen) texts += text }
    }
  }

  private fun end(last: Pause) {
    val text = (texts + last.text.orEmpty()).filter { it.isNotBlank() }.joinToString(" ")
    // What was settled is gone already; the next turn must not start with this one's words.
    if (last.cuts == cuts) drop(last.length)
    texts.clear()
    pause = null
    talking = false
    voiced = 0
    onTurn(text)
  }
}
