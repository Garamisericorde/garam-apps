package io.github.dovecoteescapee.byedpi.activities

import android.Manifest
import android.content.*
import android.content.pm.PackageManager
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.net.Uri
import android.view.View
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.github.dovecoteescapee.byedpi.R
import io.github.dovecoteescapee.byedpi.data.*
import io.github.dovecoteescapee.byedpi.databinding.ActivityMainBinding
import io.github.dovecoteescapee.byedpi.management.AndroidUpdates
import io.github.dovecoteescapee.byedpi.management.Management
import io.github.dovecoteescapee.byedpi.services.ServiceManager
import io.github.dovecoteescapee.byedpi.services.appStatus
import io.github.dovecoteescapee.byedpi.utility.*
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

class MainActivity : AppCompatActivity() {
    private lateinit var binding: ActivityMainBinding
    private var pending = false
    private val permission = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        if (it.resultCode == RESULT_OK) ServiceManager.start(this, Mode.VPN)
        else { pending = false; showMessage("Android VPN permission was not granted."); updateStatus() }
    }
    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            pending = false
            if (intent?.action == FAILED_BROADCAST) showMessage("Connection failed. Try another profile.")
            updateStatus()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        AppCompatDelegate.setDefaultNightMode(AppCompatDelegate.MODE_NIGHT_YES)
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)
        Management.schedule(this)
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.RESUMED) {
                while (true) {
                    refreshManagement()
                    delay(60_000)
                }
            }
        }
        val filter = IntentFilter().apply {
            addAction(STARTED_BROADCAST); addAction(STOPPED_BROADCAST); addAction(FAILED_BROADCAST)
        }
        ContextCompat.registerReceiver(this, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        MainScreen.configureProfiles(binding)
        MainScreen.configureStartup(binding, getPreferences().getBoolean("gdpi_start_on_boot", true)) { enabled ->
            getPreferences().edit().putBoolean("gdpi_start_on_boot", enabled).apply()
        }
        binding.notificationSettings.setOnClickListener {
            updateNotificationState()
            openNotificationSettings()
        }
        binding.profile.setSelection(getPreferences().getInt("gdpi_profile", 2).coerceIn(0, 2))
        binding.profile.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onNothingSelected(parent: AdapterView<*>?) = Unit
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                if (appStatus.first == AppStatus.Halted && !pending) applyProfile(position)
            }
        }
        binding.statusButton.setOnClickListener {
            if (appStatus.first == AppStatus.Running) {
                pending = true; updateStatus(); ServiceManager.stop(this)
            } else start()
        }
        binding.infoButton.setOnClickListener {
            val needsPermission = getSharedPreferences("garam-management", MODE_PRIVATE)
                .getBoolean("updatePermissionNeeded", false)
            MaterialAlertDialogBuilder(this)
                .setTitle(R.string.g_info_title)
                .setMessage(R.string.g_info_content)
                .setPositiveButton(android.R.string.ok, null)
                .setNeutralButton("Device management") { _, _ -> showEnrollment() }
                .apply {
                    if (needsPermission && Build.VERSION.SDK_INT >= 26) {
                        setNegativeButton("Allow updates") { _, _ ->
                            startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
                            getSharedPreferences("garam-management", MODE_PRIVATE).edit().remove("nextUpdate").apply()
                        }
                    }
                }
                .show()
        }
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(this,
                Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
                !getPreferences().getBoolean("gdpi_notification_prompted", false)) {
            getPreferences().edit().putBoolean("gdpi_notification_prompted", true).apply()
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        updateStatus()
    }

    private fun applyProfile(index: Int) {
        getPreferences().edit()
            .putBoolean("byedpi_enable_cmd_settings", false)
            .putInt("gdpi_profile", index)
            .putString("byedpi_mode", "vpn")
            .putString("dns_ip", "1.1.1.1")
            .putString("byedpi_proxy_ip", "127.0.0.1")
            .putString("byedpi_proxy_port", "1080")
            .putString("byedpi_desync_method", if (index == 1) "disorder" else "split")
            .putString("byedpi_split_position", "1")
            .putBoolean("byedpi_tlsrec_enabled", index == 2)
            .putString("byedpi_tlsrec_position", "1")
            .putBoolean("ipv6_enable", true).apply()
    }

    private fun start() {
        if (!Management.isEnabled(this)) return
        if (runCatching { packageManager.getApplicationInfo("com.discord", 0) }.isFailure) {
            showMessage("Install Discord first. Only Discord traffic is processed.")
            return
        }
        applyProfile(binding.profile.selectedItemPosition)
        pending = true
        updateStatus()
        val intent = VpnService.prepare(this)
        if (intent == null) ServiceManager.start(this, Mode.VPN) else permission.launch(intent)
    }

    private fun showMessage(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
    }

    private fun openNotificationSettings() {
        getPreferences().edit().putBoolean("gdpi_notification_prompted", true).apply()
        registerNotificationChannel(this, "gdpi", R.string.vpn_channel_name)
        val settings = if (Build.VERSION.SDK_INT >= 26) {
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
        } else Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
        try { startActivity(settings) }
        catch (_: android.content.ActivityNotFoundException) {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
        }
    }

    private fun updateStatus() {
        MainScreen.render(binding, appStatus.first == AppStatus.Running, pending)
        if (!Management.isEnabled(this)) {
            binding.statusButton.isEnabled = false
            binding.statusButton.text = "Disabled by administrator"
            binding.profile.isEnabled = false
        }
    }

    private suspend fun refreshManagement() {
        Management.poll(applicationContext)
        updateStatus()
        AndroidUpdates.takeConfirmation()?.let { runCatching { startActivity(it) } }
    }

    private fun showEnrollment() {
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 0, 48, 0)
        }
        fun field(hintText: String): EditText = EditText(this).apply {
            hint = hintText
            setSingleLine()
            layout.addView(this)
        }
        val server = field("HTTPS panel address")
        val code = field("Enrollment code")
        val label = field("Device label (optional)")
        MaterialAlertDialogBuilder(this)
            .setTitle("Device management")
            .setView(layout)
            .setMessage("Enrollment shares this device model, Android version, app status, and diagnostics.")
            .setPositiveButton("Enroll") { _, _ ->
                runCatching { Management.enroll(this, server.text.toString(), code.text.toString().trim(), label.text.toString().trim()) }
                    .onSuccess { lifecycleScope.launch { refreshManagement() } }
                    .onFailure { showMessage("Enter a valid HTTPS panel address and enrollment code.") }
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun updateNotificationState() {
        val allowed = androidx.core.app.NotificationManagerCompat.from(this).areNotificationsEnabled()
        val channelVisible = if (Build.VERSION.SDK_INT >= 26) {
            getSystemService(android.app.NotificationManager::class.java)
                ?.getNotificationChannel("gdpi")?.importance != android.app.NotificationManager.IMPORTANCE_NONE
        } else true
        binding.notificationSettings.isChecked = allowed && channelVisible
    }

    override fun onResume() {
        super.onResume()
        if (::binding.isInitialized) { updateStatus(); updateNotificationState() }
    }
    override fun onDestroy() { unregisterReceiver(receiver); super.onDestroy() }
}
