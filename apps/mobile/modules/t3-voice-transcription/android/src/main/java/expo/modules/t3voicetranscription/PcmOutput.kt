package expo.modules.t3voicetranscription

import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel

internal interface PcmOutput : AutoCloseable {
  suspend fun write(buffer: ByteArray, count: Int)

  fun finish()
}

/** Holds captured audio until the model reads it. A slow phone falls behind without losing words. */
internal class PcmQueue : PcmOutput {
  private val queue = Channel<ByteArray>(Channel.UNLIMITED)
  val chunks: ReceiveChannel<ByteArray> get() = queue

  override suspend fun write(buffer: ByteArray, count: Int) = queue.send(buffer.copyOf(count))

  override fun finish() {
    queue.close()
  }

  override fun close() = queue.cancel()
}

internal inline fun requireCompleteAudio(condition: Boolean, message: () -> String) {
  if (!condition) throw VoiceTranscriptionException("incomplete-audio", message())
}
