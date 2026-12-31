package expo.modules.t3voicetranscription

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class PhononSpeechTest {
  @get:Rule val folder = TemporaryFolder()

  private fun reading() = PhononReading(File(folder.root, "speech.pcm"))

  private fun second(value: Byte) = ByteArray(PHONON_BYTES_PER_SECOND) { value }

  /** The sound inside the Matroska clusters, checked against ffprobe when a path is given. */
  private fun sound(stream: ByteArray): ByteArray {
    System.getenv("PHONON_TEST_STREAM")?.let { File(it).writeBytes(stream) }
    val found = ByteArrayOutputStream()
    var at = stream.indices.first { stream.startsWith(CLUSTER, it) }
    while (at < stream.size) {
      assertTrue(stream.startsWith(CLUSTER, at))
      val size = int(stream, at + 4)
      // Cluster header, 13 bytes of time, then the block's header and its 4 bytes of track and time.
      found.write(stream, at + 8 + 13 + 5 + 4, size - 13 - 5 - 4)
      at += 8 + size
    }
    return found.toByteArray()
  }

  private fun int(bytes: ByteArray, at: Int) =
    (0..3).fold(0) { sum, i -> (sum shl 8) or (bytes[at + i].toInt() and 255) } and 0x0FFFFFFF

  private fun ByteArray.startsWith(prefix: ByteArray, at: Int) =
    at + prefix.size <= size && prefix.indices.all { this[at + it] == prefix[it] }

  @Test
  fun playsSpeechWhileItIsStillBeingMade() {
    val reading = reading()
    val heard = ByteArrayOutputStream()
    reading.write(second(1))
    val player = thread { reading.play(0.0, heard) }
    Thread.sleep(50)
    assertTrue(player.isAlive)
    reading.write(second(2))
    reading.finish()
    player.join(TimeUnit.SECONDS.toMillis(5))
    assertFalse(player.isAlive)
    assertArrayEquals(second(1) + second(2), sound(heard.toByteArray()))
  }

  @Test
  fun startsPartwayForASeek() {
    val reading = reading()
    reading.write(second(1) + second(2))
    reading.finish()
    val heard = ByteArrayOutputStream()
    reading.play(1.5, heard)
    assertArrayEquals(second(2).copyOf(PHONON_BYTES_PER_SECOND / 2), sound(heard.toByteArray()))
  }

  @Test
  fun reportsWhenLinesEndAndHowLoudTheyAre() {
    val reading = reading()
    reading.write(second(0))
    reading.lineEnded()
    reading.write(second(64))
    reading.lineEnded()
    val first = reading.progress(0, 0)
    assertEquals(listOf(1.0, 2.0), first.ends)
    assertEquals(40, first.levels.size)
    assertEquals(0f, first.levels.first())
    assertTrue(first.levels.last() > 0.2f)
    assertFalse(first.done)
    reading.finish()
    assertEquals(PhononProgress(emptyList(), emptyList(), true), reading.progress(2, 40))
  }

  @Test
  fun stopsTheVoiceAndItsPlayerWhenClosed() {
    val reading = reading()
    reading.write(second(1))
    val player = thread { reading.play(0.0, ByteArrayOutputStream()) }
    reading.close()
    player.join(TimeUnit.SECONDS.toMillis(5))
    assertFalse(player.isAlive)
    assertFalse(reading.write(second(1)))
    reading.finish()
    assertFalse(File(folder.root, "speech.pcm").exists())
  }

  @Test
  fun reportsAVoiceThatFailed() {
    val reading = reading()
    reading.finish(IOException("no voice"))
    assertThrows(IOException::class.java) { reading.progress(0, 0) }
  }

  private companion object {
    val CLUSTER = byteArrayOf(0x1F, 0x43, 0xB6.toByte(), 0x75)
  }
}
