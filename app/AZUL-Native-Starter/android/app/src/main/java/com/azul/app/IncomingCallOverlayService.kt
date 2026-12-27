package com.azul.app

import android.app.Service
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import androidx.core.app.NotificationCompat
import android.view.Gravity
import android.view.MotionEvent
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.abs

/**
 * Actual top-of-screen AZUL call island. This is a WindowManager overlay,
 * not a notification card. Android requires the user to grant overlay access.
 */
class IncomingCallOverlayService : Service() {
    private var windowManager: WindowManager? = null
    private var panel: android.view.View? = null
    private var callId = ""
    private var callerName = "AZUL"
    private var callType = "audio"
    private var downX = 0f
    private var downY = 0f
    private var handled = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_DISMISS) {
            removePanel()
            stopSelf()
            return START_NOT_STICKY
        }
        callId = intent?.getStringExtra("azul_incoming_call_id").orEmpty()
        callerName = intent?.getStringExtra("azul_caller_name")?.takeIf { it.isNotBlank() } ?: "AZUL"
        callType = intent?.getStringExtra("azul_call_type")?.lowercase() ?: "audio"
        if (callId.isBlank()) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(this)) {
            android.util.Log.e("AZUL_CALL_OVERLAY", "Overlay permission missing")
            stopSelf()
            return START_NOT_STICKY
        }
        startCallForeground()
        showPanel()
        return START_NOT_STICKY
    }

    private fun startCallForeground() {
        val channelId = "azul_call_overlay_service"
        val manager = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(channelId, "AZUL active call handling", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "Keeps the incoming call panel active while AZUL is in the background"
                    setShowBadge(false)
                    setSound(null, null)
                    enableVibration(false)
                }
            )
        }
        val openApp = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pending = PendingIntent.getActivity(this, callId.hashCode(), openApp,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notification = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.drawable.ic_azul_call_notification)
            .setContentTitle("AZUL")
            .setContentText(if (callType == "video") "مكالمة فيديو واردة" else "مكالمة صوتية واردة")
            .setCategory(Notification.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(pending)
            .build()
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(7102, notification, android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(7102, notification)
        }
    }

    private fun showPanel() {
        removePanel()
        val wm = getSystemService(WINDOW_SERVICE) as WindowManager
        windowManager = wm
        val video = callType == "video"
        val violet = Color.rgb(111, 52, 194)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(13), dp(10), dp(13), dp(9))
            background = GradientDrawable(
                GradientDrawable.Orientation.LEFT_RIGHT,
                intArrayOf(Color.rgb(20, 17, 31), Color.rgb(48, 27, 70), Color.rgb(20, 23, 42))
            ).apply {
                cornerRadius = dp(28).toFloat()
                setStroke(dp(1), Color.rgb(151, 102, 220))
            }
            elevation = dp(16).toFloat()
            layoutDirection = android.view.View.LAYOUT_DIRECTION_LTR
        }

        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val logo = TextView(this).apply {
            text = "♥"
            textSize = 23f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = circle(violet)
        }
        row.addView(logo, LinearLayout.LayoutParams(dp(38), dp(38)).apply { marginEnd = dp(8) })

        val avatar = TextView(this).apply {
            text = initials(callerName)
            textSize = 18f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.rgb(78, 53, 104))
                setStroke(dp(2), Color.rgb(190, 144, 245))
            }
        }
        row.addView(avatar, LinearLayout.LayoutParams(dp(50), dp(50)).apply { marginEnd = dp(9) })

        val info = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
        }
        info.addView(TextView(this).apply {
            text = callerName
            textSize = 16f
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
            typeface = Typeface.DEFAULT_BOLD
            setTextColor(Color.WHITE)
        })
        info.addView(TextView(this).apply {
            text = AzulNativeTranslations.translate(this@IncomingCallOverlayService, if (video) "مكالمة فيديو واردة" else "مكالمة صوتية واردة")
            textSize = 12f
            setTextColor(Color.rgb(218, 205, 235))
            setPadding(0, dp(3), 0, 0)
        })
        row.addView(info, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = dp(6) })

        val reject = control("×", Color.rgb(218, 57, 78))
        reject.setOnClickListener { complete("reject") }
        row.addView(reject, LinearLayout.LayoutParams(dp(43), dp(43)).apply { marginEnd = dp(6) })
        val accept = control(if (video) "▣" else "☎", Color.rgb(30, 190, 119))
        accept.setOnClickListener { complete("accept") }
        row.addView(accept, LinearLayout.LayoutParams(dp(43), dp(43)))

        root.addView(row)
        root.addView(TextView(this).apply {
            text = AzulNativeTranslations.translate(this@IncomingCallOverlayService, "اسحب يميناً للقبول  •  اسحب يساراً للرفض")
            textSize = 10f
            gravity = Gravity.CENTER
            setTextColor(Color.rgb(207, 190, 228))
            setPadding(0, dp(7), 0, 0)
        })

        root.setOnTouchListener { _, event ->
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
                        complete(if (dx > 0) "accept" else "reject")
                    }
                    true
                }
                else -> true
            }
        }

        val type = if (Build.VERSION.SDK_INT >= 26)
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        else WindowManager.LayoutParams.TYPE_PHONE
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            android.graphics.PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            y = dp(8)
        }
        panel = root
        runCatching { wm.addView(root, params) }.onFailure {
            panel = null
            stopSelf()
        }
    }

    private fun control(symbol: String, color: Int): TextView = TextView(this).apply {
        text = symbol
        textSize = 25f
        typeface = Typeface.DEFAULT_BOLD
        gravity = Gravity.CENTER
        setTextColor(Color.WHITE)
        background = circle(color)
        isClickable = true
        isFocusable = true
    }

    private fun circle(color: Int) = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(color)
    }

    private fun initials(value: String): String {
        val parts = value.trim().split(Regex("\\s+")).filter { it.isNotBlank() }
        return when {
            parts.isEmpty() -> "A"
            parts.size == 1 -> parts[0].take(1).uppercase()
            else -> (parts[0].take(1) + parts[1].take(1)).uppercase()
        }
    }

    private fun complete(action: String) {
        if (handled && action == "reject") return
        handled = true
        val launch = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("azul_incoming_call_id", callId)
            putExtra("azul_incoming_call_action", action)
        }
        runCatching { startActivity(launch) }
        removePanel()
        stopSelf()
    }

    private fun removePanel() {
        val view = panel ?: return
        runCatching { windowManager?.removeView(view) }
        panel = null
    }

    override fun onDestroy() {
        removePanel()
        super.onDestroy()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    companion object {
        const val ACTION_DISMISS = "com.azul.app.DISMISS_INCOMING_CALL"
    }
}
