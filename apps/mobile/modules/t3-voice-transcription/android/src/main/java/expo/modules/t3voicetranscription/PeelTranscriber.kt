package expo.modules.t3voicetranscription

import android.content.Context
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineTransducerModelConfig
import java.io.Closeable
import java.io.File
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

private const val SAMPLE_RATE = 16000
private const val SHORTEST_PIECE = 15 * SAMPLE_RATE
private const val LONGEST_PIECE = 25 * SAMPLE_RATE
private const val QUIET_WINDOW = SAMPLE_RATE / 5

/** Peel Listen 1 (46 MB, English), bundled in the app and run on the phone's processor. */
internal class PeelTranscriber(context: Context) : Closeable {
  private val recognizer: OfflineRecognizer

  init {
    // Peel's own low-memory.cfg. The engine reads it by path, not from the app's assets.
    val settings = File(context.cacheDir, "peel-low-memory.cfg")
    settings.writeText("EnableCpuMemArena=0\nEnableMemPattern=0\n")
    recognizer = OfflineRecognizer(
      context.assets,
      OfflineRecognizerConfig().apply {
        modelConfig = OfflineModelConfig().apply {
          transducer = OfflineTransducerModelConfig(
            encoder = "peel/encoder.int8.onnx",
            decoder = "peel/decoder.int8.onnx",
            joiner = "peel/joiner.int8.onnx"
          )
          tokens = "peel/tokens.txt"
          modelType = "transducer"
          numThreads = 3
          provider = "cpu:${settings.path}"
        }
        decodingMethod = "modified_beam_search"
        maxActivePaths = 4
      }
    )
  }

  /** Reads until the audio ends, working through long recordings while they are still going. */
  suspend fun transcribe(chunks: ReceiveChannel<ByteArray>): String {
    val text = transcribePieces(chunks, ::decode)
    if (text.isEmpty()) {
      throw VoiceTranscriptionException("no-speech", "No speech was detected.")
    }
    return text
  }

  private fun decode(samples: FloatArray): String {
    val stream = recognizer.createStream()
    try {
      // The model needs at least one second.
      stream.acceptWaveform(samples.copyOf(maxOf(samples.size, SAMPLE_RATE)), SAMPLE_RATE)
      recognizer.decode(stream)
      return tidyPeelText(recognizer.getResult(stream).text)
    } finally {
      stream.release()
    }
  }

  override fun close() = recognizer.release()
}

/** The model skips words past 30 seconds, so longer audio is cut at its quietest moment. */
internal suspend fun transcribePieces(
  chunks: ReceiveChannel<ByteArray>,
  decode: (FloatArray) -> String
): String {
  val texts = mutableListOf<String>()
  var pending = FloatArray(LONGEST_PIECE * 2)
  var size = 0

  suspend fun take(count: Int) {
    currentCoroutineContext().ensureActive()
    texts += decode(pending.copyOf(count))
    pending.copyInto(pending, 0, count, size)
    size -= count
  }

  for (chunk in chunks) {
    val count = chunk.size / 2
    if (size + count > pending.size) pending = pending.copyOf((size + count) * 2)
    for (i in 0 until count) {
      val sample = (chunk[i * 2].toInt() and 255) or (chunk[i * 2 + 1].toInt() shl 8)
      pending[size++] = sample / 32768f
    }
    while (size > LONGEST_PIECE) take(quietestCut(pending))
  }
  if (size > 0) take(size)
  return texts.filter { it.isNotEmpty() }.joinToString(" ")
}

internal fun quietestCut(samples: FloatArray): Int {
  val start = (SHORTEST_PIECE until LONGEST_PIECE - QUIET_WINDOW step QUIET_WINDOW / 2).minBy {
    var energy = 0.0
    for (i in it until it + QUIET_WINDOW) energy += samples[i] * samples[i]
    energy
  }
  return start + QUIET_WINDOW / 2
}

private val marks = Regex("<[^<> ]+>")

/** The model writes marks: "hey <cap> peel <cap> <,>" becomes "Hey Peel,". */
internal fun tidyPeelText(text: String): String {
  val words = mutableListOf<String>()
  for (word in marks.replace(text) { " ${it.value} " }.split(' ').filter { it.isNotEmpty() }) {
    val last = words.lastIndex
    when (word) {
      "<cap>" -> if (last >= 0) {
        val letter = words[last].indexOfFirst { it in 'a'..'z' }
        if (letter >= 0) {
          words[last] = words[last].replaceRange(letter, letter + 1, words[last][letter].uppercase())
        }
      }
      "<upp>" -> if (last >= 0) words[last] = words[last].uppercase()
      "<.>", "<,>", "<?>" -> if (last >= 0) words[last] += word[1]
      "<unk>" -> Unit
      else -> words += word
    }
  }
  return words.joinToString(" ")
}
