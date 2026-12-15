package expo.modules.t3nativecontrols

import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.net.URI
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class T3AndroidUpdateTest {
  private fun sha256Hex(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

  private data class HttpRequest(
    val path: String,
    val headers: Map<String, String>,
  )

  private fun startStubServer(handler: (HttpRequest, OutputStream) -> Unit): Pair<Int, () -> Unit> {
    val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    val worker = thread(isDaemon = true) {
      while (!server.isClosed) {
        val socket = try {
          server.accept()
        } catch (_: SocketException) {
          break
        }
        try {
          socket.use { client ->
            val reader = BufferedReader(InputStreamReader(client.getInputStream()))
            val requestLine = reader.readLine() ?: return@use
            val path = requestLine.split(" ").getOrNull(1) ?: "/"
            val headers = mutableMapOf<String, String>()
            while (true) {
              val line = reader.readLine() ?: break
              if (line.isEmpty()) break
              val sep = line.indexOf(':')
              if (sep > 0) {
                headers[line.substring(0, sep).trim().lowercase()] =
                  line.substring(sep + 1).trim()
              }
            }
            handler(HttpRequest(path, headers), client.getOutputStream())
          }
        } catch (_: Throwable) {
          // Ignore client disconnects during simulated mid-stream drop tests.
        }
      }
    }
    return server.localPort to {
      server.close()
      worker.join(2_000)
    }
  }

  @Test
  fun resumesAfterMidStreamConnectionDropUsingRange() {
    val payload = ByteArray(128 * 1024) { index -> (index % 251).toByte() }
    val expectedHash = sha256Hex(payload)
    val requests = AtomicInteger(0)
    val observedRanges = mutableListOf<String?>()

    val (port, stopServer) = startStubServer { req, out ->
      val call = requests.incrementAndGet()
      val rangeHeader = req.headers["range"]
      observedRanges.add(rangeHeader)
      if (call == 1) {
        val firstChunk = 40 * 1024
        out.write(
          (
            "HTTP/1.1 200 OK\r\n" +
              "Accept-Ranges: bytes\r\n" +
              "Content-Length: ${payload.size}\r\n" +
              "Connection: close\r\n\r\n"
            ).toByteArray(),
        )
        out.write(payload, 0, firstChunk)
        out.flush()
        return@startStubServer
      }
      val start = Regex("""bytes=(\d+)-""").matchEntire(rangeHeader ?: "")?.groupValues?.get(1)?.toInt() ?: 0
      val remaining = payload.size - start
      out.write(
        (
          "HTTP/1.1 206 Partial Content\r\n" +
            "Accept-Ranges: bytes\r\n" +
            "Content-Range: bytes $start-${payload.size - 1}/${payload.size}\r\n" +
            "Content-Length: $remaining\r\n" +
            "Connection: close\r\n\r\n"
          ).toByteArray(),
      )
      out.write(payload, start, remaining)
      out.flush()
    }

    val tempDir = Files.createTempDirectory("t3-update-resume-test").toFile()
    try {
      val partFile = File(tempDir, "t3-android-update-$expectedHash.part")
      var verified = false
      downloadFileResumable(
        uri = URI("http://127.0.0.1:$port/update.apk"),
        partFile = partFile,
        expectedSize = payload.size.toLong(),
        expectedSha256 = expectedHash,
        sleepBeforeRetry = {},
        onVerifying = { verified = true },
      )
      assertTrue(verified)
      assertEquals(2, requests.get())
      assertNull(observedRanges[0])
      assertEquals("bytes=${40 * 1024}-", observedRanges[1])
      assertArrayEquals(payload, partFile.readBytes())
    } finally {
      stopServer()
      tempDir.deleteRecursively()
    }
  }

  @Test
  fun fallsBackToFullDownloadWhenServerIgnoresRangeWith200Ok() {
    val payload = ByteArray(16 * 1024) { index -> ((index * 7) % 256).toByte() }
    val expectedHash = sha256Hex(payload)

    val (port, stopServer) = startStubServer { _, out ->
      out.write(
        (
          "HTTP/1.1 200 OK\r\n" +
            "Content-Length: ${payload.size}\r\n" +
            "Connection: close\r\n\r\n"
          ).toByteArray(),
      )
      out.write(payload)
      out.flush()
    }

    val tempDir = Files.createTempDirectory("t3-update-200-test").toFile()
    try {
      val partFile = File(tempDir, "t3-android-update-$expectedHash.part")
      partFile.writeBytes(ByteArray(4096) { 0x55 })
      downloadFileResumable(
        uri = URI("http://127.0.0.1:$port/update.apk"),
        partFile = partFile,
        expectedSize = payload.size.toLong(),
        expectedSha256 = expectedHash,
        sleepBeforeRetry = {},
      )
      assertArrayEquals(payload, partFile.readBytes())
    } finally {
      stopServer()
      tempDir.deleteRecursively()
    }
  }

  @Test
  fun deletesPartFileOnSha256MismatchAndDoesNotRetry404() {
    val payload = "corrupted-apk-bytes".toByteArray()
    val wrongHash = "a".repeat(64)
    val calls = AtomicInteger(0)

    val (port, stopServer) = startStubServer { req, out ->
      if (req.path == "/corrupt.apk") {
        out.write(
          (
            "HTTP/1.1 200 OK\r\n" +
              "Content-Length: ${payload.size}\r\n" +
              "Connection: close\r\n\r\n"
            ).toByteArray(),
        )
        out.write(payload)
        out.flush()
      } else {
        calls.incrementAndGet()
        out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
        out.flush()
      }
    }

    val tempDir = Files.createTempDirectory("t3-update-error-test").toFile()
    try {
      val corruptPart = File(tempDir, "t3-android-update-$wrongHash.part")
      var threwMismatch = false
      try {
        downloadFileResumable(
          uri = URI("http://127.0.0.1:$port/corrupt.apk"),
          partFile = corruptPart,
          expectedSize = payload.size.toLong(),
          expectedSha256 = wrongHash,
          sleepBeforeRetry = {},
        )
      } catch (_: NonRetryableAndroidUpdateException) {
        threwMismatch = true
      }
      assertTrue(threwMismatch)
      assertFalse(corruptPart.exists())

      val missingPart = File(tempDir, "t3-android-update-$wrongHash.part")
      var threwMissing = false
      try {
        downloadFileResumable(
          uri = URI("http://127.0.0.1:$port/missing.apk"),
          partFile = missingPart,
          expectedSize = payload.size.toLong(),
          expectedSha256 = wrongHash,
          sleepBeforeRetry = {},
        )
      } catch (_: NonRetryableAndroidUpdateException) {
        threwMissing = true
      }
      assertTrue(threwMissing)
      assertEquals(1, calls.get())
    } finally {
      stopServer()
      tempDir.deleteRecursively()
    }
  }

  @Test
  fun parsesContentRangeAndCleansUpStaleFiles() {
    assertEquals(1024L to 4096L, parseContentRangeStartAndTotal("bytes 1024-4095/4096"))
    assertNull(parseContentRangeStartAndTotal("bytes */4096"))
    assertNull(parseContentRangeStartAndTotal("bytes 500-100/4096"))

    val tempDir = Files.createTempDirectory("t3-update-cleanup-test").toFile()
    try {
      val keepSha = "b".repeat(64)
      val oldApk = File(tempDir, "t3-android-update-${"c".repeat(64)}.apk").apply { writeText("old") }
      val legacyApk = File(tempDir, "t3-android-update.apk").apply { writeText("legacy") }
      val keepApk = File(tempDir, "t3-android-update-$keepSha.apk").apply { writeText("keep") }
      val keepPart = File(tempDir, "t3-android-update-$keepSha.part").apply { writeText("part") }
      val unrelated = File(tempDir, "other-file.apk").apply { writeText("other") }

      cleanupStaleUpdateFiles(tempDir, keepSha)

      assertFalse(oldApk.exists())
      assertFalse(legacyApk.exists())
      assertTrue(keepApk.exists())
      assertTrue(keepPart.exists())
      assertTrue(unrelated.exists())
    } finally {
      tempDir.deleteRecursively()
    }
  }
}
