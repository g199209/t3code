package expo.modules.t3nativecontrols

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArraySet
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal data class AndroidUpdateRequest(
  val url: String,
  val versionName: String,
  val versionCode: Long,
  val size: Long,
  val sha256: String,
)

internal data class AndroidUpdateStatus(
  val phase: String,
  val versionName: String? = null,
  val versionCode: Long? = null,
  val sha256: String? = null,
  val downloadedBytes: Long = 0L,
  val totalBytes: Long = 0L,
  val errorMessage: String? = null,
) {
  fun toMap(): Map<String, Any?> = mapOf(
    "phase" to phase,
    "versionName" to versionName,
    "versionCode" to versionCode?.toDouble(),
    "sha256" to sha256,
    "downloadedBytes" to downloadedBytes.toDouble(),
    "totalBytes" to totalBytes.toDouble(),
    "errorMessage" to errorMessage,
  )
}

internal class NonRetryableAndroidUpdateException(message: String) : IllegalStateException(message)

internal object T3AndroidUpdateManager {
  private val listeners = CopyOnWriteArraySet<(AndroidUpdateStatus) -> Unit>()

  @Volatile
  private var status: AndroidUpdateStatus = AndroidUpdateStatus(phase = "idle")

  fun addListener(listener: (AndroidUpdateStatus) -> Unit): () -> Unit {
    listeners.add(listener)
    return { listeners.remove(listener) }
  }

  fun currentStatus(): AndroidUpdateStatus = status

  fun updateStatus(next: AndroidUpdateStatus) {
    status = next
    for (listener in listeners) {
      listener(next)
    }
  }

  suspend fun startUpdate(context: Context, request: AndroidUpdateRequest): String {
    validateRequest(request)
    val appContext = context.applicationContext
    val manager = appContext.packageManager
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !manager.canRequestPackageInstalls()) {
      withContext(Dispatchers.Main) {
        appContext.startActivity(
          Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.fromParts("package", appContext.packageName, null),
          ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
      }
      return "permission-required"
    }

    val cached = withContext(Dispatchers.IO) {
      findVerifiedCachedApk(appContext, request.versionCode, request.size, request.sha256)
    }
    if (cached != null) {
      updateStatus(
        AndroidUpdateStatus(
          phase = "ready",
          versionName = request.versionName,
          versionCode = request.versionCode,
          sha256 = request.sha256,
          downloadedBytes = request.size,
          totalBytes = request.size,
        ),
      )
      T3AndroidUpdateService.clearCompletionNotifications(appContext)
      withContext(Dispatchers.Main) {
        launchApkInstaller(appContext, cached)
      }
      return "installer-opened"
    }

    val current = status
    if (
      (current.phase == "downloading" || current.phase == "verifying") &&
      current.sha256 == request.sha256 &&
      current.versionCode == request.versionCode
    ) {
      return "downloading"
    }

    val existingBytes = withContext(Dispatchers.IO) {
      cleanupStaleUpdateFiles(appContext.cacheDir, request.sha256)
      val part = partApkFile(appContext.cacheDir, request.sha256)
      val len = if (part.isFile) part.length() else 0L
      val existing = if (len in 0L..request.size) len else 0L
      val requiredSpace = (request.size - existing).coerceAtLeast(0L)
      require(appContext.cacheDir.usableSpace >= requiredSpace) {
        "There is not enough space to download the Android update."
      }
      existing
    }

    updateStatus(
      AndroidUpdateStatus(
        phase = "downloading",
        versionName = request.versionName,
        versionCode = request.versionCode,
        sha256 = request.sha256,
        downloadedBytes = existingBytes,
        totalBytes = request.size,
      ),
    )
    T3AndroidUpdateService.startDownload(appContext, request)
    return "downloading"
  }

  fun cancelUpdate(context: Context) {
    T3AndroidUpdateService.cancelDownload(context.applicationContext)
    val current = status
    if (current.phase == "downloading" || current.phase == "verifying") {
      updateStatus(AndroidUpdateStatus(phase = "idle"))
    }
  }

  suspend fun installReadyUpdate(context: Context): String {
    val current = status
    val versionCode = current.versionCode ?: error("No downloaded Android update is ready.")
    val sha256 = current.sha256 ?: error("No downloaded Android update is ready.")
    val size = current.totalBytes
    val appContext = context.applicationContext
    val manager = appContext.packageManager
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !manager.canRequestPackageInstalls()) {
      withContext(Dispatchers.Main) {
        appContext.startActivity(
          Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.fromParts("package", appContext.packageName, null),
          ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
      }
      return "permission-required"
    }
    val apk = withContext(Dispatchers.IO) {
      findVerifiedCachedApk(appContext, versionCode, size, sha256)
    }
    if (apk == null) {
      updateStatus(AndroidUpdateStatus(phase = "idle"))
      error("The downloaded Android update is no longer available. Check for updates again.")
    }
    T3AndroidUpdateService.clearCompletionNotifications(appContext)
    withContext(Dispatchers.Main) {
      launchApkInstaller(appContext, apk)
    }
    return "installer-opened"
  }
}

