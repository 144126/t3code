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
 * Keeps the button on screen and the call going over other apps. Android only lets the microphone
 * run there for a service that started while the app was open, so it starts with the button.
 */
@RequiresApi(31)
class LiveCallService : Service() {
  private var overlay: LiveCallOverlay? = null
  private var call: LiveCall? = null
  private val awake by lazy {
    getSystemService(PowerManager::class.java)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "t3code:live-call")
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == HANG_UP) {
      end()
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
        onTap = { if (call == null) begin(LiveCalls.threadOnScreen()) else end() },
        onPicker = LiveCalls::pickerOpen,
        onPick = ::begin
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
    val builder = Notification.Builder(this, CHANNEL)
      .setSmallIcon(if (icon != 0) icon else android.R.drawable.ic_btn_speak_now)
      .setContentTitle(LiveCalls.labels.notification)
      .setContentIntent(open)
      .setOngoing(true)
    if (call != null) {
      val hangUp = PendingIntent.getService(
        this,
        1,
        Intent(this, LiveCallService::class.java).setAction(HANG_UP),
        PendingIntent.FLAG_IMMUTABLE
      )
      builder.addAction(Notification.Action.Builder(null, LiveCalls.labels.end, hangUp).build())
    }
    return builder.build()
  }

  private fun refreshNotification() =
    getSystemService(NotificationManager::class.java).notify(NOTIFICATION, notification())

  /** Starts a call, or takes the one that is on to another thread. */
  @Suppress("TooGenericExceptionCaught")
  private fun begin(thread: String?) {
    LiveCalls.callStarted(thread)
    if (call == null) {
      try {
        call = LiveCall(
          this,
          onState = { state, level -> overlay?.show(true, state, level) },
          onSaid = LiveCalls::said,
          onError = ::fail
        )
        awake.acquire()
        overlay?.show(true, LiveState.LISTENING, 0f)
        refreshNotification()
      } catch (error: Exception) {
        fail(error)
      }
    } else {
      call?.quiet()
    }
    showThreads()
  }

  private fun fail(error: Throwable) {
    Toast.makeText(this, error.message ?: error.toString(), Toast.LENGTH_LONG).show()
    end()
  }

  fun end() {
    call?.close()
    call = null
    if (awake.isHeld) awake.release()
    overlay?.show(false, LiveState.LISTENING, 0f)
    LiveCalls.callEnded()
    if (overlay != null) refreshNotification()
    showThreads()
  }

  fun say(line: String, voice: String, speed: Float) = call?.say(line, voice, speed)

  fun working(value: Boolean) {
    call?.working = value
  }

  fun showThreads() = overlay?.setThreads(LiveCalls.threads(this), LiveCalls.thread)

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    overlay?.refit()
  }

  override fun onDestroy() {
    if (call != null) end()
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
