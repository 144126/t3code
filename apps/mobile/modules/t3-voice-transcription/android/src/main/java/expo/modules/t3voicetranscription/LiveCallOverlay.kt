package expo.modules.t3voicetranscription

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.content.res.ColorStateList
import android.text.TextUtils
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.view.WindowManager.LayoutParams
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.annotation.RequiresApi
import kotlin.math.hypot
import kotlin.math.roundToInt

private const val INK = 0xFF111111.toInt()
private const val PANEL = 0xE6111111.toInt()
private const val EDGE = 0x33FFFFFF
private const val CHOSEN = 0xFF333333.toInt()
private const val QUIET = 0xFFBDBDBD.toInt()
private const val LIVE = 0xFFD92D20.toInt()

internal data class LiveThread(val key: String, val title: String, val detail: String)

internal data class LiveCallRow(
  val id: Int,
  val thread: String?,
  val title: String,
  val detail: String,
  val muted: Boolean
)

internal data class LiveLabels(
  val start: String,
  val end: String,
  val newThread: String,
  val notification: String,
  val calls: String,
  val mute: String,
  val unmute: String,
  val endCall: String
)

/** The floating button and the thread picker beside it, over every app. */
@RequiresApi(31)
@SuppressLint("ClickableViewAccessibility")
internal class LiveCallOverlay(
  private val context: Context,
  private val labels: LiveLabels,
  private val onTap: () -> Unit,
  private val onPicker: (Boolean) -> Unit,
  private val onPick: (String?) -> Unit,
  private val onMute: (Int, Boolean) -> Unit,
  private val onEnd: (Int) -> Unit
) {
  private val windows = context.getSystemService(WindowManager::class.java)
  private val saved = context.getSharedPreferences("live-call", Context.MODE_PRIVATE)
  private val density = context.resources.displayMetrics.density
  private val size = dp(56)
  private val gap = dp(8)
  private val button = LiveButton(context)
  private val at = window(size, size)
  private var picker: View? = null

  private fun dp(value: Int) = (value * density).roundToInt()

  init {
    button.contentDescription = labels.start
    button.setOnTouchListener(Drag())
    button.setOnClickListener { onTap() }
    button.setOnLongClickListener {
      openPicker()
      true
    }
    place()
    windows.addView(button, at)
  }

  private fun window(width: Int, height: Int) = LayoutParams(
    width,
    height,
    LayoutParams.TYPE_APPLICATION_OVERLAY,
    LayoutParams.FLAG_NOT_FOCUSABLE or LayoutParams.FLAG_LAYOUT_IN_SCREEN or
      LayoutParams.FLAG_LAYOUT_NO_LIMITS,
    PixelFormat.TRANSLUCENT
  ).apply {
    gravity = Gravity.TOP or Gravity.LEFT
    setFitInsetsTypes(0)
  }

  /** Where the button may be: the screen without its bars and cut-outs. */
  private fun room(): Rect {
    val metrics = windows.currentWindowMetrics
    val bars = metrics.windowInsets.getInsetsIgnoringVisibility(
      android.view.WindowInsets.Type.systemBars() or android.view.WindowInsets.Type.displayCutout()
    )
    return Rect(
      bars.left + gap,
      bars.top + gap,
      metrics.bounds.width() - bars.right - gap,
      metrics.bounds.height() - bars.bottom - gap
    )
  }

  /** It is kept as a share of the screen, so it also fits after the phone is turned. */
  private fun place() {
    val room = room()
    at.x = room.left + ((room.width() - size) * saved.getFloat("x", 0f)).roundToInt()
    at.y = room.top + ((room.height() - size) * saved.getFloat("y", 0.55f)).roundToInt()
  }

  fun refit() {
    closePicker()
    place()
    windows.updateViewLayout(button, at)
  }

  fun show(live: Boolean, state: LiveState, level: Float) {
    button.contentDescription = if (live) labels.end else labels.start
    button.show(live, state, level)
  }

  fun remove() {
    closePicker()
    windows.removeView(button)
  }

  private inner class Drag : View.OnTouchListener {
    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private var downX = 0f
    private var downY = 0f
    private var fromX = 0
    private var fromY = 0
    private var moving = false
    private var held = false
    private val hold = Runnable {
      held = true
      button.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
      button.performLongClick()
    }

    override fun onTouch(view: View, event: MotionEvent): Boolean {
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          downX = event.rawX
          downY = event.rawY
          fromX = at.x
          fromY = at.y
          moving = false
          held = false
          button.postDelayed(hold, ViewConfiguration.getLongPressTimeout().toLong())
          button.animate().scaleX(0.94f).scaleY(0.94f).setDuration(80).start()
        }
        MotionEvent.ACTION_MOVE -> {
          val x = event.rawX - downX
          val y = event.rawY - downY
          if (!moving && !held && hypot(x, y) > slop) {
            moving = true
            button.removeCallbacks(hold)
            closePicker()
          }
          if (moving) {
            val room = room()
            at.x = (fromX + x).roundToInt().coerceIn(room.left, room.right - size)
            at.y = (fromY + y).roundToInt().coerceIn(room.top, room.bottom - size)
            windows.updateViewLayout(button, at)
          }
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          button.removeCallbacks(hold)
          button.animate().scaleX(1f).scaleY(1f).setDuration(140).start()
          if (moving) {
            val room = room()
            saved.edit()
              .putFloat("x", (at.x - room.left).toFloat() / (room.width() - size))
              .putFloat("y", (at.y - room.top).toFloat() / (room.height() - size))
              .apply()
          } else if (!held && event.actionMasked == MotionEvent.ACTION_UP) {
            button.performHapticFeedback(HapticFeedbackConstants.CONFIRM)
            if (picker != null) closePicker() else button.performClick()
          }
        }
      }
      return true
    }
  }

  private var threads = emptyList<LiveThread>()
  private var calls = emptyList<LiveCallRow>()

  /** The list may arrive while the picker is open. */
  fun setThreads(next: List<LiveThread>) {
    val changed = next != threads
    threads = next
    if (changed) (picker as? ScrollView)?.let(::fill)
  }

  fun setCalls(next: List<LiveCallRow>) {
    val changed = next != calls
    calls = next
    if (changed) (picker as? ScrollView)?.let(::fill)
  }

  fun openPicker() {
    closePicker()
    val room = room()
    val width = dp(280)
    val height = minOf(dp(8 * 56 + 24), room.height())
    val panel = ScrollView(context).apply {
      background = GradientDrawable().apply {
        setColor(PANEL)
        cornerRadius = dp(24).toFloat()
        setStroke(1, EDGE)
      }
      clipToOutline = true
      isVerticalScrollBarEnabled = false
      overScrollMode = View.OVER_SCROLL_NEVER
      setOnTouchListener { _, event ->
        if (event.action == MotionEvent.ACTION_OUTSIDE) {
          // A tap on the button closes the picker by itself.
          val own = Rect(at.x, at.y, at.x + size, at.y + size)
          if (!own.contains(event.rawX.toInt(), event.rawY.toInt())) post { closePicker() }
        }
        false
      }
    }
    fill(panel)
    panel.measure(
      View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.AT_MOST)
    )
    val onRight = at.x + size / 2 > room.centerX()
    val place = window(width, panel.measuredHeight).apply {
      flags = flags or LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH
      x = if (onRight) at.x - gap - width else at.x + size + gap
      y = (at.y + size / 2 - panel.measuredHeight / 2)
        .coerceIn(room.top, room.bottom - panel.measuredHeight)
    }
    picker = panel
    windows.addView(panel, place)
    panel.alpha = 0f
    panel.translationX = dp(if (onRight) 8 else -8).toFloat()
    panel.animate().alpha(1f).translationX(0f).setDuration(120).start()
    onPicker(true)
  }

  private fun closePicker() {
    val panel = picker ?: return
    picker = null
    windows.removeView(panel)
    onPicker(false)
  }

  private fun fill(panel: ScrollView) {
    val rows = LinearLayout(context).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(dp(8), dp(8), dp(8), dp(8))
    }
    fun line(value: String, sp: Float, colour: Int) = TextView(context).apply {
      text = value
      textSize = sp
      setTextColor(colour)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      includeFontPadding = false
    }
    fun pill(value: String, red: Boolean, click: () -> Unit) = TextView(context).apply {
      text = value
      textSize = 12f
      setTextColor(Color.WHITE)
      includeFontPadding = false
      setPadding(dp(10), dp(6), dp(10), dp(6))
      background = GradientDrawable().apply {
        setColor(if (red) LIVE else CHOSEN)
        cornerRadius = dp(999).toFloat()
      }
      setOnClickListener {
        performHapticFeedback(HapticFeedbackConstants.CONFIRM)
        click()
      }
    }
    if (calls.isNotEmpty()) {
      rows.addView(line(labels.calls, 11f, QUIET).apply {
        setPadding(dp(12), dp(4), dp(12), dp(6))
      })
      for (call in calls) {
        val left = LinearLayout(context).apply {
          orientation = LinearLayout.VERTICAL
          layoutParams = LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f)
        }
        left.addView(line(call.title, 14f, Color.WHITE))
        if (call.detail.isNotEmpty()) left.addView(line(call.detail, 11f, QUIET))
        val mute = pill(if (call.muted) labels.unmute else labels.mute, false) {
          onMute(call.id, !call.muted)
        }
        val end = pill(labels.endCall, true) { onEnd(call.id) }
        val controls = LinearLayout(context).apply {
          orientation = LinearLayout.HORIZONTAL
          gravity = Gravity.CENTER_VERTICAL
          addView(mute)
          addView(end, LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply {
            marginStart = dp(6)
          })
        }
        rows.addView(LinearLayout(context).apply {
          orientation = LinearLayout.HORIZONTAL
          gravity = Gravity.CENTER_VERTICAL
          minimumHeight = dp(56)
          setPadding(dp(12), dp(6), dp(8), dp(6))
          addView(left)
          addView(controls)
        })
      }
    }
    rows.addView(row("+  ${labels.newThread}", null, false) { onPick(null) })
    val active = calls.mapNotNull { it.thread }.toSet()
    for (thread in threads) {
      if (thread.key in active) continue
      rows.addView(row(thread.title, thread.detail, false) { onPick(thread.key) })
    }
    val scrolled = panel.scrollY
    panel.removeAllViews()
    panel.addView(rows)
    panel.post { panel.scrollTo(0, scrolled) }
  }

  private fun row(title: String, detail: String?, chosen: Boolean, pick: () -> Unit): View {
    fun line(value: String, sp: Float, colour: Int) = TextView(context).apply {
      text = value
      textSize = sp
      setTextColor(colour)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      includeFontPadding = false
    }
    val shape = GradientDrawable().apply {
      setColor(if (chosen) CHOSEN else Color.TRANSPARENT)
      cornerRadius = dp(16).toFloat()
    }
    val mask = GradientDrawable().apply {
      setColor(Color.WHITE)
      cornerRadius = dp(16).toFloat()
    }
    return LinearLayout(context).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_VERTICAL
      minimumHeight = dp(52)
      setPadding(dp(12), dp(8), dp(12), dp(8))
      background = RippleDrawable(ColorStateList.valueOf(EDGE), shape, mask)
      addView(line(title, 15f, Color.WHITE))
      if (!detail.isNullOrEmpty()) {
        val below = LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT)
        below.topMargin = dp(4)
        addView(line(detail, 12f, QUIET), below)
      }
      isSelected = chosen
      setOnClickListener {
        performHapticFeedback(HapticFeedbackConstants.CONFIRM)
        closePicker()
        pick()
      }
    }
  }
}