internal fun validateRequest(request: AndroidUpdateRequest): URI {
  val uri = URI(request.url)
  require(uri.scheme in setOf("http", "https") && uri.host != null && uri.userInfo == null) {
    "The Android update URL is invalid."
  }
  require(request.versionCode > 0 && request.size > 0 && request.sha256.matches(Regex("[a-f0-9]{64}"))) {
    "The Android update metadata is invalid."
  }
  return uri
}

internal fun cachedApkFile(cacheDir: File, sha256: String): File =
  File(cacheDir, "t3-android-update-$sha256.apk")

internal fun partApkFile(cacheDir: File, sha256: String): File =
  File(cacheDir, "t3-android-update-$sha256.part")

internal fun cleanupStaleUpdateFiles(cacheDir: File, keepSha256: String) {
  val keepApkName = cachedApkFile(cacheDir, keepSha256).name
  val keepPartName = partApkFile(cacheDir, keepSha256).name
  cacheDir.listFiles()?.forEach { file ->
    val name = file.name
    if (
      name.startsWith("t3-android-update") &&
      (name.endsWith(".apk") || name.endsWith(".part")) &&
      name != keepApkName &&
      name != keepPartName
    ) {
      file.delete()
    }
  }
}

internal fun findVerifiedCachedApk(
  context: Context,
  versionCode: Long,
  size: Long,
  sha256: String,
): File? {
  val apk = cachedApkFile(context.cacheDir, sha256)
  if (!apk.isFile || apk.length() != size) return null
  return try {
    if (computeFileSha256(apk) != sha256) {
      apk.delete()
      return null
    }
    validatePackage(context, apk, versionCode)
    apk
  } catch (_: Throwable) {
    apk.delete()
    null
  }
}

internal fun buildApkInstallerIntent(context: Context, apk: File): Intent {
  val content = FileProvider.getUriForFile(
    context,
    "${context.packageName}.FileSystemFileProvider",
    apk,
  )
  return Intent(Intent.ACTION_VIEW).apply {
    setDataAndType(content, "application/vnd.android.package-archive")
    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
  }
}

internal fun launchApkInstaller(context: Context, apk: File) {
  context.startActivity(buildApkInstallerIntent(context, apk))
}

internal fun isAppInForegroundAndInteractive(context: Context): Boolean {
  val powerManager = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
  if (powerManager != null && !powerManager.isInteractive) return false
  val activityManager = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
    ?: return false
  val myPid = android.os.Process.myPid()
  return activityManager.runningAppProcesses?.any {
    it.pid == myPid && it.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
  } == true
}

internal fun computeFileSha256(file: File, isCancelled: () -> Boolean = { false }): String {
  val digest = MessageDigest.getInstance("SHA-256")
  file.inputStream().buffered(65_536).use { input ->
    val buffer = ByteArray(65_536)
    while (true) {
      if (isCancelled()) throw CancellationException("Android update download cancelled.")
      val count = input.read(buffer)
      if (count < 0) break
      digest.update(buffer, 0, count)
    }
  }
  return digest.digest().joinToString("") { "%02x".format(it) }
}

internal fun parseContentRangeStartAndTotal(header: String?): Pair<Long, Long>? {
  if (header == null) return null
  val match = Regex("""^bytes\s+(\d+)-(\d+)/(\d+)$""").matchEntire(header.trim()) ?: return null
  val start = match.groupValues[1].toLongOrNull() ?: return null
  val end = match.groupValues[2].toLongOrNull() ?: return null
  val total = match.groupValues[3].toLongOrNull() ?: return null
  if (start > end || end >= total) return null
  return start to total
}

