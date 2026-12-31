package expo.modules.t3voicetranscription

import android.content.Context
import android.os.Build
import android.system.Os
import android.util.Log
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.io.RandomAccessFile
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import kotlin.math.min

internal const val PHONON_BYTES_PER_SECOND = 24_000 * 2
/** Loudness is measured over this much audio, as often as the read-aloud meter moves. */
private const val LEVEL_BYTES = PHONON_BYTES_PER_SECOND / 20
private const val IDLE_MINUTES = 2L

internal fun interface PcmSink {
  /** Returns false to stop speaking. */
  fun write(pcm: ByteArray): Boolean
}

internal object PhononNative {
  /** The engine is built for processors with these instructions, which phones have since 2018. */
  val available: Boolean by lazy {
    "arm64-v8a" in Build.SUPPORTED_ABIS && runCatching {
      val features = File("/proc/cpuinfo").readLines().first { it.startsWith("Features") }.split(' ')
      check("asimddp" in features && "asimdhp" in features)
      System.loadLibrary("t3phonon")
    }.isSuccess
  }

  @JvmStatic external fun open(dir: String): Long
  @JvmStatic external fun speak(handle: Long, voice: String, line: String, sink: PcmSink)
  @JvmStatic external fun close(handle: Long)
}

internal data class PhononProgress(val ends: List<Double>, val levels: List<Float>, val done: Boolean)

/** One reply's speech, written to a file by the voice while the player already reads it. */
internal class PhononReading(private val file: File) : PcmSink, Closeable {
  private val lock = Object()
  private val output = file.outputStream()
  private var size = 0L
  private val ends = mutableListOf<Double>()
  private val levels = mutableListOf<Float>()
  private var finished = false
  private var closed = false
  private var failure: IOException? = null
  private var square = 0.0
  private var measured = 0

  override fun write(pcm: ByteArray): Boolean = synchronized(lock) {
    if (closed) return false
    output.write(pcm)
    size += pcm.size
    for (i in 0 until pcm.size - 1 step 2) {
      val sample = ((pcm[i].toInt() and 255) or (pcm[i + 1].toInt() shl 8)) / 32768.0
      square += sample * sample
      measured += 2
      if (measured == LEVEL_BYTES) {
        levels += (square / (LEVEL_BYTES / 2)).toFloat()
        square = 0.0
        measured = 0
      }
    }
    lock.notifyAll()
    true
  }

  fun lineEnded() = synchronized(lock) {
    ends += size.toDouble() / PHONON_BYTES_PER_SECOND
    lock.notifyAll()
  }

  fun finish(error: IOException? = null) = synchronized(lock) {
    failure = error
    finished = true
    output.close()
    lock.notifyAll()
  }

  /** Waits for a line after the first [lines], then reports what followed them. */
  fun progress(lines: Int, levelsAfter: Int): PhononProgress = synchronized(lock) {
    while (ends.size <= lines && !finished && !closed) lock.wait()
    failure?.let { throw it }
    PhononProgress(ends.drop(lines), levels.drop(levelsAfter), finished || closed)
  }

  /** Copies the audio from [seconds] on to [target] as it is made, until it ends. */
  fun play(seconds: Double, target: OutputStream) {
    var position = (seconds * PHONON_BYTES_PER_SECOND).toLong() / 2 * 2
    val buffer = ByteArray(LEVEL_BYTES * 2)
    PcmStream(target).use { stream ->
      RandomAccessFile(file, "r").use { input ->
        while (true) {
          val count = synchronized(lock) {
            while (size <= position && !finished && !closed) lock.wait()
            if (closed) return
            failure?.let { if (size <= position) throw it }
            min(buffer.size.toLong(), size - position).toInt()
          }
          if (count <= 0) return
          input.seek(position)
          input.readFully(buffer, 0, count)
          stream.write(buffer, count)
          position += count
        }
      }
    }
  }

