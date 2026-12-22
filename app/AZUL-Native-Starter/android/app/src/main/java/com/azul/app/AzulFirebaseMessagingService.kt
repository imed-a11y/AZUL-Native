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
            AzulTelecomCalls.endIncomingCall(callId)
            return
        }
        if (data["kind"] != "call_invite") return

        val callerName = data["callerName"]?.takeIf { it.isNotBlank() } ?: "AZUL"
        val callType = data["callType"]?.lowercase() ?: "audio"
        val channelId = "azul_incoming_calls"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            val audio = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            manager.createNotificationChannel(
                NotificationChannel(channelId, "Incoming calls", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Incoming AZUL voice and video calls"
                    setSound(sound, audio)
                    enableVibration(true)
                    vibrationPattern = longArrayOf(0, 700, 500, 700)
                    lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
                }
            )
        }

        val telecomAccepted = AzulTelecomCalls.addIncomingCall(this, callId, callerName, callType)
        // When AZUL is already visible, show its native branded incoming-call surface immediately.
        // Background delivery continues to use the full-screen call intent below.
        if (MainActivity.isAppForeground) {
            val foregroundCallIntent = Intent(this, IncomingCallActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
                putExtra("azul_incoming_call_id", callId)
                putExtra("azul_caller_name", callerName)
                putExtra("azul_call_type", callType)
            }
            runCatching { startActivity(foregroundCallIntent) }.onFailure {
                android.util.Log.e("AZUL_CALL_UI", "Could not show foreground incoming-call UI", it)
            }
        }
        getSharedPreferences("azul_call_diagnostics", MODE_PRIVATE).edit()
            .putBoolean("last_telecom_incoming_registered", telecomAccepted)
            .putString("last_telecom_call_id", callId)
            .putLong("last_telecom_incoming_time", System.currentTimeMillis())
            .apply()

        val person = androidx.core.app.Person.Builder()
            .setName(callerName)
            .setImportant(true)
            .build()

        val fullScreenIntent = Intent(this, IncomingCallActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("azul_incoming_call_id", callId)
            putExtra("azul_caller_name", callerName)
            putExtra("azul_call_type", callType)
        }
        val fullScreenPending = PendingIntent.getActivity(
            this, callId.hashCode() + 10, fullScreenIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        fun actionPending(action: String, requestCode: Int): PendingIntent {
            val actionIntent = Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
                putExtra("azul_incoming_call_id", callId)
                putExtra("azul_incoming_call_action", action)
                putExtra("azul_incoming_call_type", callType)
                putExtra("azul_incoming_caller_name", callerName)
            }
            return PendingIntent.getActivity(
                this, requestCode, actionIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }

        val declinePending = actionPending("reject", callId.hashCode() + 20)
        val answerPending = actionPending("accept", callId.hashCode() + 30)
        val callStyle = NotificationCompat.CallStyle.forIncomingCall(person, declinePending, answerPending)
        val notification = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.drawable.ic_azul_call_notification)
            .setContentTitle(callerName)
            .setContentText(if (callType == "video") "مكالمة فيديو واردة" else "مكالمة صوتية واردة")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setTimeoutAfter(45_000L)
            .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE))
            .setVibrate(longArrayOf(0, 700, 500, 700))
            .setStyle(callStyle)
            .setFullScreenIntent(fullScreenPending, true)
            .build()
        manager.notify(callId.hashCode(), notification)
    }
}
