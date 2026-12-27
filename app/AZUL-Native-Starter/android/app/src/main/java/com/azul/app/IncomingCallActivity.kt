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

/** Premium native AZUL incoming-call surface. Audio and video use distinct layouts. */
class IncomingCallActivity : Activity() {
    private var downX = 0f
    private var downY = 0f
    private var handled = false
    private var callId = ""
    private var callerName = "AZUL"
    private var callType = "audio"

    private val white = Color.WHITE
    private val muted = Color.rgb(203, 196, 221)
    private val violet = Color.rgb(151, 83, 244)
    private val deep = Color.rgb(20, 15, 39)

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
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.setBackgroundDrawableResource(android.R.color.transparent)
        window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
        window.attributes = window.attributes.apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            width = WindowManager.LayoutParams.MATCH_PARENT
            height = WindowManager.LayoutParams.WRAP_CONTENT
            y = dp(8)
            dimAmount = 0f
        }

        readCallExtras(intent)
        setContentView(if (callType == "video") buildVideoCard() else buildAudioCard())
        window.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.WRAP_CONTENT)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        readCallExtras(intent)
        handled = false
        setContentView(if (callType == "video") buildVideoCard() else buildAudioCard())
    }

    private fun readCallExtras(source: Intent?) {
        callId = source?.getStringExtra("azul_incoming_call_id").orEmpty()
        callerName = source?.getStringExtra("azul_caller_name")?.takeIf { it.isNotBlank() }
            ?: source?.getStringExtra("azul_incoming_caller_name")?.takeIf { it.isNotBlank() }
            ?: "AZUL"
        callType = source?.getStringExtra("azul_call_type")?.lowercase()
            ?: source?.getStringExtra("azul_incoming_call_type")?.lowercase()
            ?: "audio"
    }

    private fun buildAudioCard(): View {
        val shell = cardShell()
        val header = header("AZUL  •  مكالمة صوتية")
        shell.addView(header)
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutDirection = View.LAYOUT_DIRECTION_LTR
            setPadding(0, dp(17), 0, dp(12))
        }
        row.addView(avatar(76, violet, "☎"), LinearLayout.LayoutParams(dp(76), dp(76)).apply { marginEnd = dp(14) })
        row.addView(callerDetails("مكالمة صوتية واردة", "صوت واضح • اتصال آمن"), LinearLayout.LayoutParams(0, -2, 1f))
        row.addView(actionButton("رفض", "×", Color.rgb(222, 54, 79), "reject"), LinearLayout.LayoutParams(dp(58), dp(68)).apply { marginStart = dp(5) })
        row.addView(actionButton("قبول", "☎", Color.rgb(24, 184, 111), "accept"), LinearLayout.LayoutParams(dp(58), dp(68)).apply { marginStart = dp(7) })
        shell.addView(row)
        shell.addView(swipeHint("اسحب يميناً للرد  ·  يساراً للرفض"))
        attachSwipe(shell)
        return shell
    }

    private fun buildVideoCard(): View {
        val shell = cardShell()
        val header = header("AZUL  •  مكالمة فيديو")
        shell.addView(header)

        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutDirection = View.LAYOUT_DIRECTION_LTR
            setPadding(0, dp(14), 0, dp(10))
        }

        // Distinct video identity: camera tile with a luminous frame beside the caller avatar.
        val videoTile = FrameLayout(this).apply {
            background = GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                intArrayOf(Color.rgb(115, 49, 209), Color.rgb(50, 35, 103), Color.rgb(26, 34, 76))
            ).apply {
                cornerRadius = dp(21).toFloat()
                setStroke(dp(1), Color.rgb(190, 143, 255))
            }
            elevation = dp(5).toFloat()
        }
        val cameraGlyph = TextView(this).apply {
            text = "▣"
            textSize = 29f
            gravity = Gravity.CENTER
            setTextColor(white)
        }
        videoTile.addView(cameraGlyph, FrameLayout.LayoutParams(-1, -1))
        val videoLabel = TextView(this).apply {
            text = "VIDEO"
            textSize = 8f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setTextColor(white)
            background = rounded(Color.rgb(24, 17, 48), 8)
            setPadding(dp(6), dp(3), dp(6), dp(3))
        }
        videoTile.addView(videoLabel, FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply { bottomMargin = dp(5) })
        row.addView(videoTile, LinearLayout.LayoutParams(dp(68), dp(76)).apply { marginEnd = dp(11) })
        row.addView(callerDetails("مكالمة فيديو واردة", "افتح الكاميرا عند الرد"), LinearLayout.LayoutParams(0, -2, 1f))
        row.addView(actionButton("رفض", "×", Color.rgb(222, 54, 79), "reject"), LinearLayout.LayoutParams(dp(58), dp(68)).apply { marginStart = dp(4) })
        row.addView(actionButton("قبول", "▣", Color.rgb(17, 194, 126), "accept"), LinearLayout.LayoutParams(dp(58), dp(68)).apply { marginStart = dp(6) })
        shell.addView(row)
        shell.addView(swipeHint("اسحب يميناً لفتح الفيديو  ·  يساراً للرفض"))
        attachSwipe(shell)
        return shell
    }

    private fun cardShell() = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(17), dp(14), dp(17), dp(12))
        background = GradientDrawable(
            GradientDrawable.Orientation.TL_BR,
            intArrayOf(Color.rgb(19, 16, 42), Color.rgb(43, 25, 78), Color.rgb(17, 29, 57))
        ).apply {
            cornerRadius = dp(30).toFloat()
            setStroke(dp(1), Color.rgb(157, 105, 235))
        }
        elevation = dp(22).toFloat()
        layoutDirection = View.LAYOUT_DIRECTION_LTR
    }

    private fun header(label: String) = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        val mark = TextView(this@IncomingCallActivity).apply {
            text = "♥"
            textSize = 15f
            gravity = Gravity.CENTER
            setTextColor(white)
            background = GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                intArrayOf(Color.rgb(168, 67, 255), Color.rgb(89, 31, 183))
            ).apply { cornerRadius = dp(10).toFloat() }
        }
        addView(mark, LinearLayout.LayoutParams(dp(28), dp(28)).apply { marginEnd = dp(8) })
        addView(TextView(this@IncomingCallActivity).apply {
            text = AzulNativeTranslations.translate(this@IncomingCallActivity, label)
            textSize = 11f
            typeface = Typeface.DEFAULT_BOLD
            setTextColor(Color.rgb(221, 203, 255))
            letterSpacing = 0.04f
        }, LinearLayout.LayoutParams(0, -2, 1f))
        addView(TextView(this@IncomingCallActivity).apply {
            text = "●  وارد"
            textSize = 9f
            setTextColor(Color.rgb(113, 235, 169))
        })
    }

    private fun avatar(size: Int, color: Int, badge: String): View {
        val frame = FrameLayout(this)
        val face = TextView(this).apply {
            text = initials(callerName)
            textSize = 25f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setTextColor(white)
            background = GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                intArrayOf(Color.rgb(102, 72, 143), Color.rgb(46, 37, 83))
            ).apply {
                shape = GradientDrawable.OVAL
                setStroke(dp(2), Color.rgb(197, 155, 255))
            }
        }
        frame.addView(face, FrameLayout.LayoutParams(-1, -1))
        val badgeView = TextView(this).apply {
            text = badge
            textSize = 10f
            gravity = Gravity.CENTER
            setTextColor(white)
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(color)
                setStroke(dp(2), Color.rgb(28, 20, 48))
            }
        }
        frame.addView(badgeView, FrameLayout.LayoutParams(dp(27), dp(27), Gravity.BOTTOM or Gravity.END))
        return frame
    }

    private fun callerDetails(subtitle: String, note: String) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER_VERTICAL
        addView(TextView(this@IncomingCallActivity).apply {
            text = callerName
            textSize = 20f
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
            typeface = Typeface.create("sans-serif", Typeface.BOLD)
            setTextColor(white)
        })
        addView(TextView(this@IncomingCallActivity).apply {
            text = AzulNativeTranslations.translate(this@IncomingCallActivity, subtitle)
            textSize = 12f
            setTextColor(Color.rgb(232, 221, 247))
            setPadding(0, dp(3), 0, dp(2))
        })
        addView(TextView(this@IncomingCallActivity).apply {
            text = AzulNativeTranslations.translate(this@IncomingCallActivity, note)
            textSize = 10f
            setTextColor(muted)
        })
    }

    private fun actionButton(label: String, glyph: String, color: Int, action: String) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER
        isClickable = true
        isFocusable = true
        setOnClickListener { if (!handled) { handled = true; finishWithAction(action) } }
        val circle = TextView(this@IncomingCallActivity).apply {
            text = glyph
            textSize = if (glyph == "×") 29f else 22f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setTextColor(white)
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(color)
                setStroke(dp(2), Color.argb(90, 255, 255, 255))
            }
            elevation = dp(5).toFloat()
        }
        addView(circle, LinearLayout.LayoutParams(dp(48), dp(48)))
        addView(TextView(this@IncomingCallActivity).apply {
            text = AzulNativeTranslations.translate(this@IncomingCallActivity, label)
            textSize = 10f
            typeface = Typeface.DEFAULT_BOLD
            setTextColor(white)
            gravity = Gravity.CENTER
            setPadding(0, dp(3), 0, 0)
        })
    }

    private fun swipeHint(text: String) = TextView(this).apply {
        this.text = AzulNativeTranslations.translate(this@IncomingCallActivity, text)
        textSize = 10f
        gravity = Gravity.CENTER
        setTextColor(Color.rgb(202, 185, 225))
        setPadding(0, dp(5), 0, 0)
    }

    private fun attachSwipe(target: View) {
        target.setOnTouchListener { _, event ->
            when (event.action) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.rawX
                    downY = event.rawY
                    true
                }
                MotionEvent.ACTION_UP -> {
                    val dx = event.rawX - downX
                    val dy = event.rawY - downY
                    if (!handled && abs(dx) > dp(65) && abs(dx) > abs(dy) * 1.2f) {
                        handled = true
                        finishWithAction(if (dx > 0) "accept" else "reject")
                    }
                    true
                }
                MotionEvent.ACTION_CANCEL -> true
                else -> true
            }
        }
    }

    private fun rounded(color: Int, radius: Int) = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(radius).toFloat()
    }

    private fun initials(value: String): String {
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
            putExtra("azul_incoming_call_type", callType)
            putExtra("azul_incoming_caller_name", callerName)
        }
        startActivity(launch)
        finish()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
