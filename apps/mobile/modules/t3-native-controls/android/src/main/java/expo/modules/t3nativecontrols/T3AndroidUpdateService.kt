package expo.modules.t3nativecontrols

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.io.File
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class T3AndroidUpdateService : Service() {
  private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  @Volatile
  private var activeJob: Job? = null

  @Volatile
  private var activeSha256: String? = null

  @Volatile
  private var activeVersionCode: Long? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    ensureChannels(this)
    when (intent?.action) {
      ACTION_CANCEL -> {
        val cancelledSha = activeSha256
        activeJob?.cancel()
        activeJob = null
        activeSha256 = null
        activeVersionCode = null
        if (cancelledSha != null) {
          partApkFile(applicationContext.cacheDir, cancelledSha).delete()
        }
        T3AndroidUpdateManager.updateStatus(AndroidUpdateStatus(phase = "idle"))
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }

      ACTION_DOWNLOAD -> {
        val request = extractRequest(intent)
        if (request == null) {
          ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
          stopSelf(startId)
          return START_NOT_STICKY
        }

        val currentStatus = T3AndroidUpdateManager.currentStatus()
        val initialDownloaded =
          if (currentStatus.sha256 == request.sha256) currentStatus.downloadedBytes else 0L
        promoteToForeground(
          buildProgressNotification(
            versionName = request.versionName,
            downloadedBytes = initialDownloaded,
            totalBytes = request.size,
            verifying = false,
          ),
        )
        clearCompletionNotifications(this)

        if (
          activeJob?.isActive == true &&
          activeSha256 == request.sha256 &&
          activeVersionCode == request.versionCode
        ) {
          return START_NOT_STICKY
        }

        activeJob?.cancel()
        activeSha256 = request.sha256
        activeVersionCode = request.versionCode
        activeJob = serviceScope.launch {
          runDownloadJob(request, startId)
        }
        return START_NOT_STICKY
      }

      else -> {
        if (activeJob?.isActive != true) {
          stopSelf(startId)
        }
        return START_NOT_STICKY
      }
    }
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    activeJob?.cancel()
    activeJob = null
    val current = T3AndroidUpdateManager.currentStatus()
    if (current.phase == "downloading" || current.phase == "verifying") {
      T3AndroidUpdateManager.updateStatus(
        current.copy(
          phase = "error",
          errorMessage = "The background update timed out. Tap to resume the download.",
        ),
      )
    }
    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    stopSelf(startId)
  }

  override fun onDestroy() {
    activeJob?.cancel()
    serviceScope.cancel()
    super.onDestroy()
  }

  private suspend fun runDownloadJob(request: AndroidUpdateRequest, startId: Int) {
    val appContext = applicationContext
    val powerManager = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
    val wakeLock = powerManager?.newWakeLock(
      PowerManager.PARTIAL_WAKE_LOCK,
      "${appContext.packageName}:android-update",
    )?.apply {
      setReferenceCounted(false)
    }
    @Suppress("DEPRECATION")
    val wifiLock = runCatching {
      val wifiManager = appContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
      val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        WifiManager.WIFI_MODE_FULL_LOW_LATENCY
      } else {
        WifiManager.WIFI_MODE_FULL_HIGH_PERF
      }
      wifiManager?.createWifiLock(mode, "${appContext.packageName}:android-update")?.apply {
        setReferenceCounted(false)
      }
    }.getOrNull()

    try {
      runCatching { wakeLock?.acquire(WAKE_LOCK_TIMEOUT_MS) }
      runCatching { wifiLock?.acquire() }

      val uri = validateRequest(request)
      val partFile = partApkFile(appContext.cacheDir, request.sha256)
      var lastNotificationTime = 0L
      val notificationManager =
        appContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager

      downloadFileResumable(
        uri = uri,
        partFile = partFile,
        expectedSize = request.size,
        expectedSha256 = request.sha256,
        sleepBeforeRetry = { delayMs ->
          var remaining = delayMs
          while (remaining > 0L && currentCoroutineContextActive()) {
            val step = remaining.coerceAtMost(100L)
            Thread.sleep(step)
            remaining -= step
          }
        },
        isCancelled = { !currentCoroutineContextActive() },
        onProgress = { downloaded, total ->
          T3AndroidUpdateManager.updateStatus(
            AndroidUpdateStatus(
              phase = "downloading",
              versionName = request.versionName,
              versionCode = request.versionCode,
              sha256 = request.sha256,
              downloadedBytes = downloaded,
              totalBytes = total,
            ),
          )
          val now = System.nanoTime()
          if (downloaded >= total || now - lastNotificationTime >= 500_000_000L) {
            lastNotificationTime = now
            notificationManager?.notify(
              PROGRESS_NOTIFICATION_ID,
              buildProgressNotification(
                versionName = request.versionName,
                downloadedBytes = downloaded,
                totalBytes = total,
                verifying = false,
              ),
            )
          }
        },
        onVerifying = {
          T3AndroidUpdateManager.updateStatus(
            AndroidUpdateStatus(
              phase = "verifying",
              versionName = request.versionName,
              versionCode = request.versionCode,
              sha256 = request.sha256,
              downloadedBytes = request.size,
              totalBytes = request.size,
            ),
          )
          notificationManager?.notify(
            PROGRESS_NOTIFICATION_ID,
            buildProgressNotification(
              versionName = request.versionName,
              downloadedBytes = request.size,
              totalBytes = request.size,
              verifying = true,
            ),
          )
        },
      )

      val apk = finalizeDownloadedApk(appContext, partFile, request)
      T3AndroidUpdateManager.updateStatus(
        AndroidUpdateStatus(
          phase = "ready",
          versionName = request.versionName,
          versionCode = request.versionCode,
          sha256 = request.sha256,
          downloadedBytes = request.size,
          totalBytes = request.size,
        ),
      )

      withContext(Dispatchers.Main) {
        ServiceCompat.stopForeground(this@T3AndroidUpdateService, ServiceCompat.STOP_FOREGROUND_REMOVE)
        if (isAppInForegroundAndInteractive(appContext)) {
          runCatching { launchApkInstaller(appContext, apk) }.onFailure {
            postReadyNotification(appContext, request.versionName, apk)
          }
        } else {
          postReadyNotification(appContext, request.versionName, apk)
        }
      }
    } catch (_: CancellationException) {
      // Cancelled intentionally by ACTION_CANCEL or a superseding download.
    } catch (error: Throwable) {
      val message = error.message?.takeIf { it.isNotBlank() }
        ?: "The Android update download failed. Tap to try again."
      val partFile = partApkFile(appContext.cacheDir, request.sha256)
      val savedBytes = if (partFile.isFile) partFile.length().coerceIn(0L, request.size) else 0L
      T3AndroidUpdateManager.updateStatus(
        AndroidUpdateStatus(
          phase = "error",
          versionName = request.versionName,
          versionCode = request.versionCode,
          sha256 = request.sha256,
          downloadedBytes = savedBytes,
          totalBytes = request.size,
          errorMessage = message,
        ),
      )
      withContext(Dispatchers.Main) {
        ServiceCompat.stopForeground(this@T3AndroidUpdateService, ServiceCompat.STOP_FOREGROUND_REMOVE)
        if (!isAppInForegroundAndInteractive(appContext)) {
          postErrorNotification(appContext, request.versionName, message)
        }
      }
    } finally {
      runCatching {
        if (wifiLock?.isHeld == true) wifiLock.release()
      }
      runCatching {
        if (wakeLock?.isHeld == true) wakeLock.release()
      }
      if (activeSha256 == request.sha256 && activeVersionCode == request.versionCode) {
        activeSha256 = null
        activeVersionCode = null
        activeJob = null
        stopSelf(startId)
      }
    }
  }

  private fun currentCoroutineContextActive(): Boolean = activeJob?.isActive == true

  private fun promoteToForeground(notification: Notification) {
    val serviceType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
    } else {
      0
    }
    ServiceCompat.startForeground(this, PROGRESS_NOTIFICATION_ID, notification, serviceType)
  }

  private fun buildProgressNotification(
    versionName: String,
    downloadedBytes: Long,
    totalBytes: Long,
    verifying: Boolean,
  ): Notification {
    val percent = if (totalBytes > 0L) {
      ((downloadedBytes * 100L) / totalBytes).toInt().coerceIn(0, 100)
    } else {
      0
    }
    val cancelIntent = Intent(this, T3AndroidUpdateService::class.java).apply {
      action = ACTION_CANCEL
    }
    val cancelPendingIntent = PendingIntent.getService(
      this,
      REQUEST_CODE_CANCEL,
      cancelIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val openAppIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
      addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }
    val openAppPendingIntent = openAppIntent?.let {
      PendingIntent.getActivity(
        this,
        REQUEST_CODE_OPEN_APP,
        it,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }
    val contentText = if (verifying) {
      "Verifying update package…"
    } else {
      "$percent% · ${formatMegabytes(downloadedBytes)} / ${formatMegabytes(totalBytes)}"
    }
    return NotificationCompat.Builder(this, PROGRESS_CHANNEL_ID)
      .setSmallIcon(applicationInfo.icon)
      .setContentTitle("Downloading T3 Code $versionName")
      .setContentText(contentText)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setCategory(NotificationCompat.CATEGORY_PROGRESS)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setProgress(100, percent, verifying)
      .apply {
        if (openAppPendingIntent != null) setContentIntent(openAppPendingIntent)
      }
      .addAction(0, "Cancel", cancelPendingIntent)
      .build()
  }

  private fun postReadyNotification(context: Context, versionName: String, apk: File) {
    val notificationManager =
      context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    ensureChannels(context)
    val installerIntent = buildApkInstallerIntent(context, apk)
    val installPendingIntent = PendingIntent.getActivity(
      context,
      REQUEST_CODE_INSTALL,
      installerIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val notification = NotificationCompat.Builder(context, READY_CHANNEL_ID)
      .setSmallIcon(context.applicationInfo.icon)
      .setContentTitle("T3 Code $versionName ready to install")
      .setContentText("Tap to install the downloaded update.")
      .setAutoCancel(true)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setCategory(NotificationCompat.CATEGORY_STATUS)
      .setContentIntent(installPendingIntent)
      .build()
    notificationManager.notify(RESULT_NOTIFICATION_ID, notification)
  }

  private fun postErrorNotification(context: Context, versionName: String, message: String) {
    val notificationManager =
      context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    ensureChannels(context)
    val openAppIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
      addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }
    val openAppPendingIntent = openAppIntent?.let {
      PendingIntent.getActivity(
        context,
        REQUEST_CODE_OPEN_APP,
        it,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }
    val notification = NotificationCompat.Builder(context, READY_CHANNEL_ID)
      .setSmallIcon(context.applicationInfo.icon)
      .setContentTitle("T3 Code $versionName update failed")
      .setContentText(message)
      .setStyle(NotificationCompat.BigTextStyle().bigText(message))
      .setAutoCancel(true)
      .setPriority(NotificationCompat.PRIORITY_DEFAULT)
      .apply {
        if (openAppPendingIntent != null) setContentIntent(openAppPendingIntent)
      }
      .build()
    notificationManager.notify(RESULT_NOTIFICATION_ID, notification)
  }

  private fun extractRequest(intent: Intent): AndroidUpdateRequest? {
    val url = intent.getStringExtra(EXTRA_URL) ?: return null
    val versionName = intent.getStringExtra(EXTRA_VERSION_NAME) ?: return null
    val versionCode = intent.getLongExtra(EXTRA_VERSION_CODE, -1L)
    val size = intent.getLongExtra(EXTRA_SIZE, -1L)
    val sha256 = intent.getStringExtra(EXTRA_SHA256) ?: return null
    if (versionCode <= 0L || size <= 0L) return null
    return AndroidUpdateRequest(
      url = url,
      versionName = versionName,
      versionCode = versionCode,
      size = size,
      sha256 = sha256,
    )
  }

  companion object {
    private const val ACTION_DOWNLOAD = "expo.modules.t3nativecontrols.action.ANDROID_UPDATE_DOWNLOAD"
    private const val ACTION_CANCEL = "expo.modules.t3nativecontrols.action.ANDROID_UPDATE_CANCEL"
    private const val EXTRA_URL = "url"
    private const val EXTRA_VERSION_NAME = "versionName"
    private const val EXTRA_VERSION_CODE = "versionCode"
    private const val EXTRA_SIZE = "size"
    private const val EXTRA_SHA256 = "sha256"

    private const val PROGRESS_CHANNEL_ID = "t3-android-update-progress"
    private const val READY_CHANNEL_ID = "t3-android-update-ready"
    private const val PROGRESS_NOTIFICATION_ID = 73_401
    private const val RESULT_NOTIFICATION_ID = 73_402
    private const val REQUEST_CODE_CANCEL = 73_411
    private const val REQUEST_CODE_OPEN_APP = 73_412
    private const val REQUEST_CODE_INSTALL = 73_413
    private const val WAKE_LOCK_TIMEOUT_MS = 15L * 60L * 1000L

    internal fun startDownload(context: Context, request: AndroidUpdateRequest) {
      val intent = Intent(context, T3AndroidUpdateService::class.java).apply {
        action = ACTION_DOWNLOAD
        putExtra(EXTRA_URL, request.url)
        putExtra(EXTRA_VERSION_NAME, request.versionName)
        putExtra(EXTRA_VERSION_CODE, request.versionCode)
        putExtra(EXTRA_SIZE, request.size)
        putExtra(EXTRA_SHA256, request.sha256)
      }
      ContextCompat.startForegroundService(context, intent)
    }

    fun cancelDownload(context: Context) {
      val intent = Intent(context, T3AndroidUpdateService::class.java).apply {
        action = ACTION_CANCEL
      }
      runCatching { context.startService(intent) }
    }

    fun clearCompletionNotifications(context: Context) {
      val notificationManager =
        context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
      notificationManager.cancel(RESULT_NOTIFICATION_ID)
    }

    private fun ensureChannels(context: Context) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      val notificationManager =
        context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
      notificationManager.createNotificationChannels(
        listOf(
          NotificationChannel(
            PROGRESS_CHANNEL_ID,
            "App update downloads",
            NotificationManager.IMPORTANCE_LOW,
          ).apply {
            setShowBadge(false)
          },
          NotificationChannel(
            READY_CHANNEL_ID,
            "App update alerts",
            NotificationManager.IMPORTANCE_HIGH,
          ),
        ),
      )
    }

    private fun formatMegabytes(bytes: Long): String {
      val mb = bytes.coerceAtLeast(0L).toDouble() / (1024.0 * 1024.0)
      return String.format(Locale.US, "%.1f MB", mb)
    }
  }
}
