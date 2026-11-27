package expo.modules.t3nativecontrols

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal suspend fun installAndroidUpdate(
  context: Context,
  url: String,
  versionCode: Long,
  size: Long,
  sha256: String,
): String {
  val uri = URI(url)
  require(uri.scheme in setOf("http", "https") && uri.host != null && uri.userInfo == null)
  require(versionCode > 0 && size > 0 && sha256.matches(Regex("[a-f0-9]{64}")))
  val manager = context.packageManager
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !manager.canRequestPackageInstalls()) {
    withContext(Dispatchers.Main) {
      context.startActivity(Intent(
        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
        Uri.fromParts("package", context.packageName, null),
      ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
    return "permission-required"
  }

  val apk = withContext(Dispatchers.IO) {
    downloadUpdate(context, uri, versionCode, size, sha256)
  }
  withContext(Dispatchers.Main) {
    val content = FileProvider.getUriForFile(
      context,
      "${context.packageName}.FileSystemFileProvider",
      apk,
    )
    context.startActivity(Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(content, "application/vnd.android.package-archive")
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    })
  }
  return "installer-opened"
}

private fun downloadUpdate(context: Context, uri: URI, versionCode: Long, size: Long, sha256: String): File {
  require(context.cacheDir.usableSpace >= size) { "There is not enough space to download the Android update." }
  val candidate = File.createTempFile("t3-android-update-", ".apk", context.cacheDir)
  val connection = uri.toURL().openConnection() as HttpURLConnection
  try {
    connection.instanceFollowRedirects = false
    connection.connectTimeout = 10_000
    connection.readTimeout = 30_000
    check(connection.responseCode == HttpURLConnection.HTTP_OK) { "The release changed or could not be downloaded. Check for updates again." }
    val digest = MessageDigest.getInstance("SHA-256")
    var bytes = 0L
    connection.inputStream.use { input ->
      candidate.outputStream().buffered().use { output ->
        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
        while (true) {
          val count = input.read(buffer)
          if (count < 0) break
          bytes += count
          check(bytes <= size) { "The Android update is larger than the published release." }
          digest.update(buffer, 0, count)
          output.write(buffer, 0, count)
        }
      }
    }
    val receivedHash = digest.digest().joinToString("") { "%02x".format(it) }
    check(bytes == size && receivedHash == sha256) { "The Android update download did not match the published release." }
    validatePackage(context, candidate, versionCode)
    val apk = File(context.cacheDir, "t3-android-update.apk")
    check(candidate.renameTo(apk)) { "Could not prepare the Android update for installation." }
    return apk
  } finally {
    connection.disconnect()
    candidate.delete()
  }
}

@Suppress("DEPRECATION") // Android 7 and 8 use the original signature and version fields.
private fun validatePackage(context: Context, apk: File, versionCode: Long) {
  val manager = context.packageManager
  val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
    PackageManager.GET_SIGNING_CERTIFICATES
  } else {
    PackageManager.GET_SIGNATURES
  }
  val installed = manager.getPackageInfo(context.packageName, flags)
  val update = manager.getPackageArchiveInfo(apk.absolutePath, flags) ?: error("The download is not a readable APK.")
  check(update.packageName == installed.packageName) { "The update has a different application ID." }
  check(update.code() == versionCode && versionCode > installed.code()) { "The update does not have the expected newer Android version." }
  val installedSigners = installed.signers()
  check(installedSigners.isNotEmpty() && installedSigners == update.signers()) { "The update was signed with a different key." }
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
