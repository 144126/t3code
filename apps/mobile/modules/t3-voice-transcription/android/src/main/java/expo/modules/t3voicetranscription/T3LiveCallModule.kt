package expo.modules.t3voicetranscription

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.channels.Channel
import org.json.JSONArray

/** What the button and the app's JavaScript tell each other. Used on the main thread. */
internal object LiveCalls {
  var service: LiveCallService? = null
  var labels = LiveLabels("", "", "", "")
  var react: ReactContext? = null
  var appOpen = true
  var openThread: String? = null
  /** The thread the call is in, once it is known. */
  var thread: String? = null
  private var calling = false
  private var picking = false
  private var awake = false

  val events = Channel<Map<String, Any?>>(Channel.UNLIMITED)

  fun threadOnScreen() = openThread.takeIf { appOpen }

  /** React Native stops its clocks behind other apps, except while one of its tasks runs. */
  private fun wake() {
    val context = react ?: return
    if (awake) return
    awake = true
    HeadlessJsTaskContext.getInstance(context)
      .startTask(HeadlessJsTaskConfig("T3LiveCall", Arguments.createMap(), 0, true))
  }

  private fun rest() {
    if (!awake || calling || picking) return
    awake = false
    events.trySend(mapOf("type" to "rest"))
  }

  fun callStarted(target: String?) {
    calling = true
    thread = target
    wake()
    events.trySend(mapOf("type" to "call", "thread" to target))
  }

  fun said(text: String) {
    events.trySend(mapOf("type" to "said", "text" to text))
  }

  fun callEnded() {
    if (!calling) return
    calling = false
    thread = null
    events.trySend(mapOf("type" to "end"))
    rest()
  }

  fun pickerOpen(open: Boolean) {
    picking = open
    if (open) {
      wake()
      events.trySend(mapOf("type" to "threads"))
    } else {
      // Picking a thread closes the picker just before its call starts.
      Handler(Looper.getMainLooper()).post(::rest)
    }
  }

  private fun saved(context: Context) = context.getSharedPreferences("live-call", Context.MODE_PRIVATE)

  fun setThreads(context: Context, list: List<Map<String, String>>) {
    saved(context).edit().putString("threads", JSONArray(list.map { org.json.JSONObject(it) }).toString()).apply()
    service?.showThreads()
  }

  fun threads(context: Context): List<LiveThread> {
    val list = JSONArray(saved(context).getString("threads", "[]"))
    return List(list.length()) {
      val entry = list.getJSONObject(it)
      LiveThread(entry.getString("key"), entry.getString("title"), entry.optString("detail"))
    }
  }
}

class T3LiveCallModule : Module() {
  private val context get() = requireNotNull(appContext.reactContext)
  private val supported get() = Build.VERSION.SDK_INT >= 31 && PhononNative.available

  override fun definition() = ModuleDefinition {
    Name("T3LiveCall")

    Constant("available") { supported }

    Function("canFloat") { Settings.canDrawOverlays(context) }

    Function("askToFloat") {
      val page = Intent(
        Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
        Uri.parse("package:${context.packageName}")
      )
      context.startActivity(page.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    /** Shows the button. False when a permission is missing. */
    AsyncFunction("show") { labels: Map<String, String> ->
      val microphone = context.checkSelfPermission(Manifest.permission.RECORD_AUDIO)
      if (!supported || !Settings.canDrawOverlays(context) || microphone != PackageManager.PERMISSION_GRANTED) {
        return@AsyncFunction false
      }
      LiveCalls.labels = LiveLabels(
        labels.getValue("start"),
        labels.getValue("end"),
        labels.getValue("newThread"),
        labels.getValue("notification")
      )
      LiveCalls.react = context as? ReactContext
      if (Build.VERSION.SDK_INT >= 31) LiveCallService.start(context)
      true
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("hide") {
      if (Build.VERSION.SDK_INT >= 31) LiveCallService.stop(context)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("setOpenThread") { key: String? -> LiveCalls.openThread = key }
      .runOnQueue(Queues.MAIN)

    AsyncFunction("setThreads") { threads: List<Map<String, String>> ->
      LiveCalls.setThreads(context, threads)
    }.runOnQueue(Queues.MAIN)

    /** The thread a call without one went to. */
    AsyncFunction("setCallThread") { key: String ->
      LiveCalls.thread = key
      if (Build.VERSION.SDK_INT >= 31) LiveCalls.service?.showThreads()
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("say") { line: String, voice: String, speed: Float ->
      if (Build.VERSION.SDK_INT >= 31) LiveCalls.service?.say(line, voice, speed)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("working") { value: Boolean ->
      if (Build.VERSION.SDK_INT >= 31) LiveCalls.service?.working(value)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("next") Coroutine { -> LiveCalls.events.receive() }

    OnActivityEntersForeground { LiveCalls.appOpen = true }
    OnActivityEntersBackground { LiveCalls.appOpen = false }
  }
}
