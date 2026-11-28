package io.github.dovecoteescapee.byedpi.management

import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Base64
import io.github.dovecoteescapee.byedpi.BuildConfig
import io.github.dovecoteescapee.byedpi.services.ByeDpiProxyService
import io.github.dovecoteescapee.byedpi.services.ByeDpiVpnService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.URL
import java.security.SecureRandom
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HttpsURLConnection

object Management {
    private const val JOB = 37194
    private val busy = AtomicBoolean()
    private val events = ConcurrentLinkedQueue<String>()
    internal fun preferences(context: Context) =
        context.getSharedPreferences("garam-management", Context.MODE_PRIVATE)

    fun isEnabled(context: Context): Boolean = preferences(context).getBoolean("enabled", true)
    fun event(name: String) {
        if (events.size < 24) events.add(name)
    }

    private fun origin(value: String): URL {
        val url = URL(value.trim())
        require(url.protocol == "https" && url.host.isNotEmpty() && url.userInfo == null &&
            url.query == null && url.ref == null && (url.path.isEmpty() || url.path == "/"))
        return url
    }

    fun enroll(context: Context, server: String, code: String, label: String) {
        val url = origin(server)
        require(code.matches(Regex("[A-Za-z0-9_-]{43}")))
        val prefs = preferences(context)
        val oldToken = if (prefs.getString("server", null) == url.toString() && prefs.getString("label", null) == label)
            prefs.getString("token", null) else null
        val token = oldToken ?: ByteArray(32).let {
            SecureRandom().nextBytes(it)
            Base64.encodeToString(it, Base64.NO_PADDING or Base64.URL_SAFE or Base64.NO_WRAP)
        }
        prefs.edit().putString("server", url.toString()).putString("label", label.take(120))
            .putString("token", token).putString("code", code).apply()
    }

    fun schedule(context: Context) {
        val scheduler = context.getSystemService(JobScheduler::class.java)
        if (scheduler.getPendingJob(JOB) != null) return
        scheduler.schedule(JobInfo.Builder(JOB, ComponentName(context, ManagementJob::class.java))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPeriodic(15 * 60_000L).setPersisted(true).build())
    }

    suspend fun poll(context: Context) {
        if (!busy.compareAndSet(false, true)) return
        try {
            withContext(Dispatchers.IO) {
                try { heartbeat(context) } catch (_: java.io.IOException) { /* Retry on the next contact. */ }
                catch (_: IllegalArgumentException) { /* The local enrollment can be corrected. */ }
                catch (_: org.json.JSONException) { /* Keep the last policy when a response is invalid. */ }
                AndroidUpdates.check(context)
            }
        } finally {
            busy.set(false)
        }
    }

    private fun heartbeat(context: Context) {
        val prefs = preferences(context)
        val server = prefs.getString("server", null) ?: return
        val token = prefs.getString("token", null) ?: return
        val code = prefs.getString("code", null)
        if (code != null) {
            val registration = JSONObject().put("app", "g-dpi-android").put("token", token)
                .put("label", prefs.getString("label", ""))
            if (!request(server, "/api/enroll", code, registration).getBoolean("enrolled")) return
            prefs.edit().remove("code").apply()
            event("started")
        }
        val pending = events.take(12)
        val inventory = JSONObject().put("device", "${Build.MANUFACTURER} ${Build.MODEL}")
            .put("os", "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
            .put("arch", Build.SUPPORTED_ABIS.firstOrNull() ?: "")
            .put("version", BuildConfig.VERSION_NAME).put("enabled", isEnabled(context))
            .put("events", JSONArray(pending))
        val enabled = request(server, "/api/heartbeat", token, inventory).getBoolean("enabled")
        repeat(pending.size) { events.poll() }
        if (enabled != isEnabled(context)) {
            prefs.edit().putBoolean("enabled", enabled).apply()
            event(if (enabled) "enabled" else "disabled")
            if (!enabled) {
                context.stopService(Intent(context, ByeDpiVpnService::class.java))
                context.stopService(Intent(context, ByeDpiProxyService::class.java))
            }
        }
    }

    private fun request(server: String, endpoint: String, token: String, input: JSONObject): JSONObject {
        val connection = URL(origin(server), endpoint).openConnection() as HttpsURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 8000
            connection.readTimeout = 8000
            connection.requestMethod = "POST"
            connection.setRequestProperty("Authorization", "Bearer $token")
            connection.setRequestProperty("Content-Type", "application/json")
            connection.doOutput = true
            connection.outputStream.use { it.write(input.toString().toByteArray(Charsets.UTF_8)) }
            return connection.inputStream.bufferedReader().use { reader ->
                val buffer = CharArray(4096)
                val result = StringBuilder()
                while (true) {
                    val count = reader.read(buffer)
                    if (count < 0) break
                    if (result.length + count > 8192) throw java.io.IOException("Panel response exceeds size limit")
                    result.append(buffer, 0, count)
                }
                JSONObject(result.toString())
            }
        } finally { connection.disconnect() }
    }
}
