# Garam Device Management

Run the panel with Node.js 22.13 or later. Use a random admin token and a
persistent data directory. When serving other computers, put an HTTPS reverse
proxy in front of the panel and keep the Node listener bound to loopback.

```powershell
$env:GARAM_ADMIN_TOKEN = '<random token at least 32 characters long>'
$env:GARAM_MANAGEMENT_DATA = 'C:\Garam\management'
npm run management
```

Open `http://127.0.0.1:8787` on the host and sign in with the admin token.
The panel uses SQLite for installation records and the latest 80 diagnostic
events per installation. Restrict access to that directory to the panel's service account.
Keep the update signing key on the release machine.

## Enroll installations

In the panel, choose **New enrollment code**. A code lasts 30 minutes and
can register multiple applications on your devices. Each app receives its
own credential. Enrollment is optional for automatic updates.

On Windows, run the following as the Windows user who uses the app. Run the
enrollment script with administrator privileges for G-Snap and G-DPI.

```powershell
pwsh -NoProfile -File tools/management/enroll.ps1 -AppId g-note -Server https://panel.example.com -Label 'Studio PC'
```

Use `g-snap`, `g-recorder`, `g-vector`, `g-dpi`, or `g-presets` for the
other Windows apps. Use the same label across apps on the same device.
On Android, open the information dialog, choose **Device management**, and
enter the panel address, enrollment code, and optional label.

## Device controls and diagnostics

**Disable** stops the selected application's functionality. Editors hide
their workspace and retain it until enabled. G-DPI stops its own service.
G-Presets disables its own features inside Discord. **Enable** makes the
installation available again. A pending change stays queued until the next
contact, and the last applied state is retained offline.

**Online** means the app or its scheduled Windows agent contacted the panel
in the past three minutes. It is an application heartbeat. A sleeping device,
a closed desktop app, or a device without connectivity can all appear offline.
Android makes frequent contacts while the app or VPN is active. Android
schedules additional background checks when the system permits them.

The panel shows the Windows machine name or the Android device model, OS,
architecture, current app version, and available Windows adapter MAC
addresses. Diagnostics include lifecycle events, service state, process
failures, and updater activity. Android limits access to hardware MAC addresses.
