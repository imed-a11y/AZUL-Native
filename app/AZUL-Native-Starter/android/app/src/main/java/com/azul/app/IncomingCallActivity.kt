package com.azul.app

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.WindowCompat
import kotlin.math.abs

/**
 * AZUL's native Dynamic-Island-inspired incoming call surface.
 * The layout deliberately has two visual modes: audio and video.
 * Swipe right answers; swipe left rejects.
 */
class IncomingCallActivity : Activity() {
    private var downX = 0f
    private var downY = 0f
    private var handled = false
    private var callId = ""
    private var callerName = "AZUL"
    private var callType = "audio"

    private val purple = Color.rgb(126, 63, 220)
    private val deepPurple = Color.rgb(29, 18, 48)
    private val white = Color.WHITE
    private val muted = Color.rgb(215, 204, 232)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        }
        window.addFlags(
            WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or
                WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
        )
        window.setBackgroundDrawableResource(android.R.color.transparent)
        window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
        window.attributes = window.attributes.apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            width = WindowManager.LayoutParams.MATCH_PARENT
            height = WindowManager.LayoutParams.WRAP_CONTENT
            y = dp(7)
            dimAmount = 0f
        }
        WindowCompat.setDecorFitsSystemWindows(window, false)

        callId = intent.getStringExtra("azul_incoming_call_id").orEmpty()
        callerName = intent.getStringExtra("azul_caller_name")?.takeIf { it.isNotBlank() } ?: "AZUL"
        callType = intent.getStringExtra("azul_call_type")?.lowercase() ?: "audio"
        val isVideo = callType == "video"

        val shell = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(12), dp(9), dp(12), dp(8))
            background = GradientDrawable(
                GradientDrawable.Orientation.LEFT_RIGHT,
                intArrayOf(Color.rgb(24, 16, 43), Color.rgb(39, 20, 66), Color.rgb(17, 25, 49))
            ).apply {
                cornerRadius = dp(30).toFloat()
                setStroke(dp(1), Color.rgb(157, 104, 239))
            }
            elevation = dp(16).toFloat()
        }

        val mainRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutDirection = View.LAYOUT_DIRECTION_LTR
        }

        // AZUL identity mark.
        val brand = TextView(this).apply {
            text = "♥"
            textSize = 25f
            gravity = Gravity.CENTER
            setTextColor(white)
            background = circleDrawable(purple)
        }
        mainRow.addView(brand, LinearLayout.LayoutParams(dp(38), dp(38)).apply { marginEnd = dp(8) })

        // Caller avatar placeholder. A real avatar can be passed later without changing the UI.
        val avatarFrame = FrameLayout(this).apply {
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.rgb(74, 45, 102))
                setStroke(dp(2), Color.rgb(190, 137, 255))
            }
        }
        val initials = TextView(this).apply {
            text = callerInitials(callerName)
            textSize = 19f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setTextColor(white)
        }
        avatarFrame.addView(initials, FrameLayout.LayoutParams(-1, -1))
        val avatarBadge = TextView(this).apply {
            text = if (isVideo) "▣" else "☎"
            textSize = 12f
            gravity = Gravity.CENTER
            setTextColor(white)
            background = circleDrawable(purple)
        }
        avatarFrame.addView(avatarBadge, FrameLayout.LayoutParams(dp(22), dp(22), Gravity.BOTTOM or Gravity.END))
        mainRow.addView(avatarFrame, LinearLayout.LayoutParams(dp(54), dp(54)).apply { marginEnd = dp(9) })

        // Caller and call type.
        val details = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val name = TextView(this).apply {
            text = callerName
            textSize = 17f
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
            typeface = Typeface.DEFAULT_BOLD
            setTextColor(white)
        }
        val verified = TextView(this).apply {
            text = "  ✓"
            textSize = 13f
            typeface = Typeface.DEFAULT_BOLD
            setTextColor(Color.rgb(197, 145, 255))
        }
        val nameRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(name, LinearLayout.LayoutParams(0, -2, 1f))
            addView(verified)
        }
        val typeLine = TextView(this).apply {
            text = if (isVideo) "▣  مكالمة فيديو واردة" else "☎  مكالمة صوتية واردة"
            textSize = 12f
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
            setTextColor(muted)
            setPadding(0, dp(3), 0, 0)
        }
        val liveLine = TextView(this).apply {
            text = "●  متصل الآن"
            textSize = 10f
            setTextColor(Color.rgb(123, 235, 174))
            setPadding(0, dp(2), 0, 0)
        }
        details.addView(nameRow)
        details.addView(typeLine)
        details.addView(liveLine)
        mainRow.addView(details, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = dp(7) })

        // Separate call-mode styling: video uses a brighter violet accent, audio uses a calmer blue-violet.
        val rejectColor = Color.rgb(224, 54, 78)
        val acceptColor = if (isVideo) Color.rgb(21, 205, 111) else Color.rgb(35, 181, 145)
        val reject = actionControl("×", "رفض", rejectColor)
        val accept = actionControl(if (isVideo) "▣" else "☎", "قبول", acceptColor)
        mainRow.addView(reject, LinearLayout.LayoutParams(dp(52), dp(62)).apply { marginEnd = dp(5) })
        mainRow.addView(accept, LinearLayout.LayoutParams(dp(52), dp(62)))

        shell.addView(mainRow)

        val swipeHint = TextView(this).apply {
            text = "اسحب لليمين للقبول     •     اسحب لليسار للرفض"
            textSize = 10f
            gravity = Gravity.CENTER
            setTextColor(Color.rgb(204, 184, 226))
            setPadding(0, dp(6), 0, 0)
        }
        shell.addView(swipeHint)

        shell.setOnTouchListener { _, event ->
            when (event.action) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.rawX
                    downY = event.rawY
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    val dx = event.rawX - downX
                    val dy = event.rawY - downY
                    if (!handled && event.action == MotionEvent.ACTION_UP &&
                        abs(dx) > dp(58) && abs(dx) > abs(dy) * 1.2f
                    ) {
                        handled = true
                        finishWithAction(if (dx > 0) "accept" else "reject")
                    }
                    true
                }
                else -> true
            }
        }

        setContentView(shell)
        window.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.WRAP_CONTENT)
    }

    private fun actionControl(symbol: String, label: String, color: Int): LinearLayout {
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
        }
        val circle = TextView(this).apply {
            text = symbol
            textSize = if (symbol == "×") 29f else 20f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setTextColor(white)
            background = circleDrawable(color)
            elevation = dp(4).toFloat()
        }
        column.addView(circle, LinearLayout.LayoutParams(dp(43), dp(43)))
        val caption = TextView(this).apply {
            text = label
            textSize = 9f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setTextColor(white)
            setPadding(0, dp(2), 0, 0)
        }
        column.addView(caption)
        return column
    }

    private fun circleDrawable(color: Int) = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(color)
    }

    private fun callerInitials(value: String): String {
        val parts = value.trim().split(Regex("\\s+")).filter { it.isNotBlank() }
        return when {
            parts.isEmpty() -> "A"
            parts.size == 1 -> parts[0].take(1).uppercase()
            else -> (parts[0].take(1) + parts[1].take(1)).uppercase()
        }
    }

    private fun finishWithAction(action: String) {
        val launch = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("azul_incoming_call_id", callId)
            putExtra("azul_incoming_call_action", action)
        }
        startActivity(launch)
        finish()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
