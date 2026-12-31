package expo.modules.t3voicetranscription

import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.toList
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LivePcmCaptureTest {
  private class Source : PcmCaptureSource {
    override val capacityBytes = 32000
    val chunks = Channel<ByteArray>(Channel.UNLIMITED)
    val reading = Channel<Unit>(Channel.UNLIMITED)
    var released = false

    override fun start() = Unit

    override suspend fun read(buffer: ByteArray, blocking: Boolean): Int {
      reading.send(Unit)
      val chunk = if (blocking) chunks.receive() else chunks.tryReceive().getOrNull() ?: return 0
      chunk.copyInto(buffer)
      return chunk.size
    }

    override fun stop() = Unit

    override fun release() {
      released = true
    }
  }

  @Test fun transcribesDuringCaptureAndDrainsTheShortTailAfterStop() = runTest {
    val source = Source()
    val file = File.createTempFile("live-capture-test-", ".pcm")
    val first = ByteArray(3200) { (it % 251).toByte() }
    val tail = byteArrayOf(1, 2, 3, 4, 5, 6)
    val capture = LivePcmCapture(source, file)
    try {
      capture.start(this, 300.0) {}
      val audio = capturedPcm(capture)
      source.chunks.send(first)
      assertArrayEquals(first, audio.receive())
      assertTrue(capture.isRecording)
      source.reading.receive()
      source.reading.receive()

      val stopped = async(start = CoroutineStart.UNDISPATCHED) { capture.stop() }
      source.chunks.send(tail)
      stopped.await()
      assertTrue(source.released)
      assertFalse(capture.isRecording)
      assertArrayEquals(tail, audio.toList().fold(ByteArray(0)) { all, chunk -> all + chunk })
      assertArrayEquals(first + tail, file.readBytes())
    } finally {
      capture.cancel()
      file.delete()
    }
  }

  @Test fun durationLimitDrainsQueuedPcmBeforeReleasingTheMicrophone() = runTest {
    val source = Source()
    val file = File.createTempFile("live-capture-test-", ".pcm")
    val expected = ByteArray(6400) { (it % 251).toByte() } + byteArrayOf(42, 0)
    val capture = LivePcmCapture(source, file)
    val stopped = CompletableDeferred<Unit>()
    try {
      source.chunks.send(expected.copyOfRange(0, 3200))
      source.chunks.send(expected.copyOfRange(3200, 6400))
      source.chunks.send(expected.copyOfRange(6400, expected.size))
      capture.start(this, 0.1) { stopped.complete(Unit) }
      stopped.await()
      assertTrue(source.released)
      // The model can finish loading after the person stopped talking.
      val audio = capturedPcm(capture).toList().fold(ByteArray(0)) { all, chunk -> all + chunk }
      assertArrayEquals(expected, audio)
    } finally {
      capture.cancel()
      file.delete()
    }
  }

  @Test fun aCancelledRecordingFailsItsReader() = runTest {
    val source = Source()
    val file = File.createTempFile("live-capture-test-", ".pcm")
    val capture = LivePcmCapture(source, file)
    try {
      capture.start(this, 300.0) {}
      val read = async { runCatching { coroutineScope { capturedPcm(capture).toList() } } }
      source.chunks.send(ByteArray(3200))
      source.reading.receive()
      source.reading.receive()
      capture.cancel()
      assertTrue(read.await().isFailure)
      assertTrue(source.released)
      assertTrue(capture.isFinished)
    } finally {
      file.delete()
    }
  }

  @Test fun abortDuringBlockingReadDoesNotReportMicrophoneError() = runBlocking(
    Dispatchers.IO
  ) {
    val enteredRead = CountDownLatch(1)
    val unblocked = CountDownLatch(1)
    val source = object : PcmCaptureSource {
      override val capacityBytes = 32000

      override fun start() = Unit

      override suspend fun read(buffer: ByteArray, blocking: Boolean): Int {
        enteredRead.countDown()
        // Models AOSP AudioRecord.read(READ_BLOCKING) returning 0 when interrupted by stop().
        assertTrue(unblocked.await(5, TimeUnit.SECONDS))
        return 0
      }

      override fun stop() {
        unblocked.countDown()
      }

      override fun release() = Unit
    }
    val file = File.createTempFile("live-capture-abort-test-", ".pcm")
    val capture = LivePcmCapture(source, file)
    val callbacks = mutableListOf<Throwable?>()
    try {
      capture.start(this, 300.0) { callbacks.add(it) }
      assertTrue(enteredRead.await(5, TimeUnit.SECONDS))
      capture.cancel()
      assertEquals(emptyList<Throwable?>(), callbacks)
      capture.stop()
    } finally {
      capture.cancel()
      file.delete()
    }
  }
}
