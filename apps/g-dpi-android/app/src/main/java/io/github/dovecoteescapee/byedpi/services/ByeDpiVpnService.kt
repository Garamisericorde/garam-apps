package io.github.dovecoteescapee.byedpi.services

import android.app.PendingIntent
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.ParcelFileDescriptor
import android.util.Log
import androidx.lifecycle.lifecycleScope
import io.github.dovecoteescapee.byedpi.R
import io.github.dovecoteescapee.byedpi.activities.MainActivity
import io.github.dovecoteescapee.byedpi.core.ByeDpiProxy
import io.github.dovecoteescapee.byedpi.core.ByeDpiProxyPreferences
import io.github.dovecoteescapee.byedpi.core.TProxyService
import io.github.dovecoteescapee.byedpi.data.*
import io.github.dovecoteescapee.byedpi.management.Management
import io.github.dovecoteescapee.byedpi.utility.*
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.File

class ByeDpiVpnService : LifecycleVpnService() {
    private val proxy = ByeDpiProxy()
    private var proxyJob: Job? = null
    private var tun: ParcelFileDescriptor? = null
    private var config: File? = null
    private var socketReady = false
    private var tunnelStarted = false
    private val mutex = Mutex()
    private var stopping = false

    override fun onCreate() {
        super.onCreate()
        registerNotificationChannel(this, "gdpi", R.string.vpn_channel_name)
        Management.schedule(this)
        lifecycleScope.launch {
            while (isActive) {
                Management.poll(applicationContext)
                delay(60_000)
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        // Promote immediately, before any native initialization or permission checks.
        val notification = createConnectionNotification(this, "gdpi", R.string.notification_title,
            R.string.vpn_notification_content, ByeDpiVpnService::class.java)
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(1, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else startForeground(1, notification)
        lifecycleScope.launch {
            mutex.withLock {
                if (intent?.action == STOP_ACTION || !Management.isEnabled(this@ByeDpiVpnService)) stop(false) else start()
            }
        }
        return if (intent?.action == STOP_ACTION || !Management.isEnabled(this)) START_NOT_STICKY else START_STICKY
    }

    private suspend fun start() {
        if (tun != null) return
        stopping = false
        try {
            // Never fall back to routing the whole device if Discord is missing.
            packageManager.getApplicationInfo("com.discord", 0)
            val preferences = getPreferences()
            preferences.edit().putString("byedpi_proxy_ip", "127.0.0.1")
                .putString("byedpi_proxy_port", "1080").apply()
            val socket = withContext(Dispatchers.IO) {
                proxy.prepareProxy(ByeDpiProxyPreferences.fromSharedPreferences(preferences))
            }
            check(socket >= 0) { "Local proxy could not start" }
            socketReady = true
            proxyJob = lifecycleScope.launch(Dispatchers.IO) {
                val code = proxy.runPreparedProxy(socket)
                // Separate cleanup from this job so cleanup can join it safely.
                lifecycleScope.launch {
                    mutex.withLock {
                        if (!stopping && tun != null) {
                            Log.e("GDPI", "Local proxy exited: $code")
                            stop(true)
                        }
                    }
                }
            }
            config = File.createTempFile("gdpi", ".yaml", cacheDir).apply {
                writeText("""
                    misc:
                      task-stack-size: 81920
                    socks5:
                      address: 127.0.0.1
                      port: 1080
                      udp: udp
                """.trimIndent())
            }
            val builder = Builder().setSession("G-DPI · Discord")
                .setMtu(1500)
                .setConfigureIntent(PendingIntent.getActivity(this, 0,
                    Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE))
                .addAddress("10.10.10.10", 32).addRoute("0.0.0.0", 0)
                .addAddress("fd00::1", 128).addRoute("::", 0)
                .addDnsServer(preferences.getStringNotNull("dns_ip", "1.1.1.1"))
                .addAllowedApplication("com.discord")
            tun = builder.establish() ?: error("Android VPN permission is missing")
            check(withContext(Dispatchers.IO) {
                TProxyService.TProxyStartService(config!!.absolutePath, tun!!.fd)
            }) { "Local tunnel could not start" }
            tunnelStarted = true
            publish(STARTED_BROADCAST, true)
        } catch (error: Exception) {
            Log.e("GDPI", "Connection failed", error)
            stop(true)
        }
    }

    private suspend fun releaseResources() {
        stopping = true
        withContext(Dispatchers.IO) {
            if (tunnelStarted) {
                TProxyService.TProxyStopService()
                tunnelStarted = false
            }
            tun?.close()
            tun = null
            if (socketReady && proxyJob?.isCompleted != true) {
                runCatching { proxy.stopProxy() }
            }
            socketReady = false
            proxyJob?.join()
            proxyJob = null
            config?.delete()
            config = null
        }
    }

    private suspend fun stop(failed: Boolean) {
        releaseResources()
        publish(if (failed) FAILED_BROADCAST else STOPPED_BROADCAST, false)
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE)
        else @Suppress("DEPRECATION") stopForeground(true)
        stopSelf()
    }

    private fun publish(action: String, running: Boolean) {
        Management.event(if (running) "service-running" else if (action == FAILED_BROADCAST) "service-error" else "service-stopped")
        setStatus(if (running) AppStatus.Running else AppStatus.Halted, Mode.VPN)
        sendBroadcast(Intent(action).setPackage(packageName).putExtra(SENDER, Sender.VPN.ordinal))
    }

    override fun onRevoke() {
        lifecycleScope.launch { mutex.withLock { stop(false) } }
    }

    override fun onDestroy() {
        // Native threads must release the TUN even when Android destroys the service.
        runBlocking { releaseResources() }
        setStatus(AppStatus.Halted, Mode.VPN)
        super.onDestroy()
    }
}
