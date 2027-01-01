package com.azul.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Bundle
import android.os.PowerManager
import android.view.ViewGroup
import android.widget.FrameLayout
import android.webkit.GeolocationPermissions
import android.webkit.DownloadListener
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import androidx.credentials.CredentialManager
import androidx.credentials.GetCredentialRequest
import androidx.credentials.CustomCredential
import com.google.android.libraries.identity.googleid.GetGoogleIdOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import kotlinx.coroutines.launch
import androidx.activity.OnBackPressedCallback
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowCompat
import androidx.webkit.WebViewAssetLoader
import com.google.firebase.messaging.FirebaseMessaging
import androidx.webkit.WebViewClientCompat
import java.util.ArrayDeque

class MainActivity : ComponentActivity() {
    private lateinit var webView: WebView
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private data class PendingMediaPermission(val request: PermissionRequest, val resources: Array<String>)
    private val mediaPermissionQueue = ArrayDeque<PendingMediaPermission>()
    private var activeMediaPermission: PendingMediaPermission? = null
    private var activeRuntimePermissions: Set<String> = emptySet()
    private var activeMediaPermissionCanceled: Boolean = false
    private var pendingGeoOrigin: String? = null
    private var pendingGeoCallback: GeolocationPermissions.Callback? = null
    private var statusBarInsetPx: Int = 0
    private val callAudioManager by lazy { getSystemService(AUDIO_SERVICE) as AudioManager }
    private var callAudioFocusRequest: AudioFocusRequest? = null
    private var callRingtone: ToneGenerator? = null
    private var callWakeLock: PowerManager.WakeLock? = null
    @Volatile private var callActive: Boolean = false
    private var previousAudioMode: Int? = null
    private var previousSpeakerphone: Boolean? = null

    private val assetLoader by lazy {
        WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        AzulTelecomCalls.registerPhoneAccount(this)

        // Apply system-bar safe areas once at the native root, not inside HTML.
        // The WebView's actual viewport is reduced, so fixed headers, overlays,
        // dialogs and bottom navigation on EVERY HTML page stay clear of phone UI.
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = android.graphics.Color.TRANSPARENT
        window.navigationBarColor = android.graphics.Color.TRANSPARENT
        // White status icons remain legible over AZUL photo/blue backgrounds.
        WindowCompat.getInsetsController(window, window.decorView).isAppearanceLightStatusBars = false
        WindowCompat.getInsetsController(window, window.decorView).isAppearanceLightNavigationBars = true

        val root = FrameLayout(this).apply {
            setBackgroundColor(android.graphics.Color.TRANSPARENT)
            clipToPadding = false
        }

        webView = WebView(this)
        webView.setBackgroundColor(android.graphics.Color.rgb(248, 250, 255))
        // Keep WebView on Android's default accelerated rendering path;
        // forcing a separate hardware layer can increase memory use on image-heavy screens.
        root.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )

        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val status = insets.getInsets(
                WindowInsetsCompat.Type.statusBars() or WindowInsetsCompat.Type.displayCutout()
            )
            statusBarInsetPx = status.top
            val navigation = insets.getInsets(WindowInsetsCompat.Type.navigationBars())
            // Keep the WebView's measured height unchanged when the keyboard opens.
            // The IME overlays the app; only the persistent system navigation inset
            // is reserved here. Do not use the IME height as a WebView bottom margin.
            val bottomInset = navigation.bottom

