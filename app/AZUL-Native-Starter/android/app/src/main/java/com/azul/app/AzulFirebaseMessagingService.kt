package com.azul.app

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class AzulFirebaseMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        super.onNewToken(token)
        getSharedPreferences("azul_push", Context.MODE_PRIVATE).edit().putString("fcm_token", token).apply()
        // MainActivity synchronizes this token with the authenticated AZUL account.
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        val data = message.data
        val callId = data["callId"].orEmpty()
        if (callId.isBlank()) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (data["kind"] == "call_cancel") {
            manager.cancel(callId.hashCode())
            runCatching {
                startService(Intent(this, IncomingCallOverlayService::class.java).apply {
                    action = IncomingCallOverlayService.ACTION_DISMISS
                })
            }
            return
        }
        if (data["kind"] != "call_invite") return
        val channelId = "azul_incoming_calls"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            val audio = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            val channel = NotificationChannel(channelId, "Incoming calls", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Incoming AZUL voice and video calls"
                setSound(sound, audio)
                enableVibration(true)
                vibrationPattern = longArrayOf(0, 700, 500, 700)
            }
            manager.createNotificationChannel(channel)
        }
        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("azul_incoming_call_id", callId)
        }
        val callerName = data["callerName"]?.takeIf { it.isNotBlank() } ?: "AZUL"
        val callType = data["callType"] ?: "audio"
        val overlayIntent = Intent(this, IncomingCallOverlayService::class.java).apply {
            putExtra("azul_incoming_call_id", callId)
            putExtra("azul_caller_name", callerName)
            putExtra("azul_call_type", callType)
        }
        val overlayAllowed = Build.VERSION.SDK_INT < 23 || android.provider.Settings.canDrawOverlays(this)
        var overlayStarted = false
        var overlayFailure = if (overlayAllowed) "SERVICE_START_NOT_CONFIRMED" else "OVERLAY_PERMISSION_DENIED"
        if (overlayAllowed) {
            overlayStarted = runCatching {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(overlayIntent)
                else startService(overlayIntent)
                true
            }.getOrElse { error ->
                overlayFailure = error.javaClass.simpleName + ": " + (error.message ?: "no detail")
                android.util.Log.e("AZUL_CALL_OVERLAY", "Unable to start incoming call overlay service: " + overlayFailure, error)
                getSharedPreferences("azul_call_diagnostics", MODE_PRIVATE).edit()
                    .putString("last_overlay_start_error", overlayFailure)
                    .putLong("last_overlay_start_time", System.currentTimeMillis())
                    .apply()
                false
            }
        } else {
            getSharedPreferences("azul_call_diagnostics", MODE_PRIVATE).edit()
                .putString("last_overlay_start_error", overlayFailure)
                .putLong("last_overlay_start_time", System.currentTimeMillis())
                .apply()
            android.util.Log.e("AZUL_CALL_OVERLAY", overlayFailure)
        }
        val incomingIntent = Intent(this, IncomingCallActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("azul_incoming_call_id", callId)
            putExtra("azul_caller_name", callerName)
            putExtra("azul_call_type", callType)
        }
        val pending = PendingIntent.getActivity(this, callId.hashCode(), incomingIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val title = data["callerName"]?.takeIf { it.isNotBlank() } ?: "AZUL"
        val kind = if (data["callType"] == "video") "Video call" else "Voice call"
        val notification = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.drawable.ic_azul_call_notification)
            .setContentTitle(title)
            .setContentText(if (overlayStarted) "Incoming $kind" else "Overlay unavailable: $overlayFailure")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setAutoCancel(true)
            .setOngoing(false)
            .setTimeoutAfter(45_000L)
            .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE))
            .setVibrate(longArrayOf(0, 700, 500, 700))
            .setContentIntent(pending)
            .setFullScreenIntent(pending, true)
            .build()
        if (!overlayStarted) manager.notify(callId.hashCode(), notification)
    }
}
