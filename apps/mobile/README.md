# ShareEngine Mobile (`apps/mobile` + `crates/se-mobile-core`)

Native iOS & Android foundation reusing `crates/se-core`, `crates/se-proto`, `BLAKE3`, `mdns-sd`, and pinned **Multi-TCP+TLS (`tokio-rustls` + `ring`)** via **Tauri 2 Mobile** (see [docs/DECISIONS.md](../../docs/DECISIONS.md) ADR-0018).

---

## Architecture Layout

- `crates/se-mobile-core`: Shared Rust core library (`rlib` + `staticlib` + `cdylib`):
  - Multi-TCP+TLS (`tokio-rustls` + `8 MiB` tuned `socket2` buffers + 4 MiB BLAKE3 block verification)
  - Canonical 4-word Short Authentication String (SAS) + mutual P-256 fingerprint pinning
  - `mdns-sd` discovery (`_shareengine._tcp.local.`) + `MobileDiscoveryBroker`
  - `HotspotQrHandoff` (`WIFI:T:WPA;S:...;P:...;;` + `shareengine://direct?...`)
  - C-ABI FFI surface (`se_mobile_core_version`, `se_mobile_derive_sas_json`, `se_mobile_build_handoff_json`, `se_mobile_free_string`)
- `apps/mobile/android/`: `ShareEngineWifiDirectPlugin.kt` (`WifiP2pManager` peer scan + SoftAP group owner fallback) & `AndroidManifest.permissions.xml` (`NEARBY_WIFI_DEVICES`, Android <=12 `ACCESS_FINE_LOCATION`)
- `apps/mobile/ios/`: `ShareEngineNetworkPlugin.swift` (`NWBrowser` / `NWListener` with `includePeerToPeer = true`) & `Info.plist.fragment.xml` (`NSLocalNetworkUsageDescription`, `_shareengine._tcp`)
- `apps/mobile/src-tauri/` & `apps/mobile/ui/`: Tauri 2 Mobile shell implementing Obsidian Dark (`#111111`), Arctic White (`#F5F4EB`), and Signal Orange (`#F86939`) tokens

---

## Windows Build Host Capability Audit (Measured)

Checked on this development Windows host:
- `adb`: Installed (`C:\Program Files\platform-tools\adb.exe`)
- `javac`: Installed (`C:\Program Files\Java\jdk-24\bin\javac.exe`)
- Installed `rustup` targets: `x86_64-pc-windows-msvc`, `wasm32-unknown-unknown`
- **Not installed on this host:** `ANDROID_HOME` Android SDK (`sdkmanager`, Gradle, NDK), Android Rust targets (`aarch64-linux-android`, `armv7-linux-androideabi`), and macOS Xcode / iOS SDK (Xcode requires macOS).
- Therefore, `crates/se-mobile-core` is compiled and verified natively with `cargo fmt`, `cargo clippy`, and `cargo test -p se-mobile-core` on Windows/CI, while APK/AAB/IPA packaging requires the target mobile SDKs below.

---

## Building & Signing on Android (Android Studio / NDK)

1. Install **Android Studio** + **Android SDK Platform 34+** + **NDK (Side by side)** and set environment variables:
   ```powershell
   $env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
   $env:NDK_HOME = "$env:ANDROID_HOME\ndk\<version>"
   ```
2. Install Rust Android targets and Tauri CLI:
   ```bash
   rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
   cargo install tauri-cli --version "^2"
   ```
3. Initialize & merge Kotlin plugin / permissions into `apps/mobile/src-tauri`:
   ```bash
   cd apps/mobile
   cargo tauri android init
   # Copy android/ShareEngineWifiDirectPlugin.kt into the generated Kotlin package
   # and merge android/AndroidManifest.permissions.xml entries into AndroidManifest.xml
   ```
4. Debug install on connected USB device:
   ```bash
   cargo tauri android dev
   ```
5. Signed release APK/AAB:
   ```bash
   keytool -genkey -v -keystore shareengine-release.jks -alias shareengine -keyalg RSA -keysize 4096 -validity 10000
   cargo tauri android build --apk --aab
   ```

---

## Building & Signing on iOS (macOS + Xcode Required)

1. On macOS with **Xcode 16+** installed:
   ```bash
   rustup target add aarch64-apple-ios aarch64-apple-ios-sim
   cargo install tauri-cli --version "^2"
   cd apps/mobile
   cargo tauri ios init
   ```
2. Copy `ios/ShareEngineNetworkPlugin.swift` into the generated Xcode target and merge `ios/Info.plist.fragment.xml` (`NSLocalNetworkUsageDescription`, `NSBonjourServices`).
3. Configure your **Apple Developer Team ID** and Automatic/Manual Signing Certificate in Xcode (**Signing & Capabilities**), enable the **Local Network** entitlement, then run:
   ```bash
   cargo tauri ios dev          # USB-connected iPhone/iPad
   cargo tauri ios build        # Signed Archive / IPA
   ```