/** Five sound bars in a circle. Red means the call is on and a tap ends it. */
@SuppressLint("ViewConstructor")
private class LiveButton(context: Context) : View(context) {
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val shape = floatArrayOf(0.45f, 0.75f, 1f, 0.7f, 0.4f)
  private val rest = floatArrayOf(0.16f, 0.26f, 0.36f, 0.26f, 0.16f)
  private var live = false
  private var state = LiveState.LISTENING
  private var level = 0f

  init {
    background = ColorDrawable(Color.TRANSPARENT)
    isClickable = true
  }

  fun show(live: Boolean, state: LiveState, target: Float) {
    val next = if (target > level) (level + target) / 2 else level * 0.8f + target * 0.2f
    val moved = kotlin.math.abs(next - level) > 0.01f
    level = next
    if (live == this.live && state == this.state && !moved) return
    this.live = live
    this.state = state
    invalidate()
  }

  override fun onDraw(canvas: Canvas) {
    val middle = width / 2f
    paint.style = Paint.Style.FILL
    paint.color = if (live) LIVE else INK
    canvas.drawCircle(middle, middle, middle, paint)
    // It must also be seen on a black screen.
    paint.style = Paint.Style.STROKE
    paint.strokeWidth = resources.displayMetrics.density
    paint.color = EDGE
    canvas.drawCircle(middle, middle, middle - paint.strokeWidth / 2, paint)
    paint.style = Paint.Style.FILL
    paint.color = Color.WHITE
    val bar = width * 0.064f
    if (live && state == LiveState.WORKING) {
      for (i in -1..1) canvas.drawCircle(middle + i * bar * 2.6f, middle, bar * 0.8f, paint)
      return
    }
    for (i in shape.indices) {
      val height = width * (rest[i] + if (live) shape[i] * 0.28f * level else 0f)
      val left = middle + (i - 2) * bar * 1.75f - bar / 2
      canvas.drawRoundRect(
        left, middle - height / 2, left + bar, middle + height / 2, bar / 2, bar / 2, paint
      )
    }
  }
}
