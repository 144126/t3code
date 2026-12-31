package expo.modules.t3voicetranscription

import android.content.Context
import android.os.PerformanceHintManager
import androidx.annotation.RequiresApi
import java.io.Closeable
import java.io.File

private const val TARGET_NANOS = 50_000_000L

/**
 * Tells the phone that work is coming. Its processor slows down in every quiet moment, and without
 * this a Pixel 8 Pro needs 400 ms instead of 200 to write down five seconds of speech.
 */
@RequiresApi(31)
internal class Hurry(context: Context, private val names: List<String>) : Closeable {
  private val manager = context.getSystemService(PerformanceHintManager::class.java)
  private var threads = emptySet<Int>()
  private var session: PerformanceHintManager.Session? = null

  /** Finds the threads again, as the models start theirs when they load. A native thread is named after its parent. */
  @Synchronized
  fun prepare() {
    val found = File("/proc/self/task").listFiles().orEmpty().filter { task ->
      val name = runCatching { File(task, "comm").readText().trim() }.getOrNull()
      name in names
    }.map { it.name.toInt() }.toSet()
    if (found == threads || found.isEmpty()) return
    close()
    threads = found
    // Not every phone has this, and it is only ever a help.
    session = runCatching { manager?.createHintSession(found.toIntArray(), TARGET_NANOS) }.getOrNull()
  }

  /** The hint is a report that the last piece of work was far too slow. */
  @Synchronized
  fun now() {
    runCatching { session?.reportActualWorkDuration(TARGET_NANOS * 8) }
  }

  @Synchronized
  override fun close() {
    session?.close()
    session = null
    threads = emptySet()
  }
}
