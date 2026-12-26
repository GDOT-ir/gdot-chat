package expo.modules.gdotmesh

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothServerSocket
import android.bluetooth.BluetoothSocket
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Classic Bluetooth RFCOMM transport (~150-250 KB/s) using Android's
 * InsecureRfcommSocket (all payloads are already E2E encrypted by libsignal +
 * outer AES-256-GCM).
 *
 * - Automatically connects to already-paired (bonded) devices with zero OS popups.
 * - Exposes requestClassicPair(peerId) -> BluetoothDevice.createBond() so the UI
 *   can offer a 1-tap BLE -> Classic Bluetooth speed-up popup for media transfers.
 * - Uses bounded listener/IO executors (SEC-63).
 */
class ClassicBtTransport(
  private val context: Context,
  private val localPeerId: String,
  private val registry: MeshPeerRegistry,
  private val listener: MeshTransportListener,
) {
  companion object {
    const val TRANSPORT_KIND = "classic_bt"
    const val SERVICE_NAME = "GDOTMeshRFCOMM"
    val SERVICE_UUID: UUID = UUID.fromString("8d7b2a90-4c11-4f3b-9e6a-0c8e7f4a2101")
  }

  private val running = AtomicBoolean(false)
  private var adapter: BluetoothAdapter? = null
  private var serverSocket: BluetoothServerSocket? = null
  private var bondReceiver: BroadcastReceiver? = null
  private var listenerExecutor = MeshExecutors.newBoundedExecutor("gdot-bt-listen", coreThreads = 1, maxThreads = 1, queueCapacity = 2)
  private var ioExecutor = MeshExecutors.newBoundedExecutor("gdot-bt-io", coreThreads = 2, maxThreads = 8, queueCapacity = 32)

  fun isRunning(): Boolean = running.get()

  private fun hasConnectPermission(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.BLUETOOTH_CONNECT,
      ) == PackageManager.PERMISSION_GRANTED
    } else {
      true
    }
  }

  @SuppressLint("MissingPermission")
  fun start(): Boolean {
    if (!hasConnectPermission()) return false
    val btManager = context.applicationContext.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
    val btAdapter = btManager?.adapter ?: return false
    if (!btAdapter.isEnabled) return false
    if (!running.compareAndSet(false, true)) return true

    adapter = btAdapter
    if (listenerExecutor.isShutdown) {
      listenerExecutor = MeshExecutors.newBoundedExecutor("gdot-bt-listen", coreThreads = 1, maxThreads = 1, queueCapacity = 2)
    }
    if (ioExecutor.isShutdown) {
      ioExecutor = MeshExecutors.newBoundedExecutor("gdot-bt-io", coreThreads = 2, maxThreads = 8, queueCapacity = 32)
    }

    registerBondReceiver()
    indexBondedDevices(btAdapter)

    try {
      val srv = btAdapter.listenUsingInsecureRfcommWithServiceRecord(SERVICE_NAME, SERVICE_UUID)
      serverSocket = srv
      listenerExecutor.execute { acceptLoop(srv) }
      return true
    } catch (_: Throwable) {
      stop()
      return false
    }
  }

  fun stop() {
    if (!running.compareAndSet(true, false)) return
    try {
      bondReceiver?.let { context.applicationContext.unregisterReceiver(it) }
    } catch (_: Throwable) {}
    bondReceiver = null
    try {
      serverSocket?.close()
    } catch (_: Throwable) {}
    serverSocket = null
    try {
      ioExecutor.shutdownNow()
    } catch (_: Throwable) {}
    try {
      listenerExecutor.shutdownNow()
    } catch (_: Throwable) {}
  }

  @SuppressLint("MissingPermission")
  fun sendPacket(peerId: String, payload: ByteArray): Boolean {
    if (!hasConnectPermission()) return false
    val btAdapter = adapter ?: return false
    val peer = registry.get(peerId) ?: return false
    val address = peer.classicBtAddress ?: return false
    return try {
      val device = btAdapter.getRemoteDevice(address)
      val socket = device.createInsecureRfcommSocketToServiceRecord(SERVICE_UUID)
      socket.use { s ->
        s.connect()
        val out = BufferedOutputStream(s.outputStream)
        MeshFraming.writeLengthPrefixed(out, localPeerId.toByteArray(StandardCharsets.UTF_8))
        MeshFraming.writeLengthPrefixed(out, payload)
        true
      }
    } catch (_: Throwable) {
      false
    }
  }

  /**
   * Triggers Android system Bluetooth bonding (pairing) for a peer discovered
   * over BLE so future transfers can upgrade to Classic Bluetooth RFCOMM.
   */
  @SuppressLint("MissingPermission")
  fun requestClassicPair(peerId: String): Boolean {
    if (!hasConnectPermission()) return false
    val btAdapter = adapter ?: run {
      val mgr = context.applicationContext.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
      mgr?.adapter
    } ?: return false
    val peer = registry.get(peerId)
    val address = peer?.classicBtAddress ?: peerId
    return try {
      val device = btAdapter.getRemoteDevice(address)
      if (device.bondState == BluetoothDevice.BOND_BONDED) {
        val rec = registry.upsert(peerId, TRANSPORT_KIND) { r ->
          r.pairedClassicBt = true
          r.classicBtAddress = device.address
        }
        listener.onPeerUpserted(rec)
        listener.onPairStateChanged(peerId, "bonded", null)
        return true
      }
      listener.onPairStateChanged(peerId, "bonding", null)
      device.createBond()
    } catch (_: Throwable) {
      listener.onPairStateChanged(peerId, "failed", "Unable to start Bluetooth pairing")
      false
    }
  }

  @SuppressLint("MissingPermission")
  fun makeDiscoverable(activity: Activity?, seconds: Int): Boolean {
    if (activity == null) return false
    return try {
      val clamped = seconds.coerceIn(30, 300)
      val intent = Intent(BluetoothAdapter.ACTION_REQUEST_DISCOVERABLE).apply {
        putExtra(BluetoothAdapter.EXTRA_DISCOVERABLE_DURATION, clamped)
      }
      activity.startActivity(intent)
      true
    } catch (_: Throwable) {
      false
    }
  }

  @SuppressLint("MissingPermission")
  private fun indexBondedDevices(btAdapter: BluetoothAdapter) {
    try {
      for (device in btAdapter.bondedDevices.orEmpty()) {
        val pid = "bt-" + device.address.replace(":", "").lowercase()
        val rec = registry.upsert(pid, TRANSPORT_KIND) { r ->
          r.pairedClassicBt = true
          r.classicBtAddress = device.address
          r.displayHint = device.name?.take(16)
        }
        listener.onPeerUpserted(rec)
      }
    } catch (_: Throwable) {}
  }

  private fun registerBondReceiver() {
    val filter = IntentFilter(BluetoothDevice.ACTION_BOND_STATE_CHANGED)
    val rx = object : BroadcastReceiver() {
      @SuppressLint("MissingPermission")
      override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action != BluetoothDevice.ACTION_BOND_STATE_CHANGED) return
        @Suppress("DEPRECATION")
        val device = intent.getParcelableExtra<BluetoothDevice>(BluetoothDevice.EXTRA_DEVICE) ?: return
        val bondState = intent.getIntExtra(BluetoothDevice.EXTRA_BOND_STATE, BluetoothDevice.BOND_NONE)
        val prevState = intent.getIntExtra(BluetoothDevice.EXTRA_PREVIOUS_BOND_STATE, BluetoothDevice.BOND_NONE)
        val existing = registry.findByClassicBtAddress(device.address)
        val peerId = existing?.peerId ?: ("bt-" + device.address.replace(":", "").lowercase())

        when (bondState) {
          BluetoothDevice.BOND_BONDING -> listener.onPairStateChanged(peerId, "bonding", null)
          BluetoothDevice.BOND_BONDED -> {
            val rec = registry.upsert(peerId, TRANSPORT_KIND) { r ->
              r.pairedClassicBt = true
              r.classicBtAddress = device.address
            }
            listener.onPeerUpserted(rec)
            listener.onPairStateChanged(peerId, "bonded", null)
          }
          BluetoothDevice.BOND_NONE -> {
            if (prevState == BluetoothDevice.BOND_BONDING) {
              listener.onPairStateChanged(peerId, "failed", "Pairing declined or timed out")
            } else {
              listener.onPairStateChanged(peerId, "none", null)
            }
          }
        }
      }
    }
    bondReceiver = rx
    ContextCompat.registerReceiver(context.applicationContext, rx, filter, ContextCompat.RECEIVER_EXPORTED)
  }

  private fun acceptLoop(srv: BluetoothServerSocket) {
    while (running.get()) {
      try {
        val socket = srv.accept()
        MeshExecutors.executeOrClose(ioExecutor, socket) { handleRfcommSocket(socket) }
      } catch (_: Throwable) {
        if (!running.get()) break
      }
    }
  }

  private fun handleRfcommSocket(socket: BluetoothSocket) {
    try {
      socket.use { s ->
        val input = BufferedInputStream(s.inputStream)
        val peerIdBytes = MeshFraming.readLengthPrefixed(input) ?: return
        if (peerIdBytes.size > MeshBeaconAuth.MAX_PEER_ID_BYTES) return
        val remotePeerId = String(peerIdBytes, StandardCharsets.UTF_8)
        if (!MeshBeaconAuth.isValidTransportPeerId(remotePeerId) || remotePeerId == localPeerId) return
        val addr = s.remoteDevice?.address
        val rec = registry.upsert(remotePeerId, TRANSPORT_KIND) { r ->
          r.pairedClassicBt = true
          if (addr != null) r.classicBtAddress = addr
        }
        listener.onPeerUpserted(rec)
        while (running.get()) {
          val packet = MeshFraming.readLengthPrefixed(input) ?: break
          listener.onPacketReceived(remotePeerId, TRANSPORT_KIND, packet)
        }
      }
    } catch (_: Throwable) {}
  }
}
