package io.github.dovecoteescapee.byedpi.activities

import android.content.res.ColorStateList
import android.widget.ArrayAdapter
import androidx.core.content.ContextCompat
import io.github.dovecoteescapee.byedpi.R
import io.github.dovecoteescapee.byedpi.databinding.ActivityMainBinding

/** Shared by the activity and native Android layout previews. */
object MainScreen {
    fun configureStartup(binding: ActivityMainBinding, enabled: Boolean, onChange: (Boolean) -> Unit) {
        binding.startOnBoot.isChecked = enabled
        binding.startOnBoot.setOnCheckedChangeListener { _, checked -> onChange(checked) }
    }
    fun configureProfiles(binding: ActivityMainBinding) {
        binding.profile.adapter = ArrayAdapter.createFromResource(binding.root.context,
            R.array.g_profiles, R.layout.g_profile_item).apply {
            setDropDownViewResource(R.layout.g_profile_dropdown)
        }
    }

    fun render(binding: ActivityMainBinding, running: Boolean, pending: Boolean = false) {
        val context = binding.root.context
        val statusColor = ContextCompat.getColor(context,
            if (pending) R.color.g_warning else if (running) R.color.g_success else R.color.g_muted)
        binding.statusText.setText(if (pending) {
            if (running) R.string.g_stopping else R.string.g_starting
        } else if (running) R.string.g_active else R.string.g_inactive)
        binding.statusText.setTextColor(statusColor)
        binding.statusDot.backgroundTintList = ColorStateList.valueOf(statusColor)
        binding.statusDetail.setText(if (pending) R.string.g_pending_detail
            else if (running) R.string.g_active_detail else R.string.g_inactive_detail)
        binding.statusButton.setText(if (running) R.string.g_stop else R.string.g_start)
        binding.statusButton.setBackgroundResource(if (running) R.drawable.g_button_stop else R.drawable.g_button_start)
        binding.statusButton.isEnabled = !pending
        binding.statusButton.alpha = if (pending) 0.65f else 1f
        binding.profile.isEnabled = !running && !pending
        binding.profile.alpha = if (running || pending) 0.7f else 1f
    }
}