internal fun downloadFileResumable(
  uri: URI,
  partFile: File,
  expectedSize: Long,
  expectedSha256: String,
  maxAttempts: Int = 5,
  sleepBeforeRetry: (Long) -> Unit = { Thread.sleep(it) },
  isCancelled: () -> Boolean = { false },
  onProgress: (downloadedBytes: Long, totalBytes: Long) -> Unit = { _, _ -> },
  onVerifying: () -> Unit = {},
) {
  partFile.parentFile?.mkdirs()
  var attempt = 0
  var lastIoError: IOException? = null

  while (attempt < maxAttempts) {
    if (isCancelled()) throw CancellationException("Android update download cancelled.")
    var existingBytes = if (partFile.isFile) partFile.length() else 0L
    if (existingBytes > expectedSize) {
      partFile.delete()
      existingBytes = 0L
    }
    if (existingBytes == expectedSize) {
      onProgress(expectedSize, expectedSize)
      break
    }

    attempt += 1
    var connection: HttpURLConnection? = null
    try {
      connection = (uri.toURL().openConnection() as HttpURLConnection).apply {
        instanceFollowRedirects = false
        connectTimeout = 15_000
        readTimeout = 60_000
        if (existingBytes > 0L) {
          setRequestProperty("Range", "bytes=$existingBytes-")
        }
      }
      val statusCode = connection.responseCode
      val append: Boolean
      var bytesWritten: Long

      when (statusCode) {
        HttpURLConnection.HTTP_PARTIAL -> {
          val parsedRange = parseContentRangeStartAndTotal(connection.getHeaderField("Content-Range"))
          if (parsedRange == null || parsedRange.first != existingBytes || parsedRange.second != expectedSize) {
            partFile.delete()
            lastIoError = IOException("Server returned an unexpected Content-Range header.")
            continue
          }
          append = true
          bytesWritten = existingBytes
        }

        HttpURLConnection.HTTP_OK -> {
          append = false
          bytesWritten = 0L
        }

        416 -> {
          partFile.delete()
          lastIoError = IOException("Server rejected the resumed byte range.")
          continue
        }

        else -> {
          throw NonRetryableAndroidUpdateException(
            "The release changed or could not be downloaded. Check for updates again.",
          )
        }
      }

      onProgress(bytesWritten, expectedSize)
      var lastReportedBytes = bytesWritten
      var lastReportedTime = System.nanoTime()

      connection.inputStream.use { input ->
        FileOutputStream(partFile, append).buffered(65_536).use { output ->
          val buffer = ByteArray(65_536)
          while (true) {
            if (isCancelled()) throw CancellationException("Android update download cancelled.")
            val count = input.read(buffer)
            if (count < 0) break
            bytesWritten += count
            if (bytesWritten > expectedSize) {
              partFile.delete()
              throw NonRetryableAndroidUpdateException(
                "The Android update is larger than the published release.",
              )
            }
            output.write(buffer, 0, count)
            val now = System.nanoTime()
            if (
              bytesWritten == expectedSize ||
              bytesWritten - lastReportedBytes >= 262_144L ||
              now - lastReportedTime >= 250_000_000L
            ) {
              lastReportedBytes = bytesWritten
              lastReportedTime = now
              onProgress(bytesWritten, expectedSize)
            }
          }
          output.flush()
        }
      }

      if (bytesWritten == expectedSize) {
        onProgress(expectedSize, expectedSize)
        break
      }
      lastIoError = IOException("Connection closed after $bytesWritten of $expectedSize bytes.")
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (nonRetryable: NonRetryableAndroidUpdateException) {
      throw nonRetryable
    } catch (io: IOException) {
      lastIoError = io
    } finally {
      connection?.disconnect()
    }

    if (attempt < maxAttempts && !isCancelled()) {
      val delayMs = (attempt * 1_500L).coerceAtMost(6_000L)
      sleepBeforeRetry(delayMs)
    }
  }

  if (isCancelled()) throw CancellationException("Android update download cancelled.")
  if (!partFile.isFile || partFile.length() != expectedSize) {
    throw lastIoError ?: IOException("The Android update download did not finish.")
  }

  onVerifying()
  val receivedHash = computeFileSha256(partFile, isCancelled)
  if (receivedHash != expectedSha256) {
    partFile.delete()
    throw NonRetryableAndroidUpdateException(
      "The Android update download did not match the published release.",
    )
  }
}

internal fun finalizeDownloadedApk(
  context: Context,
  partFile: File,
  request: AndroidUpdateRequest,
): File {
  try {
    validatePackage(context, partFile, request.versionCode)
    val apk = cachedApkFile(context.cacheDir, request.sha256)
    if (apk.exists()) apk.delete()
    check(partFile.renameTo(apk)) { "Could not prepare the Android update for installation." }
    cleanupStaleUpdateFiles(context.cacheDir, request.sha256)
    return apk
  } catch (error: Throwable) {
    partFile.delete()
    throw error
  }
}

@Suppress("DEPRECATION") // Android 7 and 8 use the original signature and version fields.
internal fun validatePackage(context: Context, apk: File, versionCode: Long) {
  val manager = context.packageManager
  val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
    PackageManager.GET_SIGNING_CERTIFICATES
  } else {
    PackageManager.GET_SIGNATURES
  }
  val installed = manager.getPackageInfo(context.packageName, flags)
  val update = manager.getPackageArchiveInfo(apk.absolutePath, flags)
    ?: error("The download is not a readable APK.")
  check(update.packageName == installed.packageName) {
    "The update has a different application ID."
  }
  check(update.code() == versionCode && versionCode > installed.code()) {
    "The update does not have the expected newer Android version."
  }
  val installedSigners = installed.signers()
  check(installedSigners.isNotEmpty() && installedSigners == update.signers()) {
    "The update was signed with a different key."
  }
}

@Suppress("DEPRECATION")
private fun PackageInfo.code(): Long = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
  longVersionCode
} else {
  versionCode.toLong()
}

@Suppress("DEPRECATION")
private fun PackageInfo.signers() = (
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) signingInfo?.apkContentsSigners else signatures
)?.toSet().orEmpty()
