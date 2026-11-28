package io.github.dovecoteescapee.byedpi.management

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import android.util.Base64
import io.github.dovecoteescapee.byedpi.BuildConfig
import io.github.dovecoteescapee.byedpi.R
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.URL
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import javax.net.ssl.HttpsURLConnection

object AndroidUpdates {
    private const val RELEASE = "https://github.com/Garamisericorde/garam-apps/releases/download"
    private const val CHANNEL = "garam-updates"
    @Volatile private var confirmation: Intent? = null

    private fun version(value: String): List<Int> {
        require(value.matches(Regex("(0|[1-9][0-9]{0,7})\\.(0|[1-9][0-9]{0,7})\\.(0|[1-9][0-9]{0,7})")))
        return value.split('.').map { it.toInt() }
    }

    private fun newer(candidate: String): Boolean {
        val current = version(BuildConfig.VERSION_NAME)
        for ((a, b) in version(candidate).zip(current)) if (a != b) return a > b
        return false
    }

    private fun download(url: String, limit: Long, destination: OutputStream, digest: MessageDigest? = null): Long {
        val connection = URL(url).openConnection() as HttpsURLConnection
        try {
            connection.connectTimeout = 10000
            connection.readTimeout = 12000
            check(connection.responseCode == 200 && connection.url.protocol == "https")
            val deadline = android.os.SystemClock.elapsedRealtime() + 180_000
            var total = 0L
            connection.inputStream.use { input ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    total += count
                    check(total <= limit && android.os.SystemClock.elapsedRealtime() < deadline)
                    digest?.update(buffer, 0, count)
                    destination.write(buffer, 0, count)
                }
            }
            return total
        } finally { connection.disconnect() }
    }

    fun check(context: Context) {
        if (BuildConfig.DEBUG || BuildConfig.UPDATE_KEY.isEmpty()) return
        val prefs = Management.preferences(context)
        val now = System.currentTimeMillis()
        if (prefs.getLong("nextUpdate", 0) > now) return
        prefs.edit().putLong("nextUpdate", now + 15 * 60_000).apply()
        var session = -1
        val installer = context.packageManager.packageInstaller
        try {
            val envelope = ByteArrayOutputStream().use {
                download("$RELEASE/catalog/updates.json", 262144, it)
                JSONObject(it.toString("UTF-8"))
            }
            val bytes = Base64.decode(envelope.getString("payload"), Base64.DEFAULT)
            val publicKey = KeyFactory.getInstance("RSA").generatePublic(
                X509EncodedKeySpec(Base64.decode(BuildConfig.UPDATE_KEY, Base64.DEFAULT)))
            val signed = Signature.getInstance("SHA256withRSA").apply {
                initVerify(publicKey)
                update(bytes)
            }
            check(signed.verify(Base64.decode(envelope.getString("signature"), Base64.DEFAULT)))
            val catalog = JSONObject(String(bytes, Charsets.UTF_8))
            check(catalog.getInt("schemaVersion") == 1)
            val apps = catalog.getJSONArray("apps")
            val releases = (0 until apps.length()).map { apps.getJSONObject(it) }
                .filter { it.getString("id") == "g-dpi-android" }
            check(releases.size <= 1)
            val release = releases.firstOrNull() ?: return
            val target = release.getString("version")
            if (!newer(target)) {
                prefs.edit().remove("updatePermissionNeeded").apply()
                return
            }
            val fileName = "G-DPI-Android-$target.apk"
            val artifact = release.getJSONObject("installer")
            val url = "$RELEASE/g-dpi-android-v$target/$fileName"
            val digest = artifact.getString("sha256")
            val size = release.getLong("sizeBytes")
            check(url == artifact.getString("url") && fileName == artifact.getString("fileName") &&
                digest.matches(Regex("[0-9a-fA-F]{64}")) && size in 1..268435456)
            if (Build.VERSION.SDK_INT >= 26 && !context.packageManager.canRequestPackageInstalls()) {
                prefs.edit().putBoolean("updatePermissionNeeded", true).apply()
                Management.event("waiting-for-android")
                return
            }
            prefs.edit().remove("updatePermissionNeeded").apply()
            if (confirmation != null || installer.mySessions.any { it.isActive }) return
            for (old in installer.mySessions) {
                runCatching { installer.abandonSession(old.sessionId) }
            }
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                setAppPackageName(context.packageName)
                setSize(size)
                if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
            }
            session = installer.createSession(params)
            installer.openSession(session).use { pending ->
                pending.openWrite("base.apk", 0, size).use { output ->
                    val sha256 = MessageDigest.getInstance("SHA-256")
                    check(download(url, size, output, sha256) == size)
                    check(sha256.digest().joinToString("") { "%02x".format(it) }.equals(digest, ignoreCase = true))
                    pending.fsync(output)
                }
                val result = Intent(context, UpdateReceiver::class.java).setAction("com.garam.gdpi.INSTALL_RESULT")
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                val callback = PendingIntent.getBroadcast(context, session, result, flags)
                Management.event("update-installing")
                pending.commit(callback.intentSender)
            }
            session = -1
        } catch (_: Exception) {
            Management.event("update-failed")
            prefs.edit().putLong("nextUpdate", now + 5 * 60_000).apply()
        } finally {
            if (session >= 0) runCatching { installer.abandonSession(session) }
        }
    }

    fun takeConfirmation(): Intent? = confirmation.also { confirmation = null }

    internal fun onInstallStatus(context: Context, result: Intent) {
        val status = result.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            @Suppress("DEPRECATION")
            val intent = result.getParcelableExtra<Intent>(Intent.EXTRA_INTENT) ?: return
            confirmation = intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            Management.event("waiting-for-android")
            val manager = context.getSystemService(NotificationManager::class.java)
            val action = PendingIntent.getActivity(context, 981, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val notification = if (Build.VERSION.SDK_INT >= 26) {
                manager.createNotificationChannel(NotificationChannel(CHANNEL, "Application updates", NotificationManager.IMPORTANCE_DEFAULT))
                Notification.Builder(context, CHANNEL)
            } else {
                @Suppress("DEPRECATION")
                Notification.Builder(context)
            }
            manager.notify(981, notification.setSmallIcon(R.drawable.ic_notification)
                .setContentTitle("G-DPI update ready").setContentText("Tap to approve installation.")
                .setContentIntent(action).setAutoCancel(true).build())
        } else if (status != PackageInstaller.STATUS_SUCCESS) {
            confirmation = null
            Management.event("update-failed")
        }
    }
}

class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == "com.garam.gdpi.INSTALL_RESULT") AndroidUpdates.onInstallStatus(context, intent)
    }
}
