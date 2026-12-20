package dev.shareengine.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.wifi.p2p.WifiP2pConfig
import android.net.wifi.p2p.WifiP2pDevice
import android.net.wifi.p2p.WifiP2pInfo
import android.net.wifi.p2p.WifiP2pManager
import android.os.Build
import android.os.Looper
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class ConnectPeerArgs {
    var deviceAddress: String = ""
}

/**
 * Tauri 2 Android Plugin bridging `WifiP2pManager` (Wi-Fi Direct peers & SoftAP group owner)
 * directly to `crates/se-mobile-core::platform::PlatformDiscoveryEvent`.
 */
@TauriPlugin
class ShareEngineWifiDirectPlugin(private val activity: Activity) : Plugin(activity) {
    private val manager: WifiP2pManager? by lazy {
        activity.applicationContext.getSystemService(Context.WIFI_P2P_SERVICE) as? WifiP2pManager
    }
    private var channel: WifiP2pManager.Channel? = null
    private var receiver: BroadcastReceiver? = null

    override fun load(webView: android.webkit.WebView) {
        super.load(webView)
        channel = manager?.initialize(activity.applicationContext, Looper.getMainLooper(), null)
        registerWifiP2pReceiver()
    }

    private fun hasRequiredPermissions(): Boolean {
        val perm = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            Manifest.permission.NEARBY_WIFI_DEVICES
        } else {
            Manifest.permission.ACCESS_FINE_LOCATION
        }
        return ContextCompat.checkSelfPermission(activity, perm) == PackageManager.PERMISSION_GRANTED
    }

    private fun registerWifiP2pReceiver() {
        val filter = IntentFilter().apply {
            addAction(WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION)
            addAction(WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION)
            addAction(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION)
        }
        receiver = object : BroadcastReceiver() {
            @SuppressLint("MissingPermission")
            override fun onReceive(context: Context, intent: Intent) {
                val mgr = manager ?: return
                val ch = channel ?: return
                when (intent.action) {
                    WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION -> {
                        val state = intent.getIntExtra(
                            WifiP2pManager.EXTRA_WIFI_STATE,
                            WifiP2pManager.WIFI_P2P_STATE_DISABLED,
                        )
                        val enabled = state == WifiP2pManager.WIFI_P2P_STATE_ENABLED
                        trigger(
                            "radioStateChanged",
                            JSObject().apply {
                                put("t", "radioStateChanged")
                                put("platform", "androidWifiDirect")
                                put("state", if (enabled) "ready" else "radioDisabled")
                                put("detail", if (enabled) "Wi-Fi Direct ready" else "Enable Wi-Fi")
                            },
                        )
                    }
                    WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION -> {
                        if (!hasRequiredPermissions()) return
                        mgr.requestPeers(ch) { peerList ->
                            val list = JSArray()
                            for (dev: WifiP2pDevice in peerList.deviceList) {
                                list.put(
                                    JSObject().apply {
                                        put("deviceAddress", dev.deviceAddress)
                                        put("name", dev.deviceName ?: "Android Peer")
                                        put("isGroupOwner", dev.isGroupOwner)
                                    },
                                )
                            }
                            trigger("wifiDirectPeers", JSObject().apply { put("peers", list) })
                        }
                    }
                    WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION -> {
                        mgr.requestConnectionInfo(ch) { info: WifiP2pInfo? ->
                            val host = info?.groupOwnerAddress?.hostAddress ?: return@requestConnectionInfo
                            if (!info.groupFormed) return@requestConnectionInfo
                            if (info.isGroupOwner && hasRequiredPermissions()) {
                                mgr.requestGroupInfo(ch) { group ->
                                    trigger(
                                        "wifiDirectGroupReady",
                                        JSObject().apply {
                                            put("t", "wifiDirectGroupReady")
                                            put("isGroupOwner", true)
                                            put("groupOwnerIp", host)
                                            put("ssid", group?.networkName)
                                            put("passphrase", group?.passphrase)
                                        },
                                    )
                                }
                            } else {
                                trigger(
                                    "wifiDirectGroupReady",
                                    JSObject().apply {
                                        put("t", "wifiDirectGroupReady")
                                        put("isGroupOwner", false)
                                        put("groupOwnerIp", host)
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }
        ContextCompat.registerReceiver(
            activity.applicationContext,
            receiver,
            filter,
            ContextCompat.RECEIVER_NOT_EXPORTED,
        )
    }

    @SuppressLint("MissingPermission")
    @Command
    fun startDiscovery(invoke: Invoke) {
        val mgr = manager
        val ch = channel
        if (mgr == null || ch == null) {
            invoke.reject("Wi-Fi Direct unsupported on this device")
            return
        }
        if (!hasRequiredPermissions()) {
            invoke.reject("Grant NEARBY_WIFI_DEVICES permission first")
            return
        }
        mgr.discoverPeers(
            ch,
            object : WifiP2pManager.ActionListener {
                override fun onSuccess() = invoke.resolve()
                override fun onFailure(reason: Int) = invoke.reject("discoverPeers failed ($reason)")
            },
        )
    }

    @SuppressLint("MissingPermission")
    @Command
    fun createHotspotGroup(invoke: Invoke) {
        val mgr = manager
        val ch = channel
        if (mgr == null || ch == null || !hasRequiredPermissions()) {
            invoke.reject("Wi-Fi Direct Group Owner unavailable or missing permission")
            return
        }
        mgr.createGroup(
            ch,
            object : WifiP2pManager.ActionListener {
                override fun onSuccess() = invoke.resolve()
                override fun onFailure(reason: Int) = invoke.reject("createGroup failed ($reason)")
            },
        )
    }

    @SuppressLint("MissingPermission")
    @Command
    fun connectPeer(invoke: Invoke) {
        val args = invoke.parseArgs(ConnectPeerArgs::class.java)
        val mgr = manager
        val ch = channel
        if (mgr == null || ch == null || !hasRequiredPermissions() || args.deviceAddress.isBlank()) {
            invoke.reject("Invalid Wi-Fi Direct peer connect parameters")
            return
        }
        val config = WifiP2pConfig().apply {
            deviceAddress = args.deviceAddress
        }
        mgr.connect(
            ch,
            config,
            object : WifiP2pManager.ActionListener {
                override fun onSuccess() = invoke.resolve()
                override fun onFailure(reason: Int) = invoke.reject("connect failed ($reason)")
            },
        )
    }

    @Command
    fun stopDiscovery(invoke: Invoke) {
        val ch = channel
        if (ch != null) {
            manager?.stopPeerDiscovery(ch, null)
        }
        invoke.resolve()
    }
}

