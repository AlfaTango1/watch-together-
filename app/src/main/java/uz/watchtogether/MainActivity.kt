package uz.watchtogether

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Message
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

/**
 * Two WebViews:
 *  - appView: the app itself (rooms, video chat, YouTube/file player) from assets/web.
 *  - siteView: an in-app browser for any movie website, placed exactly over the
 *    player area of appView. A script injected into every frame of it finds the
 *    page's <video> and keeps it in sync with the other people in the room.
 */
class MainActivity : Activity() {

    private lateinit var root: FrameLayout
    private lateinit var appView: WebView
    private lateinit var siteView: WebView
    private lateinit var fullHolder: FrameLayout

    private var customView: View? = null
    private var customCallback: WebChromeClient.CustomViewCallback? = null
    private var pendingPermission: PermissionRequest? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    private var siteProxy: JavaScriptReplyProxy? = null
    private var siteProxyDuration = 0.0
    private var useLegacyBridge = false
    private var landscapeLock = false
    private var siteWanted = false

    @Volatile private var currentSiteUrl = ""
    private lateinit var injectScript: String

    companion object {
        private const val REQ_PERMS = 10
        private const val REQ_FILE = 11
        private const val APP_URL = "https://appassets.androidplatform.net/assets/web/index.html"
        private val BG = Color.parseColor("#0F1115")
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.setBackgroundDrawable(android.graphics.drawable.ColorDrawable(BG))

        injectScript = assets.open("inject/videosync.js").bufferedReader().use { it.readText() }

        root = FrameLayout(this)
        root.setBackgroundColor(BG)
        appView = WebView(this)
        siteView = WebView(this)
        fullHolder = FrameLayout(this)
        fullHolder.setBackgroundColor(Color.BLACK)
        fullHolder.visibility = View.GONE

        root.addView(appView, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        root.addView(siteView, FrameLayout.LayoutParams(1, 1))
        siteView.visibility = View.GONE
        root.addView(fullHolder, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(root)

        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val b = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime()
            )
            v.setPadding(b.left, b.top, b.right, b.bottom)
            WindowInsetsCompat.CONSUMED
        }

        WebView.setWebContentsDebuggingEnabled(true)
        setupAppView()
        setupSiteView()
        requestMediaPermissions()
        appView.loadUrl(APP_URL)
    }