            val params = webView.layoutParams as FrameLayout.LayoutParams
            // Draw the WebView behind the transparent status bar. The page CSS
            // receives the status inset separately; keyboard visibility never resizes it.
            if (params.topMargin != 0 || params.bottomMargin != bottomInset) {
                params.topMargin = 0
                params.bottomMargin = bottomInset
                webView.layoutParams = params
            }
            applyAzulStatusInset()
            insets
        }
        webView.addJavascriptInterface(object {
            @JavascriptInterface
            fun setAppLanguage(lang: String) {
                if (lang in setOf("ar", "en", "en-GB", "fr", "de", "es", "tr", "ru", "ms", "id", "it", "nl", "ur", "fa", "hi", "bn")) {
                    getSharedPreferences("azul_native", MODE_PRIVATE).edit().putString("app_language", lang).apply()
                }
            }
            @JavascriptInterface
            fun setLightStatusBar(light: Boolean) {
                runOnUiThread {
                    if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.M) {
                        WindowCompat.getInsetsController(window, window.decorView).isAppearanceLightStatusBars = light
                    }
                }
            }
            @JavascriptInterface
            fun startCallRingtone() { runOnUiThread { if (callRingtone == null) callRingtone = runCatching { ToneGenerator(AudioManager.STREAM_RING, 85) }.getOrNull(); runCatching { callRingtone?.startTone(ToneGenerator.TONE_SUP_RINGTONE) } } }
            @JavascriptInterface
            fun stopCallRingtone() { runOnUiThread { runCatching { callRingtone?.stopTone() } } }
            @JavascriptInterface
            fun setCallAudioRoute(speaker: Boolean) {
                runOnUiThread {
                    val manager = getSystemService(AUDIO_SERVICE) as AudioManager
                    if (speaker) {
                        if (previousAudioMode == null) previousAudioMode = manager.mode
                        if (previousSpeakerphone == null) previousSpeakerphone = manager.isSpeakerphoneOn
                        manager.mode = AudioManager.MODE_IN_COMMUNICATION
                        manager.isSpeakerphoneOn = true
                    } else {
                        manager.isSpeakerphoneOn = previousSpeakerphone ?: false
                        manager.mode = previousAudioMode ?: AudioManager.MODE_NORMAL
                        previousSpeakerphone = null; previousAudioMode = null
                    }
                }
            }
            @JavascriptInterface
            fun startGoogleSignIn() {
                runOnUiThread {
                    lifecycleScope.launch {
                        try {
                            val googleOption = GetGoogleIdOption.Builder()
                                .setServerClientId("234125472754-t2dciqpudc7o2caj9ou1v79d6m6ka7a0.apps.googleusercontent.com")
                                .setFilterByAuthorizedAccounts(false)
                                .setAutoSelectEnabled(false)
                                .build()
                            val request = GetCredentialRequest.Builder()
                                .addCredentialOption(googleOption)
                                .build()
                            val result = CredentialManager.create(this@MainActivity)
                                .getCredential(this@MainActivity, request)
                            val credential = result.credential
                            if (credential !is CustomCredential ||
                                credential.type != GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL) {
                                throw IllegalStateException("لم يتم استلام بيانات اعتماد Google صالحة.")
                            }
                            val googleCredential = GoogleIdTokenCredential.createFrom(credential.data)
                            val safeToken = org.json.JSONObject.quote(googleCredential.idToken)
                            if (::webView.isInitialized) webView.evaluateJavascript(
                                "window.azulHandleGoogleCredential && window.azulHandleGoogleCredential($safeToken)", null
                            )
                        } catch (error: Exception) {
                            android.util.Log.w("AZUL_GOOGLE_AUTH", "Google sign-in failed", error)
                            val message = when (error) {
                                is androidx.credentials.exceptions.GetCredentialCancellationException -> "تم إلغاء تسجيل الدخول عبر Google."
                                else -> "تعذر تسجيل الدخول عبر Google. تحقق من اتصال الإنترنت ثم حاول مجدداً."
                            }
                            val safeMessage = org.json.JSONObject.quote(message)
                            if (::webView.isInitialized) webView.evaluateJavascript(
                                "window.azulHandleGoogleError && window.azulHandleGoogleError($safeMessage)", null
                            )
                        }
                    }
                }
            }
            @JavascriptInterface
            fun requestPushToken() {
                FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
                    val safe = org.json.JSONObject.quote(token)
                    runOnUiThread {
                        if (::webView.isInitialized) webView.evaluateJavascript(
                            "window.azulHandlePushToken && window.azulHandlePushToken($safe)", null
                        )
                    }
                }.addOnFailureListener { error ->
                    android.util.Log.w("AZUL_PUSH", "FCM token retrieval failed", error)
                }
            }
            @JavascriptInterface
            fun shareText(text: String) {
                runOnUiThread {
                    val sendIntent = Intent(Intent.ACTION_SEND).apply {
                        type = "text/plain"
                        putExtra(Intent.EXTRA_TEXT, text)
                    }
                    startActivity(Intent.createChooser(sendIntent, "مشاركة دعوة AZUL"))
                }
            }
            @JavascriptInterface
            fun startCallAudio(speaker: Boolean) {
                runOnUiThread {
                    acquireCallAudioFocus()
                    routeCallAudio(speaker)
                    // Android devices may finish switching into communication mode
                    // just after WebRTC starts. Re-apply the selected route once the
                    // audio policy has settled, without touching other audio streams.
                    if (speaker) {
                        val handler = android.os.Handler(android.os.Looper.getMainLooper())
                        handler.postDelayed({ if (callActive || callAudioFocusRequest != null) routeCallAudio(true) }, 350)
                        handler.postDelayed({ if (callActive || callAudioFocusRequest != null) routeCallAudio(true) }, 900)
                    }
                }
            }
            @JavascriptInterface
            fun setCallSpeaker(enabled: Boolean) {
                runOnUiThread {
                    routeCallAudio(enabled)
                    if (enabled) {
                        val handler = android.os.Handler(android.os.Looper.getMainLooper())
                        handler.postDelayed({ if (callActive || callAudioFocusRequest != null) routeCallAudio(true) }, 350)
                        handler.postDelayed({ if (callActive || callAudioFocusRequest != null) routeCallAudio(true) }, 900)
                    }
                }
            }
            @JavascriptInterface
            fun stopCallAudio() { runOnUiThread { releaseCallAudioFocus() } }
            @JavascriptInterface
            fun setCallActive(active: Boolean) { runOnUiThread { setCallWakeLock(active) } }
            @JavascriptInterface
            fun setScreenAwake(active: Boolean) {
                runOnUiThread {
                    if (active) {
                        window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    } else {
                        window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    }
                }
            }
        }, "AzulNative")

        if ((applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true)
        }

        webView.settings.apply {
            javaScriptEnabled = true
            // WebRTC remote audio/video tracks must be allowed to autoplay in-call.
            // Playback is explicitly started by AZUL when the remote track arrives.
            mediaPlaybackRequiresUserGesture = false
            domStorageEnabled = true
            // AZUL uses localStorage, not the obsolete Web SQL database.
            databaseEnabled = false
            cacheMode = WebSettings.LOAD_DEFAULT
            loadsImagesAutomatically = true
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = false
            displayZoomControls = false
            setSupportZoom(false)
            javaScriptCanOpenWindowsAutomatically = true
            setSupportMultipleWindows(false)
            allowFileAccess = false
            allowContentAccess = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        // Keep the WebView renderer prioritized while the app is visible.
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
            webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, true)
        }

        webView.webViewClient = object : WebViewClientCompat() {
            override fun onPageFinished(view: WebView, url: String) {
                super.onPageFinished(view, url)
                applyAzulStatusInset()
                optimizeImageScheduling()
                requestPushPermissionIfNeeded()
                webView.postDelayed({ if (::webView.isInitialized) webView.evaluateJavascript("window.AzulNative && window.AzulNative.requestPushToken()", null) }, 1200)
                webView.postDelayed({ dispatchIncomingCallIntent(intent) }, 1200)
                webView.postDelayed({ if (::webView.isInitialized) webView.evaluateJavascript("window.azulCheckIncomingCalls && window.azulCheckIncomingCalls()", null) }, 1800)
            }
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
                assetLoader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val scheme = request.url.scheme?.lowercase()
                if (scheme == "tel" || scheme == "mailto") {
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
                    return true
                }
                // Open the admin dashboard in the device browser. This host-only handoff
                // avoids changing touch handling for any other AZUL screen. The dashboard uses
                // authenticated navigation and interactive review controls that need
                // the full browser interaction model; keep all other AZUL pages in WebView.
                if (scheme == "https" && request.url.host.equals("admin.veltrix-go.com", ignoreCase = true)) {
                    android.util.Log.i("AZUL_ADMIN", "Handing admin dashboard to device browser")
                    return try {
                        startActivity(Intent(Intent.ACTION_VIEW, request.url))
                        true
                    } catch (error: Exception) {
                        android.util.Log.e("AZUL_ADMIN", "Unable to open admin dashboard in browser", error)
                        false
                    }
                }
                // Keep AZUL pages and their links inside the standalone app.
                return false
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: android.webkit.ConsoleMessage): Boolean {
                android.util.Log.d(
                    "AZUL_WEB",
                    "${message.message()} -- ${message.sourceId()}:${message.lineNumber()} [${message.messageLevel()}]"
                )
                return true
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.fileChooserCallback?.onReceiveValue(null)
                this@MainActivity.fileChooserCallback = filePathCallback
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "image/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                }
                return try {
                    startActivityForResult(Intent.createChooser(intent, "اختر صورة"), FILE_CHOOSER_REQUEST)
                    true
                } catch (_: Exception) {
                    this@MainActivity.fileChooserCallback = null
                    false
                }
            }

            override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
                runOnUiThread {
                    val fine = ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                    val coarse = ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
                    if (fine || coarse) {
                        callback.invoke(origin, true, false)
                    } else {
                        pendingGeoOrigin = origin
                        pendingGeoCallback = callback
                        ActivityCompat.requestPermissions(
                            this@MainActivity,
                            arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
                            GEOLOCATION_PERMISSION_REQUEST
                        )
                    }
                }
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    android.util.Log.i("AZUL_MEDIA", "Web permission request origin=${request.origin} resources=${request.resources.joinToString()}")
                    val origin = request.origin
                    val trusted = origin.scheme == "https" && origin.host == "appassets.androidplatform.net" && (origin.port == -1 || origin.port == 443)
                    val requested = request.resources.toSet()
                    val supported = setOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE, PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                    if (!trusted || requested.isEmpty() || !supported.containsAll(requested)) {
                        android.util.Log.w("AZUL_MEDIA", "Denied untrusted or unsupported WebView media request")
                        request.deny()
                        return@runOnUiThread
                    }
                    mediaPermissionQueue.addLast(PendingMediaPermission(request, request.resources.copyOf()))
                    processNextMediaPermissionRequest()
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                runOnUiThread {
                    if (activeMediaPermission?.request === request) {
                        if (activeRuntimePermissions.isNotEmpty()) {
                            // Android's permission dialog is still outstanding; do not
                            // launch another runtime request until its result returns.
                            activeMediaPermissionCanceled = true
                        } else {
                            activeMediaPermission = null
                            activeMediaPermissionCanceled = false
                            webView.evaluateJavascript("window.__azulNativePermissionPending=false", null)
                            processNextMediaPermissionRequest()
                        }
                    } else {
                        val iterator = mediaPermissionQueue.iterator()
                        while (iterator.hasNext()) {
                            if (iterator.next().request === request) { iterator.remove(); break }
                        }
                    }
                }
            }

        }

        webView.setDownloadListener(DownloadListener { url, _, contentDisposition, mimeType, _ ->
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                type = mimeType
            }
            runCatching { startActivity(intent) }
        })

        setContentView(root)
        // Handle Android's system Back action (including the edge-swipe gesture)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (!::webView.isInitialized) {
                    finish()
                    return
                }
                webView.evaluateJavascript(
                    "(function(){ return (typeof window.azulHandleAndroidBack === 'function') ? window.azulHandleAndroidBack() : false; })()"
                ) { result ->
                    if (result == "true") return@evaluateJavascript
                    if (webView.canGoBack()) webView.goBack() else finish()
                }
            }
        })
        // Request after attachment so Android delivers current status/navigation/IME insets.
        ViewCompat.requestApplyInsets(root)
        if (savedInstanceState == null) {
            webView.loadUrl("https://appassets.androidplatform.net/assets/index.html")
        } else {
            webView.restoreState(savedInstanceState)
        }
    }


    private fun processNextMediaPermissionRequest() {
        if (activeMediaPermission != null || mediaPermissionQueue.isEmpty() || isFinishing || isDestroyed) return
        val pending = mediaPermissionQueue.removeFirst()
        activeMediaPermission = pending
        activeMediaPermissionCanceled = false
        val needed = linkedSetOf<String>()
        if (pending.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE) && ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) needed += Manifest.permission.RECORD_AUDIO
        if (pending.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE) && ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) needed += Manifest.permission.CAMERA
        android.util.Log.i("AZUL_MEDIA", "Permission state camera=${ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED} microphone=${ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED} missing=${needed.joinToString()} queued=${mediaPermissionQueue.size}")
        if (needed.isEmpty()) { grantActiveMediaPermission(); return }
        activeRuntimePermissions = needed
        webView.evaluateJavascript("window.__azulNativePermissionPending=true", null)
        ActivityCompat.requestPermissions(this, needed.toTypedArray(), WEB_PERMISSION_REQUEST)
    }

    private fun grantActiveMediaPermission() {
        val pending = activeMediaPermission ?: return
        val permitted = pending.resources.all { resource ->
            when (resource) {
                PermissionRequest.RESOURCE_AUDIO_CAPTURE -> ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
                PermissionRequest.RESOURCE_VIDEO_CAPTURE -> ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
                else -> false
            }
        }
        if (permitted) {
            runCatching { pending.request.grant(pending.resources) }.onSuccess { android.util.Log.i("AZUL_MEDIA", "Granted WebView resources=${pending.resources.joinToString()}") }.onFailure { android.util.Log.e("AZUL_MEDIA", "WebView grant failed", it) }
        } else {
            runCatching { pending.request.deny() }
            android.util.Log.w("AZUL_MEDIA", "Denied capture request because matching Android permission is missing")
        }
        activeMediaPermission = null
        activeMediaPermissionCanceled = false
        activeRuntimePermissions = emptySet()
        webView.evaluateJavascript("window.__azulNativePermissionPending=false", null)
        processNextMediaPermissionRequest()
    }

    private fun optimizeImageScheduling() {
        if (!::webView.isInitialized) return
        // Visuals, image URLs, image quality, and page styles remain unchanged.
        // Off-screen profile photos are fetched only as they approach the viewport.
        val script = """
            (function() {
              if (window.__azulImageSchedulingInstalled) return;
              window.__azulImageSchedulingInstalled = true;
              function tune(img) {
                if (!img || img.tagName !== 'IMG') return;
                img.decoding = 'async';
                var activeCard = img.closest('#active-profile-card');
                var nextCard = img.closest('#next-profile-card');
                var r = img.getBoundingClientRect();
                var near = r.bottom >= -window.innerHeight && r.top <= window.innerHeight * 1.5;
                // The hidden next card must never compete at high priority with
                // the photo currently being viewed. Keep it warm at low priority.
                if (activeCard) {
                  img.loading = 'eager';
                  if ('fetchPriority' in img) img.fetchPriority = 'high';
                  return;
                }
                if (nextCard) {
                  img.loading = 'eager';
                  if ('fetchPriority' in img) img.fetchPriority = 'low';
                  return;
                }
                img.loading = near ? 'eager' : 'lazy';
                if ('fetchPriority' in img) img.fetchPriority = near ? 'high' : 'low';
              }
              document.querySelectorAll('img').forEach(tune);
              var observer = new MutationObserver(function(records) {
                records.forEach(function(record) {
                  record.addedNodes.forEach(function(node) {
                    if (node.nodeType !== 1) return;
                    if (node.tagName === 'IMG') tune(node);
                    if (node.querySelectorAll) node.querySelectorAll('img').forEach(tune);
                  });
                  if (record.type === 'attributes' && record.target.tagName === 'IMG') tune(record.target);
                });
              });
              observer.observe(document.body, {subtree:true, childList:true, attributes:true, attributeFilter:['src']});
            })();
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    private fun applyAzulStatusInset() {
        if (!::webView.isInitialized) return
        // Android insets are physical pixels; CSS layout uses density-independent CSS px.
        // Convert once to avoid a 2-3x artificial black gap on high-density phones.
        val inset = (statusBarInsetPx / resources.displayMetrics.density).toInt().coerceAtLeast(0)
        val script = """
            (function() {
              var px = ${inset};
              var style = document.getElementById('azul-native-edge-style');
              if (!style) {
                style = document.createElement('style');
                style.id = 'azul-native-edge-style';
                document.head.appendChild(style);
              }
              style.textContent = `
                html { --azul-native-status-inset: ${'$'}{px}px; }
                /* Keep every screen's own background painting behind the status bar,
                   while moving its content down by the same inset as before. */
                #auth-gate-screen { padding-top: var(--azul-native-status-inset) !important; box-sizing: border-box !important; }
                /* Other tabs keep their content below the status bar while their own
                   section backgrounds continue behind the transparent system bar. */
                .tab-view:not(#view-marriage) { padding-top: var(--azul-native-status-inset) !important; box-sizing: border-box !important; }
                /* Marriage discovery stays full-bleed: the photo reaches behind the
                   status bar, while only its floating toolbar is offset. */
                #view-marriage > .absolute.top-0.inset-x-0 { top: var(--azul-native-status-inset) !important; }
              `;
              function updateStatusIconTheme() {
                var active = document.querySelector('.tab-view.active-tab');
                var auth = document.getElementById('auth-gate-screen');
                var authVisible = auth && getComputedStyle(auth).display !== 'none' && auth.offsetHeight > 0;
                var useDarkIcons = !authVisible && (!active || active.id !== 'view-marriage');
                if (window.AzulNative && window.AzulNative.setLightStatusBar) {
                  window.AzulNative.setLightStatusBar(useDarkIcons);
                }
              }
              if (!window.__azulStatusObserver) {
                window.__azulStatusObserver = new MutationObserver(updateStatusIconTheme);
                window.__azulStatusObserver.observe(document.body, {subtree:true, attributes:true, attributeFilter:['class','style']});
              }
              updateStatusIconTheme();
            })();
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    @Deprecated("Deprecated by Android; retained for WebView file chooser compatibility")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == FILE_CHOOSER_REQUEST) {
            val result = if (resultCode == Activity.RESULT_OK && data != null) {
                val clip = data.clipData
                if (clip != null) Array(clip.itemCount) { i -> clip.getItemAt(i).uri }
                else data.data?.let { arrayOf<Uri>(it) }
            } else null
            fileChooserCallback?.onReceiveValue(result)
            fileChooserCallback = null
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 4201 && grantResults.any { it == PackageManager.PERMISSION_GRANTED }) {
            }
        if (requestCode == GEOLOCATION_PERMISSION_REQUEST) {
            val granted = grantResults.any { it == PackageManager.PERMISSION_GRANTED }
            pendingGeoOrigin?.let { origin -> pendingGeoCallback?.invoke(origin, granted, false) }
            pendingGeoCallback = null
            pendingGeoOrigin = null
        }
        if (requestCode == WEB_PERMISSION_REQUEST) {
            val required = activeRuntimePermissions
            val allGranted = required.isNotEmpty() && required.all { permission -> ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED }
            android.util.Log.i("AZUL_MEDIA", "Runtime result required=${required.joinToString()} returned=${permissions.joinToString()} results=${grantResults.joinToString()} granted=$allGranted")
            if (activeMediaPermissionCanceled) {
                activeMediaPermission = null
                activeMediaPermissionCanceled = false
                activeRuntimePermissions = emptySet()
                webView.evaluateJavascript("window.__azulNativePermissionPending=false", null)
                processNextMediaPermissionRequest()
            } else if (allGranted) grantActiveMediaPermission() else {
                activeMediaPermission?.let { runCatching { it.request.deny() } }
                activeMediaPermission = null
                activeMediaPermissionCanceled = false
                activeRuntimePermissions = emptySet()
                webView.evaluateJavascript("window.__azulNativePermissionPending=false", null)
                processNextMediaPermissionRequest()
            }
        }
    }

    private fun acquireCallAudioFocus() {
        callAudioManager.mode = AudioManager.MODE_IN_COMMUNICATION
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
            val attributes = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build()
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(attributes)
                .setOnAudioFocusChangeListener { change ->
                    if (change == AudioManager.AUDIOFOCUS_LOSS) android.util.Log.i("AZUL_AUDIO", "Call audio focus lost")
                }.build()
            callAudioFocusRequest = request
            callAudioManager.requestAudioFocus(request)
        } else {
            @Suppress("DEPRECATION")
            callAudioManager.requestAudioFocus(null, AudioManager.STREAM_VOICE_CALL, AudioManager.AUDIOFOCUS_GAIN)
        }
    }

    private fun routeCallAudio(speaker: Boolean) {
        callAudioManager.mode = AudioManager.MODE_IN_COMMUNICATION
        var routed = false
        if (android.os.Build.VERSION.SDK_INT >= 31) {
            val wanted = if (speaker) AudioDeviceInfo.TYPE_BUILTIN_SPEAKER else AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
            val devices = callAudioManager.availableCommunicationDevices
            val device = devices.firstOrNull { it.type == wanted }
            if (device != null) {
                routed = runCatching { callAudioManager.setCommunicationDevice(device) }.getOrDefault(false)
                android.util.Log.i("AZUL_AUDIO", "Communication route speaker=" + speaker + " selected=" + routed + " device=" + device.type + " available=" + devices.joinToString { it.type.toString() })
            } else {
                android.util.Log.w("AZUL_AUDIO", "Requested communication route unavailable speaker=" + speaker + " available=" + devices.joinToString { it.type.toString() })
            }
        }
        if (!routed) {
            @Suppress("DEPRECATION")
            runCatching { callAudioManager.isSpeakerphoneOn = speaker }
                .onSuccess { android.util.Log.i("AZUL_AUDIO", "Legacy speaker route fallback speaker=" + speaker) }
                .onFailure { android.util.Log.e("AZUL_AUDIO", "Audio route fallback failed", it) }
        }
        if (speaker) {
            // Video calls use the loudspeaker by default; raise only the in-call
            // voice volume, without changing media, alarm, or ringtone volume.
            @Suppress("DEPRECATION")
            runCatching {
                val maxVolume = callAudioManager.getStreamMaxVolume(AudioManager.STREAM_VOICE_CALL)
                callAudioManager.setStreamVolume(AudioManager.STREAM_VOICE_CALL, maxVolume, 0)
                android.util.Log.i("AZUL_AUDIO", "Speaker call volume set to maximum=" + maxVolume)
            }.onFailure { android.util.Log.w("AZUL_AUDIO", "Could not raise in-call speaker volume", it) }
        }
    }

    private fun releaseCallAudioFocus() {
        if (android.os.Build.VERSION.SDK_INT >= 31) callAudioManager.clearCommunicationDevice()
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
            callAudioFocusRequest?.let { callAudioManager.abandonAudioFocusRequest(it) }
            callAudioFocusRequest = null
        } else {
            @Suppress("DEPRECATION")
            callAudioManager.abandonAudioFocus(null)
        }
        callAudioManager.mode = AudioManager.MODE_NORMAL
    }

    private fun setCallWakeLock(active: Boolean) {
        callActive = active
        if (active) {
            if (callWakeLock?.isHeld != true) {
                val pm = getSystemService(POWER_SERVICE) as PowerManager
                callWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "AZUL:CallAudio").apply { setReferenceCounted(false); acquire() }
            }
        } else {
            callWakeLock?.let { if (it.isHeld) it.release() }
            callWakeLock = null
        }
    }

    private fun requestPushPermissionIfNeeded() {
        if (android.os.Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 4201)
            return
        }

    }

    // Stop WebView-owned camera/microphone tracks when the app leaves the foreground.
    // AZUL has no background-call mode; retaining capture here can lock Android's mic.
    override fun onPause() {
        isAppForeground = false
        // Release the display keep-awake flag whenever AZUL leaves the foreground.
        window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (::webView.isInitialized) {
            // Android can pause the Activity while its camera/microphone
            // permission dialog is visible. Keep WebView active until that
            // pending getUserMedia request has been granted or denied.
            if (activeMediaPermission == null && callActive) {
                // Keep WebView/WebRTC running while the display is off; partial wake lock holds CPU only.
            } else if (activeMediaPermission == null) {
                // Do not pause WebView before the JavaScript cleanup has actually
                // stopped its MediaStreamTracks. evaluateJavascript is async;
                // pausing immediately can freeze cleanup and leave Android's
                // microphone/camera device locked for the next call.
                webView.evaluateJavascript(
                    "(function(){if(typeof window.azulReleaseMediaWhenAppHidden==='function'){window.azulReleaseMediaWhenAppHidden();} return true;})()"
                ) {
                    if (::webView.isInitialized) webView.onPause()
                }
            }
        }
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        isAppForeground = true
        // Keep the display awake throughout the foreground AZUL app session.
        window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (::webView.isInitialized) {
            webView.onResume()
            webView.postDelayed({ if (::webView.isInitialized) webView.evaluateJavascript("window.AzulNative && window.AzulNative.requestPushToken()", null) }, 800)
        }
    }

    private fun dispatchIncomingCallIntent(source: Intent?) {
        val action = source?.getStringExtra("azul_incoming_call_action") ?: return
        if (action != "accept" && action != "reject") return
        val callId = source.getStringExtra("azul_incoming_call_id").orEmpty()
        // Dismiss the Android CallStyle heads-up card as soon as the user answers or rejects.
        if (callId.isNotBlank()) {
            runCatching {
                (getSystemService(android.content.Context.NOTIFICATION_SERVICE) as android.app.NotificationManager)
                    .cancel(callId.hashCode())
            }.onFailure {
                android.util.Log.w("AZUL_CALL_UI", "Could not dismiss incoming call notification", it)
            }
        }
        if (action == "accept") AzulTelecomCalls.markCallActive(callId)
        else AzulTelecomCalls.endIncomingCall(callId)
        source.removeExtra("azul_incoming_call_action")
        if (::webView.isInitialized) {
            val safeAction = org.json.JSONObject.quote(action)
            webView.postDelayed({
                if (::webView.isInitialized) webView.evaluateJavascript(
                    "window.azulNativeIncomingAction=$safeAction; window.azulCheckIncomingCalls && window.azulCheckIncomingCalls()",
                    null
                )
            }, 450)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (::webView.isInitialized) {
            dispatchIncomingCallIntent(intent)
            webView.postDelayed({
                webView.evaluateJavascript("window.azulCheckIncomingCalls && window.azulCheckIncomingCalls()", null)
            }, 1100)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        if (::webView.isInitialized) webView.saveState(outState)
        super.onSaveInstanceState(outState)
    }

    override fun onDestroy() {
        runCatching { callRingtone?.stopTone(); callRingtone?.release(); callRingtone = null }
        runCatching { (getSystemService(AUDIO_SERVICE) as AudioManager).apply { isSpeakerphoneOn = false; mode = AudioManager.MODE_NORMAL } }
        activeMediaPermission?.let { runCatching { it.request.deny() } }
        activeMediaPermission = null
        activeMediaPermissionCanceled = false
        while (mediaPermissionQueue.isNotEmpty()) runCatching { mediaPermissionQueue.removeFirst().request.deny() }
        activeRuntimePermissions = emptySet()
        setCallWakeLock(false)
        releaseCallAudioFocus()
        if (::webView.isInitialized) {
            webView.evaluateJavascript("window.azulAbandonPendingRegistration && window.azulAbandonPendingRegistration()", null)
            webView.stopLoading()
            webView.destroy()
        }
        super.onDestroy()
    }

    companion object {
        @Volatile var isAppForeground: Boolean = false
        private const val FILE_CHOOSER_REQUEST = 4101
        private const val WEB_PERMISSION_REQUEST = 4102
        private const val GEOLOCATION_PERMISSION_REQUEST = 4103
    }
}
