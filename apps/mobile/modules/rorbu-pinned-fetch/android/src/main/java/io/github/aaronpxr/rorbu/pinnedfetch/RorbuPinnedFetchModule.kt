package io.github.aaronpxr.rorbu.pinnedfetch

import android.net.Uri
import android.util.Base64
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import java.io.File
import java.io.IOException
import java.io.InterruptedIOException
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/** Mirrors `PinnedRequest` in ../index.ts. */
class PinnedRequestOptions : Record {
  @Field val method: String = "GET"
  @Field val url: String = ""
  @Field val headers: Map<String, String> = emptyMap()
  @Field val body: String? = null
  @Field val bodyFile: String? = null
  @Field val pin: String = ""
  @Field val timeoutMs: Double = 30000.0
  @Field val stream: Boolean = false
}

/** Thrown by the trust manager; found again in the cause chain to report ERR_PIN_MISMATCH. */
class PinMismatchException(val seen: String) : CertificateException("The desktop presented a different certificate ($seen)")

/**
 * Trusts exactly one certificate: the leaf whose DER bytes hash to [pin]. The
 * chain is not built or checked against any CA — there is none for a
 * self-signed LAN certificate, and the pin is a stronger statement than a CA
 * would be.
 */
class FingerprintTrustManager(private val pin: String) : X509TrustManager {
  override fun checkServerTrusted(chain: Array<X509Certificate>?, authType: String?) {
    val leaf = chain?.firstOrNull() ?: throw CertificateException("No server certificate")
    val seen = sha256Hex(leaf.encoded)
    if (!MessageDigest.isEqual(seen.toByteArray(), pin.toByteArray())) {
      throw PinMismatchException(seen)
    }
  }

  override fun checkClientTrusted(chain: Array<X509Certificate>?, authType: String?) {
    throw CertificateException("Client certificates are not used")
  }

  override fun getAcceptedIssuers(): Array<X509Certificate> = arrayOf()

  companion object {
    fun sha256Hex(bytes: ByteArray): String =
      MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
  }
}

class RorbuPinnedFetchModule : Module() {
  private val calls = ConcurrentHashMap<String, Call>()
  private val cancelled = ConcurrentHashMap.newKeySet<String>()

  // One client per pin and timeout profile. OkHttp pools connections by
  // address, and the address includes the socket factory, so building a new
  // client per request would open a new TLS connection every time.
  private val clients = ConcurrentHashMap<String, OkHttpClient>()
  private val base: OkHttpClient by lazy {
    OkHttpClient.Builder().retryOnConnectionFailure(false).followRedirects(false).build()
  }

  override fun definition() = ModuleDefinition {
    Name("RorbuPinnedFetch")

    Events("onChunk", "onEnd")

    AsyncFunction("request") { id: String, options: PinnedRequestOptions, promise: Promise ->
      start(id, options, promise)
    }

    Function("cancel") { id: String ->
      cancelled.add(id)
      calls.remove(id)?.cancel()
    }

    OnDestroy {
      calls.values.forEach { it.cancel() }
      calls.clear()
    }
  }

