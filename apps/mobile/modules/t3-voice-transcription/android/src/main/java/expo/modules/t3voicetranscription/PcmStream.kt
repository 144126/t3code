package expo.modules.t3voicetranscription

import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.OutputStream
import java.nio.ByteBuffer

/**
 * Wraps 24 kHz 16-bit mono sound as live Matroska. A WAV header must state how long the sound is,
 * which is unknown while it is still being made; players would show the wrong length.
 */
internal class PcmStream(private val output: OutputStream) : Closeable {
  private var samples = 0L

  init {
    output.write(element(0x1A45DFA3, element(0x4282, "matroska".toByteArray())))
    output.write(id(0x18538067) + UNKNOWN_SIZE)
    // Block times count milliseconds.
    output.write(element(0x1549A966, element(0x2AD7B1, number(1_000_000))))
    val audio = element(0xB5, ByteBuffer.allocate(8).putDouble(24_000.0).array()) +
      element(0x9F, number(1)) + element(0x6264, number(16))
    val track = element(0xD7, number(1)) + element(0x73C5, number(1)) + element(0x83, number(2)) +
      element(0x86, "A_PCM/INT/LIT".toByteArray())
    output.write(element(0x1654AE6B, element(0xAE, track + element(0xE1, audio))))
  }

  fun write(pcm: ByteArray, count: Int) {
    val block = byteArrayOf(0x81.toByte(), 0, 0, 0x80.toByte()) + pcm.copyOf(count)
    val time = number(samples * 1000 / 24_000)
    output.write(element(0x1F43B675, element(0xE7, time) + element(0xA3, block)))
    samples += count / 2
  }

  override fun close() = output.close()

  private fun id(value: Int): ByteArray =
    ByteBuffer.allocate(4).putInt(value).array().dropWhile { it == 0.toByte() }.toByteArray()

  private fun number(value: Long): ByteArray = ByteBuffer.allocate(8).putLong(value).array()

  private fun number(value: Int): ByteArray = number(value.toLong())

  private fun element(id: Int, content: ByteArray): ByteArray = ByteArrayOutputStream().apply {
    write(id(id))
    write(ByteBuffer.allocate(4).putInt(content.size or 0x10000000).array())
    write(content)
  }.toByteArray()

  private companion object {
    val UNKNOWN_SIZE = byteArrayOf(0x01) + ByteArray(7) { 0xFF.toByte() }
  }
}
