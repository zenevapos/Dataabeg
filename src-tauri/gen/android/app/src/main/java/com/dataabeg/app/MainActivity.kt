package com.dataabeg.app

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

class MainActivity : TauriActivity() {
  private var activeWebView: WebView? = null

  companion object {
    private const val CHANNEL_ID = "dataabeg_deals"
    private const val REQ_POST_NOTIFICATIONS = 4012
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    createNotificationChannel()
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    val targetUrl = intent.getStringExtra("target_url")
    if (!targetUrl.isNullOrBlank()) {
      val fullUrl = if (targetUrl.startsWith("http")) {
        targetUrl
      } else {
        "https://dataabeg.vercel.app${if (targetUrl.startsWith("/")) targetUrl else "/$targetUrl"}"
      }
      activeWebView?.post {
        activeWebView?.loadUrl(fullUrl)
      }
    }
  }

  private fun createNotificationChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val name = "DataAbeg Deals & Alerts"
      val desc = "Instant MTN Awoof price drops, promo alerts, and DataAbeg broadcasts"
      val importance = NotificationManager.IMPORTANCE_HIGH
      val channel = NotificationChannel(CHANNEL_ID, name, importance).apply {
        description = desc
        enableVibration(true)
      }
      val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      nm.createNotificationChannel(channel)
    }
  }

  inner class DataAbegNativeBridge {
    @JavascriptInterface
    fun isNativeApp(): Boolean = true

    @JavascriptInterface
    fun hasNotificationPermission(): Boolean {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
        return true
      }
      return ContextCompat.checkSelfPermission(
        this@MainActivity,
        Manifest.permission.POST_NOTIFICATIONS
      ) == PackageManager.PERMISSION_GRANTED
    }

    @JavascriptInterface
    fun requestNotificationPermission() {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !hasNotificationPermission()) {
        runOnUiThread {
          ActivityCompat.requestPermissions(
            this@MainActivity,
            arrayOf(Manifest.permission.POST_NOTIFICATIONS),
            REQ_POST_NOTIFICATIONS
          )
        }
      }
    }

    @JavascriptInterface
    fun showNotification(title: String, body: String, targetUrl: String?) {
      if (!hasNotificationPermission()) {
        requestNotificationPermission()
        return
      }
      try {
        val openIntent = Intent(this@MainActivity, MainActivity::class.java).apply {
          flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
          putExtra("target_url", targetUrl ?: "/dashboard/data")
        }
        val notifId = (System.currentTimeMillis() % Int.MAX_VALUE).toInt()
        val pendingIntent = PendingIntent.getActivity(
          this@MainActivity,
          notifId,
          openIntent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(this@MainActivity, CHANNEL_ID)
          .setSmallIcon(R.mipmap.ic_launcher)
          .setContentTitle(title.ifBlank { "DataAbeg Alert" })
          .setContentText(body)
          .setStyle(NotificationCompat.BigTextStyle().bigText(body))
          .setPriority(NotificationCompat.PRIORITY_HIGH)
          .setDefaults(NotificationCompat.DEFAULT_ALL)
          .setAutoCancel(true)
          .setContentIntent(pendingIntent)

        NotificationManagerCompat.from(this@MainActivity).notify(notifId, builder.build())
      } catch (e: SecurityException) {
        e.printStackTrace()
      } catch (e: Exception) {
        e.printStackTrace()
      }
    }

    @JavascriptInterface
    fun getFcmToken(): String = ""
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    activeWebView = webView

    webView.settings.domStorageEnabled = true
    webView.settings.javaScriptEnabled = true
    webView.settings.javaScriptCanOpenWindowsAutomatically = true
    webView.addJavascriptInterface(DataAbegNativeBridge(), "DataAbegNative")

    // If launched by tapping a notification, navigate straight to the offer page
    val initialTarget = intent?.getStringExtra("target_url")
    if (!initialTarget.isNullOrBlank()) {
      val fullUrl = if (initialTarget.startsWith("http")) {
        initialTarget
      } else {
        "https://dataabeg.vercel.app${if (initialTarget.startsWith("/")) initialTarget else "/$initialTarget"}"
      }
      webView.post { webView.loadUrl(fullUrl) }
    }

    webView.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
        val url = request?.url?.toString() ?: return false
        return handleCustomUri(view, url)
      }

      @Deprecated("Deprecated in Java")
      override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
        if (url == null) return false
        return handleCustomUri(view, url)
      }

      private fun handleCustomUri(view: WebView?, url: String): Boolean {
        if (url.startsWith("http://") || url.startsWith("https://")) {
          return false
        }

        try {
          val intent = if (url.startsWith("intent://")) {
            Intent.parseUri(url, Intent.URI_INTENT_SCHEME)
          } else {
            Intent(Intent.ACTION_VIEW, Uri.parse(url))
          }

          if (intent != null) {
            intent.flags = Intent.FLAG_ACTIVITY_NEW_TASK

            try {
              startActivity(intent)
              return true
            } catch (e: Exception) {
              val fallbackUrl = intent.getStringExtra("browser_fallback_url")
              if (fallbackUrl != null && fallbackUrl.startsWith("http")) {
                view?.loadUrl(fallbackUrl)
                return true
              }
              if (url.startsWith("btravel://") || url.startsWith("opay://")) {
                try {
                  val marketIntent = Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=team.opay.pay"))
                  marketIntent.flags = Intent.FLAG_ACTIVITY_NEW_TASK
                  startActivity(marketIntent)
                  return true
                } catch (e2: Exception) {
                  try {
                    val webIntent = Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=team.opay.pay"))
                    webIntent.flags = Intent.FLAG_ACTIVITY_NEW_TASK
                    startActivity(webIntent)
                    return true
                  } catch (e3: Exception) {}
                }
              }
            }
          }
        } catch (e: Exception) {
          e.printStackTrace()
        }
        return true
      }
    }
  }
}
