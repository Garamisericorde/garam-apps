# G-DPI for Android

A local DPI bypass application restricted to the installed Discord app (`com.discord`). Root and remote VPN servers are not required. Android uses its VPN permission and status icon for the on-device TUN interface; another VPN cannot be active simultaneously.

## Install and use

Copy `release/G-DPI-Android-0.4.1.apk` to your phone and open it. Android 7.0 or later and Discord are required. Keep the same Android signing key and package identity to install over an existing version.

G-DPI checks for signed GitHub releases and uses Android Package Installer for updates. Android may request permission or confirmation. Use **Device management** in the information dialog to enroll with a panel.

Select a connection profile, tap **Start G-DPI**, and approve Android's VPN prompt. **Active** appears in green with a red **Stop G-DPI** button when the service is running. **Inactive** appears in gray with a green **Start G-DPI** button when stopped. Open Discord yourself to check the connection. There are no built-in connection tests or app-launch controls.

The information button explains scope, local VPN operation, performance, compatibility, background behavior, privacy, and licenses. Other apps are outside the local tunnel. Processing Discord traffic may add overhead and battery use; zero slowdown is not guaranteed.

The foreground service continues when the UI is closed. Stop it here or from its notification. When Launch at startup is enabled (default), after reboot and first unlock a boot receiver starts the saved profile when VPN permission is still granted and Discord is installed. The startup toggle does not change Android always-on VPN settings. Show service notification reflects system visibility and opens the application notification settings so users can hide the drawer notification while the service remains active. Android may retain its VPN icon and running-app indicator. System-initiated VPN starts are supported, including Android always-on VPN and service recreation. Some manufacturers require enabling auto-start in their system settings. Revoked VPN consent is never bypassed. If Discord is absent, startup fails rather than routing the whole device.

## Profiles

1. TLS split: split the initial TCP payload at byte 1.
2. Packet disorder: send the initial segments out of order.
3. TLS record split: TCP split plus TLS record split at byte 1.

Profile 3 is selected for fresh installations; existing selections are retained. Profile behavior is unchanged from 0.1.0. All profiles use Cloudflare DNS inside the Discord tunnel. IPv4 and IPv6 traffic are captured for Discord. UDP is forwarded without fake-packet desynchronization. Login, media, and voice behavior depend on the network.

## Build and preview

Use JDK 17, Android SDK platform/build-tools 34, NDK 26.1.10909125, and CMake 3.22.1. Set `JAVA_HOME` and `ANDROID_HOME`, then run from the repository root:

```powershell
./apps/g-dpi-android/scripts/build.ps1
./apps/g-dpi-android/scripts/package.ps1 -SkipBuild
```

The build script also discovers optional local tools under `tools/android`. It generates colors from shared theme tokens, regenerates the Garam icon, builds the APK, runs lint and native Android layout previews, and verifies the signature.

Paparazzi renders the actual Android layout without an emulator. The activity and previews use the same `MainScreen` state renderer. Preview snapshots cover active and inactive states, including profile locking and button labels. To refresh PNG previews:

```powershell
cd apps/g-dpi-android
./gradlew.bat recordPaparazziRelease
```

PNG files are generated in `app/src/test/snapshots/images/`. The previews show the layout and service states; they do not prove that network connectivity works on a particular phone.

The locally generated signing key and random password are kept under ignored `private/`. Back up that directory securely to retain update compatibility. Signing credentials are excluded from source archives.

## Source and license

Source dependencies are vendored at the revisions in `UPSTREAM.json`. Windows symlink header stubs were materialized. Native parameter cleanup occurs after the proxy loop exits, and tunnel initialization reports readiness before announcing a connection. The install identity is `com.garam.gdpi`; upstream JNI names are retained.

This Android application is distributed under GPL-3.0 independently of the desktop monorepo license. See `LICENSE` and `THIRD_PARTY_NOTICES.md`. Full license notices are embedded in the APK. Distribute the corresponding source ZIP with the APK.