    // ------------------------------------------------------------------ app view

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    private fun setupAppView() {
        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        appView.setBackgroundColor(BG)
        appView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            allowFileAccess = false
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(appView, true)
        appView.addJavascriptInterface(AppBridge(), "Android")
        appView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                assetLoader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame) return false
                if (request.url.host == "appassets.androidplatform.net") return false
                openExternal(request.url)
                return true
            }
        }
        appView.webChromeClient = Chrome(forApp = true)
    }

    // ------------------------------------------------------------------ site view

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    private fun setupSiteView() {
        siteView.setBackgroundColor(Color.BLACK)
        siteView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(true) // pop-ups are refused in onCreateWindow
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = true
            displayZoomControls = false
            // Some sites refuse to play in an app WebView; look like regular Chrome.
            userAgentString = userAgentString.replace("; wv", "")
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(siteView, true)

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        ) {
            WebViewCompat.addWebMessageListener(
                siteView, "wtBridge", setOf("*"),
                object : WebViewCompat.WebMessageListener {
                    override fun onPostMessage(
                        view: WebView,
                        message: WebMessageCompat,
                        sourceOrigin: Uri,
                        isMainFrame: Boolean,
                        replyProxy: JavaScriptReplyProxy
                    ) {
                        val data = message.data ?: return
                        onSiteMessage(data, replyProxy)
                    }
                }
            )
            // Runs in every frame, including the player iframes of other domains.
            WebViewCompat.addDocumentStartJavaScript(siteView, injectScript, setOf("*"))
        } else {
            useLegacyBridge = true
            siteView.addJavascriptInterface(LegacyBridge(), "WTLegacy")
        }

        siteView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val scheme = request.url.scheme?.lowercase() ?: return true
                // Blocks ad redirects to intent://, market:// and other app schemes.
                return scheme != "http" && scheme != "https"
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                currentSiteUrl = url ?: ""
                siteProxy = null
                siteProxyDuration = 0.0
                notifyPage("start", currentSiteUrl)
            }

            override fun onPageFinished(view: WebView, url: String?) {
                if (useLegacyBridge) view.evaluateJavascript(injectScript, null)
                notifyPage("finish", url ?: currentSiteUrl)
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                if (url != null) currentSiteUrl = url
            }
        }
        siteView.webChromeClient = Chrome(forApp = false)
    }

    private fun notifyPage(phase: String, url: String) {
        val o = JSONObject().put("type", "page").put("phase", phase).put("url", url)
        sendToApp(o.toString())
    }

    /** Message from the script inside the site (any frame). Always on the UI thread. */
    private fun onSiteMessage(data: String, proxy: JavaScriptReplyProxy?) {
        val o = try { JSONObject(data) } catch (e: Exception) { return }
        if (proxy != null) {
            var d = o.optDouble("duration", 0.0)
            if (d.isNaN()) d = 0.0
            when (o.optString("type")) {
                // A real user action on a video makes that frame the one we control.
                "event" -> if (siteProxy == null || proxy == siteProxy || !(siteProxyDuration >= 120 && d in 0.1..90.0)) {
                    siteProxy = proxy
                    if (d > 0) siteProxyDuration = d
                }
                // Otherwise prefer the frame with the longest video (the movie, not an ad).
                "video", "tick" -> if (siteProxy == null || (proxy != siteProxy && d > siteProxyDuration + 1)) {
                    siteProxy = proxy
                    siteProxyDuration = d
                } else if (proxy == siteProxy && d > 0) {
                    siteProxyDuration = d
                }
            }
            if (proxy != siteProxy) return
        }
        sendToApp(data)
    }

    private fun sendToApp(json: String) {
        runOnUiThread {
            appView.evaluateJavascript("window.WTNative&&WTNative.onSite(${JSONObject.quote(json)})", null)
        }
    }

    private fun sendToSite(json: String) {
        runOnUiThread {
            if (useLegacyBridge) {
                siteView.evaluateJavascript("window.__wtRecv&&window.__wtRecv(${JSONObject.quote(json)})", null)
            } else {
                try { siteProxy?.postMessage(json) } catch (e: Exception) { siteProxy = null }
            }
        }
    }

    // ------------------------------------------------------------------ bridges

    inner class AppBridge {
        @JavascriptInterface fun siteLoad(url: String) = runOnUiThread {
            siteProxy = null
            siteView.loadUrl(url)
        }

        @JavascriptInterface fun siteCommand(json: String) = sendToSite(json)

        @JavascriptInterface fun siteStop() = runOnUiThread {
            siteProxy = null
            siteView.stopLoading()
            siteView.loadUrl("about:blank")
        }

        @JavascriptInterface fun siteBack() = runOnUiThread { if (siteView.canGoBack()) siteView.goBack() }

        @JavascriptInterface fun siteReload() = runOnUiThread { siteView.reload() }

        @JavascriptInterface fun getSiteUrl(): String = currentSiteUrl

        @JavascriptInterface fun setSiteVisible(visible: Boolean) = runOnUiThread {
            siteWanted = visible
            siteView.visibility = if (visible) View.VISIBLE else View.GONE
        }

        /** Rectangle of the player area in appView, in physical pixels. */
        @JavascriptInterface fun setSiteRect(x: Int, y: Int, w: Int, h: Int) = runOnUiThread {
            val lp = FrameLayout.LayoutParams(w.coerceAtLeast(1), h.coerceAtLeast(1))
            lp.leftMargin = x
            lp.topMargin = y
            siteView.layoutParams = lp
        }

        @JavascriptInterface fun share(text: String) = runOnUiThread {
            val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
            try { startActivity(Intent.createChooser(send, "Поделиться кодом")) } catch (e: Exception) { }
        }

        @JavascriptInterface fun clipboardText(): String {
            val task = FutureTask<String> {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                val clip = cm.primaryClip
                if (clip != null && clip.itemCount > 0) clip.getItemAt(0).coerceToText(this@MainActivity).toString() else ""
            }
            runOnUiThread(task)
            return try { task.get(2, TimeUnit.SECONDS) } catch (e: Exception) { "" }
        }

        @JavascriptInterface fun setLandscape(on: Boolean) = runOnUiThread {
            landscapeLock = on
            if (customView == null) {
                requestedOrientation =
                    if (on) ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE else ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            }
            val ctrl = WindowInsetsControllerCompat(window, root)
            if (on) {
                ctrl.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                ctrl.hide(WindowInsetsCompat.Type.systemBars())
            } else {
                ctrl.show(WindowInsetsCompat.Type.systemBars())
            }
        }

        @JavascriptInterface fun keepScreenOn(on: Boolean) = runOnUiThread {
            if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }

        @JavascriptInterface fun toast(text: String) = runOnUiThread {
            Toast.makeText(this@MainActivity, text, Toast.LENGTH_SHORT).show()
        }
    }

    /** Fallback for very old WebView versions: main frame only. */
    inner class LegacyBridge {
        @JavascriptInterface fun post(json: String) = runOnUiThread { onSiteMessage(json, null) }
    }

    // ------------------------------------------------------------------ chrome client

    inner class Chrome(private val forApp: Boolean) : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            runOnUiThread {
                if (!forApp) {
                    request.deny()
                } else if (hasPerm(Manifest.permission.CAMERA) || hasPerm(Manifest.permission.RECORD_AUDIO)) {
                    grantAvailable(request) // partial access (e.g. voice only) is still useful
                } else {
                    pendingPermission?.deny()
                    pendingPermission = request
                    requestMediaPermissions()
                }
            }
        }

        override fun onShowCustomView(view: View, callback: CustomViewCallback) = enterFullscreen(view, callback)

        override fun onHideCustomView() = exitFullscreen()

        override fun onShowFileChooser(
            webView: WebView,
            filePathCallback: ValueCallback<Array<Uri>>,
            fileChooserParams: FileChooserParams
        ): Boolean {
            if (!forApp) return false
            fileCallback?.onReceiveValue(null)
            fileCallback = filePathCallback
            val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
                putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("video/*", "audio/*", "application/x-matroska"))
            }
            return try {
                startActivityForResult(Intent.createChooser(intent, "Выберите видео"), REQ_FILE)
                true
            } catch (e: ActivityNotFoundException) {
                fileCallback = null
                false
            }
        }

        // Pop-up windows (mostly ads) are not opened.
        override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean = false

        // Removes the grey "play" placeholder WebView draws over videos.
        override fun getDefaultVideoPoster(): Bitmap = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
    }

    private fun grantAvailable(request: PermissionRequest) {
        val ok = request.resources.filter {
            when (it) {
                PermissionRequest.RESOURCE_VIDEO_CAPTURE -> hasPerm(Manifest.permission.CAMERA)
                PermissionRequest.RESOURCE_AUDIO_CAPTURE -> hasPerm(Manifest.permission.RECORD_AUDIO)
                else -> false
            }
        }
        if (ok.isEmpty()) request.deny() else request.grant(ok.toTypedArray())
    }

    // ------------------------------------------------------------------ fullscreen

    private fun enterFullscreen(view: View, callback: WebChromeClient.CustomViewCallback) {
        if (customView != null) {
            callback.onCustomViewHidden()
            return
        }
        customView = view
        customCallback = callback
        fullHolder.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        fullHolder.visibility = View.VISIBLE
        val ctrl = WindowInsetsControllerCompat(window, root)
        ctrl.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        ctrl.hide(WindowInsetsCompat.Type.systemBars())
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
    }

    private fun exitFullscreen() {
        val v = customView ?: return
        customView = null
        fullHolder.removeView(v)
        fullHolder.visibility = View.GONE
        val cb = customCallback
        customCallback = null
        try { cb?.onCustomViewHidden() } catch (e: Exception) { }
        if (!landscapeLock) WindowInsetsControllerCompat(window, root).show(WindowInsetsCompat.Type.systemBars())
        requestedOrientation =
            if (landscapeLock) ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE else ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
    }

    // ------------------------------------------------------------------ permissions & results

    private fun hasPerm(p: String) = checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED

    private fun requestMediaPermissions() {
        val need = arrayOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO).filter { !hasPerm(it) }
        if (need.isNotEmpty()) requestPermissions(need.toTypedArray(), REQ_PERMS)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQ_PERMS) return
        val req = pendingPermission ?: return
        pendingPermission = null
        grantAvailable(req)
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_FILE) return
        val cb = fileCallback ?: return
        fileCallback = null
        cb.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
    }

    private fun openExternal(uri: Uri) {
        try { startActivity(Intent(Intent.ACTION_VIEW, uri)) } catch (e: Exception) { }
    }

    // ------------------------------------------------------------------ lifecycle

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (customView != null) {
            exitFullscreen()
            return
        }
        if (siteWanted && siteView.visibility == View.VISIBLE && siteView.canGoBack()) {
            siteView.goBack()
            return
        }
        appView.evaluateJavascript("(window.WTNative&&WTNative.onBack())?'yes':'no'") { result ->
            if (result == null || !result.contains("yes")) finish()
        }
    }

    override fun onResume() {
        super.onResume()
        appView.evaluateJavascript("window.WTNative&&WTNative.onResume&&WTNative.onResume()", null)
    }

    override fun onDestroy() {
        try {
            siteView.destroy()
            appView.destroy()
        } catch (e: Exception) { }
        super.onDestroy()
    }
}
