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
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.WindowCompat
import kotlin.math.abs

class IncomingCallActivity : Activity() {
    private var downX = 0f
    private var downY = 0f
    private var handled = false
    private var callId = ""
    private var callerName = "AZUL"
    private var callType = "audio"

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
        window.setDimAmount(0f)
        window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
        window.attributes = window.attributes.apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            width = WindowManager.LayoutParams.MATCH_PARENT
            height = WindowManager.LayoutParams.WRAP_CONTENT
            y = dp(8)
            dimAmount = 0f
        }
        WindowCompat.setDecorFitsSystemWindows(window, false)

        callId = intent.getStringExtra("azul_incoming_call_id").orEmpty()
        callerName = intent.getStringExtra("azul_caller_name")?.takeIf { it.isNotBlank() } ?: "AZUL"
        callType = intent.getStringExtra("azul_call_type") ?: "audio"

        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(20), dp(18), dp(20), dp(18))
            background = GradientDrawable(
                GradientDrawable.Orientation.LEFT_RIGHT,
                intArrayOf(Color.rgb(91, 39, 165), Color.rgb(124, 58, 237), Color.rgb(91, 39, 165))
            ).apply { cornerRadius = dp(24).toFloat() }
            elevation = dp(12).toFloat()
        }
        val title = TextView(this).apply {
            text = if (callType == "video") "مكالمة فيديو واردة" else "مكالمة صوتية واردة"
            setTextColor(Color.WHITE)
            textSize = 20f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
        }
        val name = TextView(this).apply {
            text = callerName
            setTextColor(Color.WHITE)
            textSize = 17f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setPadding(0, dp(7), 0, dp(9))
        }
        val hint = TextView(this).apply {
            text = "اسحب يميناً للرد     •     اسحب يساراً للرفض"
            setTextColor(Color.WHITE)
            textSize = 14f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
        }
        val track = LinearLayout(this).apply {
            gravity = Gravity.CENTER
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, dp(9), 0, 0)
        }
        track.addView(pill("رفض", Color.rgb(190, 45, 75)), LinearLayout.LayoutParams(0, dp(42), 1f).apply { marginEnd = dp(8) })
        track.addView(pill("رد", Color.rgb(35, 170, 105)), LinearLayout.LayoutParams(0, dp(42), 1f).apply { marginStart = dp(8) })
        card.addView(title)
        card.addView(name)
        card.addView(hint)
        card.addView(track)
        card.setOnTouchListener { _, event ->
            when (event.action) {
                MotionEvent.ACTION_DOWN -> { downX = event.rawX; downY = event.rawY; true }
                MotionEvent.ACTION_UP -> {
                    val dx = event.rawX - downX
                    val dy = event.rawY - downY
                    if (!handled && abs(dx) > dp(72) && abs(dx) > abs(dy) * 1.25f) {
                        handled = true
                        // In the RTL AZUL interface, swipe right answers and swipe left rejects.
                        finishWithAction(if (dx > 0) "accept" else "reject")
                    }
                    true
                }
                else -> true
            }
        }
        setContentView(card)
        window.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.WRAP_CONTENT)
        card.setOnClickListener { /* Keep the banner passive; require a deliberate swipe. */ }
    }

    private fun pill(label: String, color: Int): TextView = TextView(this).apply {
        text = label
        textSize = 15f
        typeface = Typeface.DEFAULT_BOLD
        gravity = Gravity.CENTER
        setTextColor(Color.WHITE)
        background = GradientDrawable().apply {
            setColor(color)
            cornerRadius = dp(18).toFloat()
        }
    }

    private fun finishWithAction(action: String) {
        if (handled.not()) handled = true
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
