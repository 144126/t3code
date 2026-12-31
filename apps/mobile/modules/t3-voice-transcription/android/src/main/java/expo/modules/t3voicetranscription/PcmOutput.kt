package expo.modules.t3voicetranscription

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.channels.produce
import kotlinx.coroutines.flow.first

private const val CHUNK = 32_000

/** Reads a recording from its file while it is still being made, so a slow phone loses no words. */
@OptIn(ExperimentalCoroutinesApi::class)
internal fun CoroutineScope.capturedPcm(capture: LivePcmCapture): ReceiveChannel<ByteArray> =
  produce(Dispatchers.IO) {
    var sent = 0L
    var progress = capture.progress.first { it.bytes > 0 || it.finished }
    if (progress.bytes > 0) {
      capture.file.inputStream().use { input ->
        while (true) {
          while (sent < progress.bytes) {
            val chunk = ByteArray(minOf(CHUNK.toLong(), progress.bytes - sent).toInt())
            var read = 0
            while (read < chunk.size) {
              val count = input.read(chunk, read, chunk.size - read)
              requireCompleteAudio(count > 0) { "The recording is shorter than it should be." }
              read += count
            }
            send(chunk)
            sent += chunk.size
          }
          if (progress.finished) break
          progress = capture.progress.first { it.bytes > sent || it.finished }
        }
      }
    }
    capture.awaitFinished()
  }

internal inline fun requireCompleteAudio(condition: Boolean, message: () -> String) {
  if (!condition) throw VoiceTranscriptionException("incomplete-audio", message())
}
