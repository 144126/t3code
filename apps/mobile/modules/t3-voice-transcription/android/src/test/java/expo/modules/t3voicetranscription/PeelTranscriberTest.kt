package expo.modules.t3voicetranscription

import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PeelTranscriberTest {
  @Test fun writesTheMarksTheModelSpells() {
    assertEquals("Hey Peel,", tidyPeelText("hey <cap> peel <cap> <,>"))
    assertEquals("Open the API?", tidyPeelText("open<cap> the api<upp><?> <unk>"))
    assertEquals("", tidyPeelText("<cap> <.>"))
  }

  @Test fun cutsLongAudioAtItsQuietestMomentAndKeepsEverySample() = runTest {
    val rate = 16000
    val pcm = ByteArray(60 * rate * 2)
    for (i in 0 until 60 * rate) {
      val quiet = i in 18 * rate until 18 * rate + rate / 2
      val sample = if (quiet) 0 else if (i % 2 == 0) 8000 else -8000
      pcm[i * 2] = sample.toByte()
      pcm[i * 2 + 1] = (sample shr 8).toByte()
    }
    val chunks = Channel<ByteArray>(Channel.UNLIMITED)
    for (start in pcm.indices step 3200) chunks.send(pcm.copyOfRange(start, start + 3200))
    chunks.close()
    val pieces = mutableListOf<FloatArray>()
    val text = transcribePieces(chunks) {
      pieces += it
      if (pieces.size == 2) "" else "part${pieces.size}"
    }
    assertEquals(60 * rate, pieces.sumOf { it.size })
    assertTrue(pieces.all { it.size <= 25 * rate })
    assertTrue(pieces[0].size in 18 * rate..18 * rate + rate / 2)
    assertEquals(8000 / 32768f, pieces[0][0])
    assertEquals(-8000 / 32768f, pieces[0][1])
    // 60 s: 18 s, 15 s, 15 s, then the 12 s that are left.
    assertEquals("part1 part3 part4", text)
  }

  @Test fun shortAudioIsOnePiece() = runTest {
    val chunks = Channel<ByteArray>(1)
    chunks.send(ByteArray(6400))
    chunks.close()
    assertEquals("3200", transcribePieces(chunks) { "${it.size}" })
  }
}
