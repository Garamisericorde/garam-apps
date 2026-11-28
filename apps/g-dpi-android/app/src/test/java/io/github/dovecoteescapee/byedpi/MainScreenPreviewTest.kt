package io.github.dovecoteescapee.byedpi

import app.cash.paparazzi.Paparazzi
import app.cash.paparazzi.DeviceConfig
import com.android.resources.NightMode
import io.github.dovecoteescapee.byedpi.activities.MainScreen
import io.github.dovecoteescapee.byedpi.databinding.ActivityMainBinding
import org.junit.Rule
import org.junit.Test
import org.junit.Assert.*

class MainScreenPreviewTest {
    @get:Rule val paparazzi = Paparazzi(
        deviceConfig = DeviceConfig.PIXEL_5.copy(nightMode = NightMode.NIGHT),
        theme = "Theme.ByeDPI"
    )

    @Test fun info() {
        val dialog = com.google.android.material.dialog.MaterialAlertDialogBuilder(paparazzi.context)
            .setTitle(R.string.g_info_title)
            .setMessage(R.string.g_info_content)
            .setPositiveButton(android.R.string.ok, null)
            .create()
        dialog.create()
        paparazzi.snapshot(dialog.window!!.decorView)
    }

    @Test fun inactive() {
        val view = paparazzi.inflate<android.view.View>(R.layout.activity_main)
        val binding = ActivityMainBinding.bind(view)
        MainScreen.configureProfiles(binding)
        MainScreen.configureStartup(binding, true) { }
        binding.notificationSettings.isChecked = true
        binding.profile.setSelection(2)
        MainScreen.render(binding, running = false)
        assertEquals("Inactive", binding.statusText.text.toString())
        assertTrue(binding.profile.isEnabled)
        paparazzi.snapshot(view)
    }

    @Test fun active() {
        val view = paparazzi.inflate<android.view.View>(R.layout.activity_main)
        val binding = ActivityMainBinding.bind(view)
        MainScreen.configureProfiles(binding)
        MainScreen.configureStartup(binding, true) { }
        binding.notificationSettings.isChecked = true
        binding.profile.setSelection(2)
        MainScreen.render(binding, running = true)
        assertEquals("Active", binding.statusText.text.toString())
        assertEquals("Stop G-DPI", binding.statusButton.text.toString())
        assertFalse(binding.profile.isEnabled)
        paparazzi.snapshot(view)
    }

    @Test fun startupCanBeDisabledWhileServiceRuns() {
        val view = paparazzi.inflate<android.view.View>(R.layout.activity_main)
        val binding = ActivityMainBinding.bind(view)
        var changed: Boolean? = null
        MainScreen.configureStartup(binding, true) { changed = it }
        assertNull(changed)
        MainScreen.render(binding, running = true)
        assertTrue(binding.startOnBoot.isEnabled)
        binding.startOnBoot.isChecked = false
        assertEquals(false, changed)
        MainScreen.render(binding, running = false)
        assertFalse(binding.startOnBoot.isChecked)
    }

}

