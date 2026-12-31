package expo.modules.t3voicetranscription

import android.content.Context
import java.io.Closeable

internal object SmartTurnNative {
  @JvmStatic external fun open(model: ByteArray): Long
  @JvmStatic external fun finished(handle: Long, audio: FloatArray): Float
  @JvmStatic external fun close(handle: Long)
}

/** Smart Turn v3.2 by Pipecat (9 MB, BSD 2-Clause). It listens to how something was said. */
internal class SmartTurn(context: Context) : Closeable {
  private val handle: Long

  init {
    check(PhononNative.available) { "Live calls need a newer phone." }
    handle = SmartTurnNative.open(context.assets.open("live/smart-turn.onnx").use { it.readBytes() })
  }

  fun finished(audio: FloatArray) = SmartTurnNative.finished(handle, audio)

  override fun close() = SmartTurnNative.close(handle)
}