  override fun close(): Unit = synchronized(lock) {
    closed = true
    file.delete()
    lock.notifyAll()
  }
}

/**
 * Phonon 13M by Gradium (22 MB, English, CC BY-NC 4.0), bundled in the app and run on the phone's
 * processor. One reply is read at a time.
 */
internal class PhononSpeech private constructor(private val context: Context) {
  private val voice = Executors.newSingleThreadExecutor {
    Thread(it, "phonon").apply { priority = Thread.MAX_PRIORITY }
  }
  private val idle = ScheduledThreadPoolExecutor(1).apply { removeOnCancelPolicy = true }
  private var sleep: ScheduledFuture<*>? = null
  private var handle = 0L

  @Volatile private var current: Pair<String, PhononReading>? = null

  fun reading(id: String): PhononReading? = current?.takeIf { it.first == id }?.second

  /** Loads the model and voice before the first reply, off the caller's thread. */
  fun prepare(name: String) = voice.execute {
    runCatching { PhononNative.speak(open(), name, "") { true } }
    rest()
  }

  @Synchronized
  fun start(id: String, lines: List<String>, name: String) {
    current?.second?.close()
    val folder = File(context.cacheDir, "phonon-speech").apply {
      deleteRecursively()
      mkdirs()
    }
    val reading = PhononReading(File(folder, "$id.pcm"))
    current = id to reading
    voice.execute {
      val outcome = runCatching {
        val engine = open()
        for (line in lines) {
          var more = true
          PhononNative.speak(engine, name, line) { pcm -> reading.write(pcm).also { more = it } }
          if (!more) break
          reading.lineEnded()
        }
      }
      reading.finish(outcome.exceptionOrNull()?.let { it as? IOException ?: IOException(it) })
      rest()
    }
  }

  /** Speaks one line of a live call after the lines before it; [done] is called even if it fails. */
  fun say(name: String, line: String, sink: PcmSink, done: () -> Unit) = voice.execute {
    runCatching { PhononNative.speak(open(), name, line, sink) }
      .onFailure { Log.w("T3Phonon", "Could not speak", it) }
    done()
    rest()
  }

  @Synchronized
  fun stop(id: String) {
    reading(id)?.close() ?: return
    current = null
  }

  private fun open(): Long {
    sleep?.cancel(false)
    if (handle == 0L) {
      // More threads than the phone's fast cores slow the voice down.
      Os.setenv("RAYON_NUM_THREADS", "2", true)
      handle = PhononNative.open(files().path)
    }
    return handle
  }

  /** Gives the model's memory back when nothing has been read for a while. */
  private fun rest() {
    sleep?.cancel(false)
    sleep = idle.schedule({
      voice.execute {
        PhononNative.close(handle)
        handle = 0
      }
    }, IDLE_MINUTES, TimeUnit.MINUTES)
  }

  /** The engine reads the model by path, so its files are copied out of the app once. */
  private fun files(): File {
    val version = context.assets.open("phonon/version").bufferedReader().use { it.readText() }
    val root = File(context.noBackupFilesDir, "phonon")
    val folder = File(root, version)
    if (folder.isDirectory) return folder
    root.deleteRecursively()
    val part = File(root, "part")
    copy("phonon", part)
    if (!part.renameTo(folder)) throw IOException("Could not unpack the voice.")
    return folder
  }

  private fun copy(asset: String, target: File) {
    val children = context.assets.list(asset).orEmpty()
    if (children.isEmpty()) {
      context.assets.open(asset).use { input -> target.outputStream().use { input.copyTo(it) } }
    } else {
      target.mkdirs()
      for (child in children) copy("$asset/$child", File(target, child))
    }
  }

  companion object {
    @Volatile private var instance: PhononSpeech? = null

    fun get(context: Context): PhononSpeech = instance ?: synchronized(this) {
      instance ?: PhononSpeech(context.applicationContext).also { instance = it }
    }
  }
}
