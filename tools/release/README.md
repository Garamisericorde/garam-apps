# Release delivery

Create the update signing key once with `npm run update:keygen`. Back up
`tools/release/private/update-key.pem` securely. To supply the same key from a
secure build environment, set `GARAM_UPDATE_KEY` to the private key file path.
Builds embed the public key. Devices keep trusting that key after installation.

Increment the version of each changed application before packaging. For Android
also increment `versionCode` and use the existing Android app signing key.

```powershell
npm run package:all
npm run package:android
npm run catalog
gh auth login --web --scopes workflow
pwsh -NoProfile -File tools/release/publish.ps1 -Target <commit-sha>
```

For a single release, build that workspace and run `npm run catalog -- g-note`
with the relevant app ID. Catalog generation retains the other entries from the
checked-out catalog. Keep the catalog in source control with each release so
the next release can carry all existing entries forward. The Android entry
is only consumed by the Android updater.

The publisher verifies existing assets and uploads missing artifacts before
updating the catalog release. Assets are immutable per version. It publishes
`catalog.json` for Garam Setup and `updates.json` for the applications.
`updates.json` contains an RSA-SHA256 signature over the release list and the
SHA-256 digest of each package. The corresponding source ZIP is uploaded with
each Android APK. G-Presets personal backup archives stay local.

Clients check at startup and then roughly every 15 minutes. They verify the
embedded signing key's signature, pin the GitHub repository and artifact name,
and verify the download size and digest before installing. For desktop apps
the update uses the installed directory and the app restarts itself. G-Note
waits for unsaved work, G-Vector saves a local recovery checkpoint, and
G-Recorder waits for a replay save or manual recording to finish. G-DPI keeps
its connection profile. G-Presets waits for Discord to close. Android installs
through Package Installer and can ask the user for installation permission
or confirmation.

Install a managed build once on machines with an older build. After that,
applications install published releases without launching Garam Setup.
