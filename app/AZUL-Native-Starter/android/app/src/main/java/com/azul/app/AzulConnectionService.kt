package com.azul.app

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.telecom.Connection
import android.telecom.ConnectionRequest
import android.telecom.ConnectionService
import android.telecom.DisconnectCause
import android.telecom.PhoneAccount
import android.telecom.PhoneAccountHandle
import android.telecom.TelecomManager
import java.util.concurrent.ConcurrentHashMap

object AzulTelecomCalls {
    const val EXTRA_CALL_ID = "com.azul.app.extra.CALL_ID"
    const val EXTRA_CALLER_NAME = "com.azul.app.extra.CALLER_NAME"
    const val EXTRA_CALL_TYPE = "com.azul.app.extra.CALL_TYPE"
    private const val ACCOUNT_ID = "azul_self_managed_voip"
    private val activeConnections = ConcurrentHashMap<String, AzulIncomingConnection>()

    internal fun track(callId: String, connection: AzulIncomingConnection) {
        if (callId.isNotBlank()) activeConnections[callId] = connection
    }

    internal fun untrack(callId: String) { activeConnections.remove(callId) }

    fun markCallActive(callId: String) { activeConnections[callId]?.markActiveFromUi() }

    fun endIncomingCall(callId: String) { activeConnections[callId]?.endFromRemote() }

    fun phoneAccountHandle(context: Context): PhoneAccountHandle =
        PhoneAccountHandle(ComponentName(context, AzulConnectionService::class.java), ACCOUNT_ID)

    fun registerPhoneAccount(context: Context): Boolean {
        return runCatching {
            val telecom = context.getSystemService(Context.TELECOM_SERVICE) as TelecomManager
            val account = PhoneAccount.builder(phoneAccountHandle(context), "AZUL calls")
                .setCapabilities(PhoneAccount.CAPABILITY_SELF_MANAGED)
                .setShortDescription("AZUL voice and video calls")
                .build()
            telecom.registerPhoneAccount(account)
            true
        }.onFailure {
            android.util.Log.e("AZUL_TELECOM", "Phone account registration failed", it)
        }.getOrDefault(false)
    }

    fun addIncomingCall(context: Context, callId: String, callerName: String, callType: String): Boolean {
        if (callId.isBlank()) return false
        return runCatching {
            registerPhoneAccount(context)
            val telecom = context.getSystemService(Context.TELECOM_SERVICE) as TelecomManager
            val extras = Bundle().apply {
                putString(EXTRA_CALL_ID, callId)
                putString(EXTRA_CALLER_NAME, callerName)
                putString(EXTRA_CALL_TYPE, callType)
            }
            telecom.addNewIncomingCall(phoneAccountHandle(context), extras)
            true
        }.onFailure {
            android.util.Log.e("AZUL_TELECOM", "addNewIncomingCall failed", it)
        }.getOrDefault(false)
    }
}

class AzulConnectionService : ConnectionService() {
    override fun onCreateIncomingConnection(
        connectionManagerPhoneAccount: PhoneAccountHandle,
        request: ConnectionRequest
    ): Connection {
        val extras = request.extras ?: Bundle.EMPTY
        val callId = extras.getString(AzulTelecomCalls.EXTRA_CALL_ID).orEmpty()
        val caller = extras.getString(AzulTelecomCalls.EXTRA_CALLER_NAME).orEmpty().ifBlank { "AZUL" }
        val callType = extras.getString(AzulTelecomCalls.EXTRA_CALL_TYPE).orEmpty().ifBlank { "audio" }
        return AzulIncomingConnection(this, callId, caller, callType).apply {
            AzulTelecomCalls.track(callId, this)
            setConnectionProperties(Connection.PROPERTY_SELF_MANAGED)
            setAudioModeIsVoip(true)
            setAddress(Uri.parse("azul:$callId"), TelecomManager.PRESENTATION_ALLOWED)
            setCallerDisplayName(caller, TelecomManager.PRESENTATION_ALLOWED)
            setVideoState(
                if (callType.equals("video", ignoreCase = true))
                    android.telecom.VideoProfile.STATE_BIDIRECTIONAL
                else android.telecom.VideoProfile.STATE_AUDIO_ONLY
            )
            setRinging()
        }
    }

    override fun onCreateIncomingConnectionFailed(
        connectionManagerPhoneAccount: PhoneAccountHandle,
        request: ConnectionRequest
    ) {
        super.onCreateIncomingConnectionFailed(connectionManagerPhoneAccount, request)
        android.util.Log.e("AZUL_TELECOM", "Telecom rejected incoming call request")
    }
}

internal class AzulIncomingConnection(
    private val context: Context,
    private val callId: String,
    private val callerName: String,
    private val callType: String
) : Connection() {
    override fun onAnswer() = answerCall()
    override fun onAnswer(videoState: Int) = answerCall()

    private fun answerCall() {
        setActive()
        AzulTelecomCalls.markCallActive(callId)
        dispatchToAzul("accept")
    }

    fun markActiveFromUi() { runCatching { setActive() } }

    fun endFromRemote() {
        runCatching { setDisconnected(DisconnectCause(DisconnectCause.CANCELED)); destroy() }
        AzulTelecomCalls.untrack(callId)
    }

    override fun onReject() {
        dispatchToAzul("reject")
        setDisconnected(DisconnectCause(DisconnectCause.REJECTED))
        destroy()
        AzulTelecomCalls.untrack(callId)
    }

    override fun onDisconnect() {
        dispatchToAzul("reject")
        setDisconnected(DisconnectCause(DisconnectCause.LOCAL))
        destroy()
        AzulTelecomCalls.untrack(callId)
    }

    override fun onAbort() {
        dispatchToAzul("reject")
        setDisconnected(DisconnectCause(DisconnectCause.CANCELED))
        destroy()
        AzulTelecomCalls.untrack(callId)
    }

    private fun dispatchToAzul(action: String) {
        val launch = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("azul_incoming_call_id", callId)
            putExtra("azul_incoming_call_action", action)
            putExtra("azul_incoming_call_type", callType)
            putExtra("azul_incoming_caller_name", callerName)
        }
        runCatching { context.startActivity(launch) }.onFailure {
            android.util.Log.e("AZUL_TELECOM", "Could not route Telecom action to AZUL", it)
        }
    }
}
