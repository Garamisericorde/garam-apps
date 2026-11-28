package io.github.dovecoteescapee.byedpi.services

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.VpnService
import android.util.Log
import io.github.dovecoteescapee.byedpi.data.Mode
import io.github.dovecoteescapee.byedpi.utility.getPreferences

/** Starts the saved Discord-only profile after the user's first unlock following reboot. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        if (!context.getPreferences().getBoolean("gdpi_start_on_boot", true)) return
        // VPN permission must already exist. A boot receiver cannot display the VPN permission dialog.
        if (!context.getPreferences().contains("gdpi_profile")) return
        try {
            if (VpnService.prepare(context) != null) return
            context.packageManager.getApplicationInfo("com.discord", 0)
            ServiceManager.start(context, Mode.VPN)
        } catch (error: Exception) {
            Log.e("GDPI", "Automatic startup was not allowed or Discord is unavailable", error)
        }
    }
}
