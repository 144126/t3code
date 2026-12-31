package expo.modules.t3voicetranscription

import android.media.AudioFormat
import android.media.MediaFormat
import android.net.Uri
import androidx.media3.common.MimeTypes
import androidx.media3.datasource.ByteArrayDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.exoplayer.MediaExtractorCompat
import androidx.media3.extractor.DefaultExtractorsFactory
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class PcmStreamTest {
  @Test
  fun isReadByTheAppsPlayer() {
    val blocks = List(20) { block -> ByteArray(4800) { (block + it).toByte() } }
    val output = ByteArrayOutputStream()
    PcmStream(output).use { stream -> blocks.forEach { stream.write(it, it.size) } }

    val extractor = MediaExtractorCompat(
      DefaultExtractorsFactory(),
      DataSource.Factory { ByteArrayDataSource(output.toByteArray()) }
    )
    extractor.setDataSource(Uri.parse("content://app.phonon/reply"), 0)
    assertEquals(1, extractor.trackCount)
    val format = extractor.getTrackFormat(0)
    assertEquals(MimeTypes.AUDIO_RAW, format.getString(MediaFormat.KEY_MIME))
    assertEquals(24_000, format.getInteger(MediaFormat.KEY_SAMPLE_RATE))
    assertEquals(1, format.getInteger(MediaFormat.KEY_CHANNEL_COUNT))
    assertEquals(AudioFormat.ENCODING_PCM_16BIT, format.getInteger(MediaFormat.KEY_PCM_ENCODING))
    // Its length is unknown while it is being made, so the lock screen shows none.
    assertFalse(format.containsKey(MediaFormat.KEY_DURATION))

    extractor.selectTrack(0)
    val buffer = ByteBuffer.allocate(8192)
    for ((index, block) in blocks.withIndex()) {
      assertEquals(index * 100_000L, extractor.sampleTime)
      buffer.clear()
      val size = extractor.readSampleData(buffer, 0)
      assertArrayEquals(block, buffer.array().copyOf(size))
      extractor.advance()
    }
    assertEquals(-1L, extractor.sampleTime)
    extractor.release()
  }
}
