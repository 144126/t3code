package expo.modules.t3voicetranscription

import java.util.concurrent.Executor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Every frame of speech holds one number, so what was written down shows which frames were read. */
class SpokenTurnsTest {
  private val turns = mutableListOf<String>()
  private val waiting = ArrayDeque<Runnable>()
  private var sure = 1f
  private var voices = 0
  private var spoken = 0
  private var slow = false
  private var longestRead = 0
  private var voiceRead = 0
  private val now = Executor { if (slow) waiting += it else it.run() }

  private val subject = SpokenTurns(
    transcribe = { audio ->
      longestRead = maxOf(longestRead, audio.size)
      voiceRead += audio.count { it > 0 }
      audio.filter { it > 0 }.map { it.toInt() }.distinct().joinToString(" ")
    },
    finished = { sure },
    transcriber = now,
    judge = now,
    onVoice = { voices++ },
    onTurn = { turns += it }
  )

  private fun speak(frames: Int, replying: Boolean = false) = repeat(frames) {
    subject.frame(FloatArray(LIVE_FRAME) { spoken + 1f }.also { spoken++ }, 0.9f, replying)
  }

  private fun rest(frames: Int) = repeat(frames) {
    subject.frame(FloatArray(LIVE_FRAME), 0.01f, false)
  }

  private fun words(range: IntRange) = range.joinToString(" ")

  @Test
  fun `a finished turn ends a moment after the last word, with its first word`() {
    rest(50)
    speak(20)
    rest(3)
    assertEquals(emptyList<String>(), turns)
    rest(2)
    assertEquals(listOf(words(1..20)), turns)
  }

  @Test
  fun `someone who only paused is waited for`() {
    sure = 0f
    speak(20)
    rest(40)
    assertEquals(emptyList<String>(), turns)
    sure = 1f
    speak(10)
    rest(8)
    assertEquals(listOf(words(1..30)), turns)
  }

  @Test
  fun `someone who never goes on is answered after two seconds`() {
    sure = 0f
    speak(20)
    rest(61)
    assertEquals(emptyList<String>(), turns)
    rest(2)
    assertEquals(listOf(words(1..20)), turns)
  }

  @Test
  fun `hours of talking keep every word once, in short pieces`() {
    sure = 0f
    val said = 300 * 40
    repeat(300) {
      speak(40)
      rest(if (it % 3 == 0) 12 else 3)
    }
    sure = 1f
    rest(8)
    assertEquals(words(1..said), turns.single())
    assertTrue(longestRead <= 26 * LIVE_SAMPLE_RATE)
  }

  @Test
  fun `talking without a single pause keeps every word`() {
    speak(3000)
    rest(8)
    // A cut inside a frame leaves its number on both sides, but each sample is read once.
    assertEquals((1..3000).toList(), turns.single().split(" ").map { it.toInt() }.distinct())
    assertEquals(3000 * LIVE_FRAME, voiceRead)
  }

  @Test
  fun `words said while the phone is still reading are not lost or doubled`() {
    slow = true
    sure = 0f
    speak(300)
    rest(8)
    speak(5)
    rest(8)
    speak(5)
    rest(8)
    slow = false
    sure = 1f
    while (waiting.isNotEmpty()) waiting.removeFirst().run()
    rest(3)
    assertEquals(words(1..310), turns.single())
  }

  @Test
  fun `reset drops an unfinished turn and ignores work already queued for it`() {
    slow = true
    sure = 0f
    speak(20)
    rest(8)
    subject.reset()
    slow = false
    sure = 1f
    while (waiting.isNotEmpty()) waiting.removeFirst().run()
    rest(2)
    assertEquals(emptyList<String>(), turns)
    speak(5)
    rest(8)
    assertEquals(listOf(words(21..25)), turns)
  }

  @Test
  fun `a click is not a turn, and a reply takes longer to interrupt`() {
    speak(2)
    rest(20)
    assertEquals(0, voices)
    speak(7, replying = true)
    assertEquals(0, voices)
    speak(1, replying = true)
    assertEquals(1, voices)
  }
}
