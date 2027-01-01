package expo.modules.t3voicetranscription

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.os.IBinder
import android.os.PowerManager
import android.widget.Toast
import androidx.annotation.RequiresApi

private const val CHANNEL = "live-call"
private const val NOTIFICATION = 7301
private const val HANG_UP = "hang-up"

/**
 * Keeps the button on screen and the calls going over other apps. Android only lets the microphone
 * run there for a service that started while the app was open, so it starts with the button.
 */
@RequiresApi(31)
class LiveCallService : Service() {
  private var overlay: LiveCallOverlay? = null
  private var hub: LiveCall? = null
  private val awake by lazy {
    getSystemService(PowerManager::class.java)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "t3code:live-call")
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == HANG_UP) {
      endAll()
      return START_NOT_STICKY
    }
    getSystemService(NotificationManager::class.java).createNotificationChannel(
      NotificationChannel(CHANNEL, LiveCalls.labels.notification, NotificationManager.IMPORTANCE_LOW)
    )
    startForeground(NOTIFICATION, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
    if (overlay == null) {
      LiveCalls.service = this
      overlay = LiveCallOverlay(
        this,
        LiveCalls.labels,
        onTap = ::tap,
        onPicker = LiveCalls::pickerOpen,
        onPick = ::begin,
        onMute = ::mute,
        onEnd = ::endCall
      )
      showThreads()
    }
    return START_NOT_STICKY
  }

  private fun notification(): Notification {
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
    }
    val icon = resources.getIdentifier("notification_icon", "drawable", packageName)
    val calls = hub?.count ?: 0
    val builder = Notification.Builder(this, CHANNEL)
      .setSmallIcon(if (icon != 0) icon else android.R.drawable.ic_btn_speak_now)
      .setContentTitle(
        if (calls > 1) "${LiveCalls.labels.notification} ($calls)" else LiveCalls.labels.notification
      )
      .setContentIntent(open)
      .setOngoing(true)
    if (calls > 0) {
      val hangUp = PendingIntent.getService(
        this,
        1,
        Intent(this, LiveCallService::class.java).setAction(HANG_UP),
        PendingIntent.FLAG_IMMUTABLE
      )
      val endLabel = if (calls > 1) "${LiveCalls.labels.end} ($calls)" else LiveCalls.labels.end
      builder.addAction(Notification.Action.Builder(null, endLabel, hangUp).build())
    }
    return builder.build()
  }

  private fun refreshNotification() =
    getSystemService(NotificationManager::class.java).notify(NOTIFICATION, notification())

  /** The button taps the call in this thread: end it, or start one here and mute the others. */
  private fun tap() {
    val onScreen = LiveCalls.threadOnScreen()
    if (onScreen != null) {
      begin(onScreen)
      return
    }
    val current = hub
    if (current == null) {
      begin(null)
      return
    }
    if (current.count == 1) current.ids().firstOrNull()?.let(::endCall)
    else overlay?.openPicker()
  }

  /** Starts a call for [thread], or ends that thread's call when one is already on. */
  @Suppress("TooGenericExceptionCaught")
  private fun begin(thread: String?) {
    val existing = hub?.findCallForThread(thread)
    if (existing != null) {
      endCall(existing)
      return
    }
    try {
      val current = hub ?: LiveCall(
        this,
        onState = { state, level -> overlay?.show(true, state, level) },
        onSaid = { id, text -> LiveCalls.said(id, text) },
        onError = ::fail
      ).also {
        hub = it
        overlay?.show(true, LiveState.LISTENING, 0f)
        awake.acquire()
      }
      val id = current.startCall(thread)
      LiveCalls.callStarted(id, thread)
      refreshNotification()
      showThreads()
    } catch (error: Exception) {
      fail(error)
    }
  }

  private fun mute(id: Int, muted: Boolean) {
    hub?.setMuted(id, muted)
    showThreads()
  }

  private fun endCall(id: Int) {
    val current = hub ?: return
    current.endCall(id)
    LiveCalls.callEnded(id)
    if (current.count == 0) {
      endResources(current)
    }
    refreshNotification()
    showThreads()
  }

  private fun endAll() {
    val current = hub
    if (current != null) {
      for (id in current.ids()) LiveCalls.callEnded(id)
      endResources(current)
    }
    refreshNotification()
    showThreads()
  }

  private fun endResources(current: LiveCall) {
    current.close()
    hub = null
    if (awake.isHeld) awake.release()
    overlay?.show(false, LiveState.LISTENING, 0f)
  }

  private fun fail(error: Throwable) {
    Toast.makeText(this, error.message ?: error.toString(), Toast.LENGTH_LONG).show()
    endAll()
  }

  fun say(id: Int, line: String, voice: String, speed: Float) = hub?.say(id, line, voice, speed)

  fun working(id: Int, value: Boolean) {
    hub?.setWorking(id, value)
  }

  fun setCallThread(id: Int, key: String) {
    hub?.setThread(id, key)
    showThreads()
  }

  fun setDictation(active: Boolean) {
    hub?.setDictation(active)
    showThreads()
  }

  fun setHeld(id: Int, held: Boolean) {
    hub?.setHeld(id, held)
  }

  fun showThreads() {
    val threads = LiveCalls.threads(this)
    overlay?.setThreads(threads)
    val current = hub
    if (current == null) {
      overlay?.setCalls(emptyList())
      return
    }
    overlay?.setCalls(
      current.infos().map { info ->
        val thread = threads.firstOrNull { it.key == info.thread }
        LiveCallRow(
          id = info.id,
          thread = info.thread,
          title = thread?.title ?: if (info.thread == null) LiveCalls.labels.newThread else info.thread,
          detail = thread?.detail.orEmpty(),
          muted = info.muted
        )
      }
    )
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    overlay?.refit()
  }

  override fun onDestroy() {
    val current = hub
    if (current != null) {
      for (id in current.ids()) LiveCalls.callEnded(id)
      endResources(current)
    }
    overlay?.remove()
    overlay = null
    LiveCalls.service = null
    super.onDestroy()
  }

  companion object {
    fun start(context: Context) {
      context.startForegroundService(Intent(context, LiveCallService::class.java))
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, LiveCallService::class.java))
    }
  }
}
