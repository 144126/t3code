package expo.modules.t3voicetranscription

import android.content.ContentProvider
import android.content.ContentValues
import android.net.Uri
import android.os.ParcelFileDescriptor
import java.io.FileNotFoundException
import java.io.IOException
import kotlin.concurrent.thread

/** Lets the app's own audio player read speech while it is still being made. */
class PhononAudioProvider : ContentProvider() {
  override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
    val reading = uri.lastPathSegment?.let { PhononSpeech.get(requireNotNull(context)).reading(it) }
      ?: throw FileNotFoundException("This speech is no longer available.")
    val from = uri.getQueryParameter("at")?.toDoubleOrNull() ?: 0.0
    val (source, target) = ParcelFileDescriptor.createReliablePipe()
    thread(name = "phonon-audio") {
      try {
        reading.play(from, ParcelFileDescriptor.AutoCloseOutputStream(target))
      } catch (_: IOException) {
        // The player closed its end, or the voice failed, which `progress` reports.
      }
    }
    return source
  }

  override fun onCreate() = true
  override fun getType(uri: Uri) = "audio/x-matroska"
  override fun query(
    uri: Uri,
    projection: Array<String>?,
    selection: String?,
    selectionArgs: Array<String>?,
    sortOrder: String?
  ) = null
  override fun insert(uri: Uri, values: ContentValues?) = null
  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<String>?) = 0
  override fun update(
    uri: Uri,
    values: ContentValues?,
    selection: String?,
    selectionArgs: Array<String>?
  ) = 0
}