  private fun clientFor(pin: String, timeoutMs: Long, stream: Boolean): OkHttpClient =
    clients.getOrPut("$pin/$timeoutMs/$stream") {
      val trust = FingerprintTrustManager(pin)
      val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf<TrustManager>(trust), null) }
      base.newBuilder()
        .sslSocketFactory(tls.socketFactory, trust)
        // The desktop's address changes with the network; the pin already
        // names the one acceptable certificate, so the host name adds nothing.
        .hostnameVerifier { _, _ -> true }
        .connectTimeout(minOf(timeoutMs, 10_000L), TimeUnit.MILLISECONDS)
        // For a stream: the longest silence tolerated between two reads.
        .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
        .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS)
        .callTimeout(if (stream) 0L else timeoutMs, TimeUnit.MILLISECONDS)
        .build()
    }

  private fun start(id: String, options: PinnedRequestOptions, promise: Promise) {
    if (!options.url.startsWith("https://")) {
      promise.reject("ERR_BAD_REQUEST", "Only https URLs are allowed: ${options.url}", null)
      return
    }
    val pin = options.pin.lowercase()
    if (pin.length != 64 || !pin.all { it in '0'..'9' || it in 'a'..'f' }) {
      promise.reject("ERR_BAD_REQUEST", "The pin must be 64 hex characters", null)
      return
    }

    val request = try {
      val builder = Request.Builder().url(options.url)
      options.headers.forEach { (name, value) -> builder.header(name, value) }
      val contentType = options.headers.entries
        .firstOrNull { it.key.equals("content-type", ignoreCase = true) }
        ?.value?.toMediaTypeOrNull()
      val file = options.bodyFile
      val text = options.body
      val body: RequestBody? = when {
        file != null -> {
          val path = Uri.parse(file).path ?: throw IllegalArgumentException("bodyFile has no path")
          File(path).asRequestBody(contentType)
        }
        text != null -> text.toRequestBody(contentType)
        options.method in setOf("POST", "PUT", "PATCH") -> ByteArray(0).toRequestBody(null)
        else -> null
      }
      builder.method(options.method, body).build()
    } catch (e: IllegalArgumentException) {
      promise.reject("ERR_BAD_REQUEST", e.message, e)
      return
    }

    val call = clientFor(pin, options.timeoutMs.toLong(), options.stream).newCall(request)
    calls[id] = call
    call.enqueue(object : Callback {
      override fun onFailure(call: Call, e: IOException) {
        calls.remove(id)
        val (code, message) = describe(id, e)
        cancelled.remove(id)
        promise.reject(code, message, e)
      }

      override fun onResponse(call: Call, response: Response) {
        response.use { onResponse(id, options.stream, response, promise) }
      }
    })
  }

  private fun onResponse(id: String, stream: Boolean, response: Response, promise: Promise) {
    // OkHttp already lowercases header names here.
    val headers = response.headers.toMultimap().mapValues { it.value.joinToString(", ") }
    if (!stream) {
      try {
        val text = response.body?.string() ?: ""
        promise.resolve(mapOf("status" to response.code, "headers" to headers, "body" to text))
      } catch (e: IOException) {
        val (code, message) = describe(id, e)
        promise.reject(code, message, e)
      } finally {
        calls.remove(id)
        cancelled.remove(id)
      }
      return
    }

    promise.resolve(mapOf("status" to response.code, "headers" to headers, "body" to null))
    // This runs on OkHttp's dispatcher thread for as long as the stream is
    // open; the dispatcher allows several calls per host, so the event stream
    // does not block the ordinary requests next to it.
    try {
      val input = response.body?.byteStream()
      val buffer = ByteArray(8192)
      while (input != null) {
        val n = input.read(buffer)
        if (n < 0) break
        if (n == 0) continue
        sendEvent("onChunk", mapOf("id" to id, "data" to Base64.encodeToString(buffer, 0, n, Base64.NO_WRAP)))
      }
      sendEvent("onEnd", mapOf("id" to id, "error" to null, "code" to null))
    } catch (e: IOException) {
      val (code, message) = describe(id, e)
      sendEvent("onEnd", mapOf("id" to id, "error" to message, "code" to code))
    } finally {
      calls.remove(id)
      cancelled.remove(id)
    }
  }

  private fun describe(id: String, e: Throwable): Pair<String, String> {
    var cause: Throwable? = e
    while (cause != null) {
      if (cause is PinMismatchException) return "ERR_PIN_MISMATCH" to (cause.message ?: "Certificate mismatch")
      cause = cause.cause
    }
    if (cancelled.contains(id)) return "ERR_CANCELLED" to "Cancelled"
    if (e is InterruptedIOException) return "ERR_TIMEOUT" to (e.message ?: "Timed out")
    return "ERR_NETWORK" to (e.message ?: e.javaClass.simpleName)
  }
}
