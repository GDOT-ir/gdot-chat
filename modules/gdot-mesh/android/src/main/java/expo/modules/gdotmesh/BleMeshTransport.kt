package expo.modules.gdotmesh

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattServer
import android.bluetooth.BluetoothGattServerCallback
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.BluetoothLeAdvertiser
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.ParcelUuid
import androidx.core.content.ContextCompat
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android Bluetooth Low Energy (BLE) GATT mesh transport.
 *
 * - Silent background discovery & packet exchange with NO pairing required.
 * - Uses MeshFraming.fragmentBlePacket + BleFrameReassembler with CRC-32 so
 *   packets larger than the GATT MTU are cleanly fragmented and verified.
 */
class BleMeshTransport(
  private val context: Context,
  private val localPeerId: String,
  private val registry: MeshPeerRegistry,
  private val listener: MeshTransportListener,
) {
  companion object {
    const val TRANSPORT_KIND = "ble"
    val SERVICE_UUID: UUID = UUID.fromString("8d7b2a90-4c11-4f3b-9e6a-0c8e7f4a2102")
    val RX_CHAR_UUID: UUID = UUID.fromString("8d7b2a90-4c11-4f3b-9e6a-0c8e7f4a2103")
    val TX_CHAR_UUID: UUID = UUID.fromString("8d7b2a90-4c11-4f3b-9e6a-0c8e7f4a2104")
  }

  private val running = AtomicBoolean(false)
  private var btManager: BluetoothManager? = null
  private var adapter: BluetoothAdapter? = null
  private var advertiser: BluetoothLeAdvertiser? = null
  private var scanner: BluetoothLeScanner? = null
  private var gattServer: BluetoothGattServer? = null

  private val discoveredDevices = ConcurrentHashMap<String, BluetoothDevice>()
  private val reassemblers = ConcurrentHashMap<String, BleFrameReassembler>()
  private val negotiatedMtu = ConcurrentHashMap<String, Int>()

  private val advertiseCallback = object : AdvertiseCallback() {
    override fun onStartSuccess(settingsInEffect: AdvertiseSettings?) {}
    override fun onStartFailure(errorCode: Int) {}
  }

  private val scanCallback = object : ScanCallback() {
    @SuppressLint("MissingPermission")
    override fun onScanResult(callbackType: Int, result: ScanResult) {
      val device = result.device ?: return
      val addr = device.address ?: return
      val peerId = "bt-" + addr.replace(":", "").lowercase()
      discoveredDevices[peerId] = device
      val isBonded = try {
        device.bondState == BluetoothDevice.BOND_BONDED
      } catch (_: Throwable) {
        false
      }
      val rec = registry.upsert(peerId, TRANSPORT_KIND) { r ->
        r.classicBtAddress = addr
        r.rssi = result.rssi
        if (isBonded) {
          r.pairedClassicBt = true
        }
      }
      listener.onPeerUpserted(rec)
    }
  }

  fun isRunning(): Boolean = running.get()

  private fun hasBlePermissions(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_SCAN) ==
        PackageManager.PERMISSION_GRANTED &&
        ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_ADVERTISE) ==
        PackageManager.PERMISSION_GRANTED &&
        ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT) ==
        PackageManager.PERMISSION_GRANTED
    } else {
      ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
        PackageManager.PERMISSION_GRANTED
    }
  }

  @SuppressLint("MissingPermission")
  fun start(): Boolean {
    if (!hasBlePermissions()) return false
    val mgr = context.applicationContext.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
      ?: return false
    val btAdapter = mgr.adapter ?: return false
    if (!btAdapter.isEnabled) return false
    if (!running.compareAndSet(false, true)) return true

    btManager = mgr
    adapter = btAdapter

    try {
      startGattServer(mgr)
      startAdvertising(btAdapter)
      startScanning(btAdapter)
      return true
    } catch (_: Throwable) {
      stop()
      return false
    }
  }

  @SuppressLint("MissingPermission")
  fun stop() {
    if (!running.compareAndSet(true, false)) return
    try {
      scanner?.stopScan(scanCallback)
    } catch (_: Throwable) {}
    scanner = null
    try {
      advertiser?.stopAdvertising(advertiseCallback)
    } catch (_: Throwable) {}
    advertiser = null
    try {
      gattServer?.close()
    } catch (_: Throwable) {}
    gattServer = null
    discoveredDevices.clear()
    reassemblers.clear()
    negotiatedMtu.clear()
  }

  @SuppressLint("MissingPermission")
  fun sendPacket(peerId: String, payload: ByteArray): Boolean {
    if (!hasBlePermissions()) return false
    val device = discoveredDevices[peerId] ?: run {
      val addr = registry.get(peerId)?.classicBtAddress ?: return false
      adapter?.getRemoteDevice(addr) ?: return false
    }

    val doneLatch = CountDownLatch(1)
    val succeeded = AtomicBoolean(false)
    val mtu = negotiatedMtu[peerId] ?: MeshFraming.DEFAULT_BLE_MTU
    val frames = MeshFraming.fragmentBlePacket(payload, mtu)

    var gatt: BluetoothGatt? = null
    val callback = object : BluetoothGattCallback() {
      private var frameIndex = 0

      override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
        if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
          g.requestMtu(512)
        } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
          doneLatch.countDown()
        }
      }

      override fun onMtuChanged(g: BluetoothGatt, newMtu: Int, status: Int) {
        if (status == BluetoothGatt.GATT_SUCCESS && newMtu >= 23) {
          negotiatedMtu[peerId] = newMtu
        }
        g.discoverServices()
      }

      override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
        if (status != BluetoothGatt.GATT_SUCCESS) {
          g.disconnect()
          doneLatch.countDown()
          return
        }
        val service = g.getService(SERVICE_UUID)
        val rxChar = service?.getCharacteristic(RX_CHAR_UUID)
        if (rxChar == null) {
          g.disconnect()
          doneLatch.countDown()
          return
        }
        writeNextFrame(g, rxChar)
      }

      override fun onCharacteristicWrite(
        g: BluetoothGatt,
        characteristic: BluetoothGattCharacteristic,
        status: Int,
      ) {
        if (status != BluetoothGatt.GATT_SUCCESS) {
          g.disconnect()
          doneLatch.countDown()
          return
        }
        frameIndex += 1
        if (frameIndex >= frames.size) {
          succeeded.set(true)
          g.disconnect()
          doneLatch.countDown()
        } else {
          writeNextFrame(g, characteristic)
        }
      }

      private fun writeNextFrame(g: BluetoothGatt, ch: BluetoothGattCharacteristic) {
        val data = frames[frameIndex]
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          g.writeCharacteristic(ch, data, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT)
        } else {
          @Suppress("DEPRECATION")
          ch.value = data
          @Suppress("DEPRECATION")
          g.writeCharacteristic(ch)
        }
      }
    }

    try {
      gatt = device.connectGatt(context.applicationContext, false, callback, BluetoothDevice.TRANSPORT_LE)
      doneLatch.await(20, TimeUnit.SECONDS)
    } catch (_: Throwable) {
      return false
    } finally {
      try {
        gatt?.close()
      } catch (_: Throwable) {}
    }
    return succeeded.get()
  }

  @SuppressLint("MissingPermission")
  private fun startGattServer(mgr: BluetoothManager) {
    val serverCallback = object : BluetoothGattServerCallback() {
      override fun onMtuChanged(device: BluetoothDevice, mtu: Int) {
        val peerId = "bt-" + device.address.replace(":", "").lowercase()
        negotiatedMtu[peerId] = mtu
      }

      override fun onCharacteristicWriteRequest(
        device: BluetoothDevice,
        requestId: Int,
        characteristic: BluetoothGattCharacteristic,
        preparedWrite: Boolean,
        responseNeeded: Boolean,
        offset: Int,
        value: ByteArray?,
      ) {
        if (characteristic.uuid == RX_CHAR_UUID && value != null) {
          val peerId = "bt-" + device.address.replace(":", "").lowercase()
          val reassembler = reassemblers.getOrPut(peerId) { BleFrameReassembler() }
          try {
            val complete = reassembler.pushFrame(value)
            if (complete != null) {
              listener.onPacketReceived(peerId, TRANSPORT_KIND, complete)
            }
          } catch (_: Throwable) {
            // Corrupted CRC-32 or malformed frame is silently dropped.
          }
        }
        if (responseNeeded) {
          gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, null)
        }
      }
    }

    val server = mgr.openGattServer(context.applicationContext, serverCallback) ?: return
    val service = BluetoothGattService(SERVICE_UUID, BluetoothGattService.SERVICE_TYPE_PRIMARY)
    val rxChar = BluetoothGattCharacteristic(
      RX_CHAR_UUID,
      BluetoothGattCharacteristic.PROPERTY_WRITE or BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE,
      BluetoothGattCharacteristic.PERMISSION_WRITE,
    )
    val txChar = BluetoothGattCharacteristic(
      TX_CHAR_UUID,
      BluetoothGattCharacteristic.PROPERTY_NOTIFY or BluetoothGattCharacteristic.PROPERTY_READ,
      BluetoothGattCharacteristic.PERMISSION_READ,
    )
    service.addCharacteristic(rxChar)
    service.addCharacteristic(txChar)
    server.addService(service)
    gattServer = server
  }

  @SuppressLint("MissingPermission")
  private fun startAdvertising(btAdapter: BluetoothAdapter) {
    val adv = btAdapter.bluetoothLeAdvertiser ?: return
    advertiser = adv
    val settings = AdvertiseSettings.Builder()
      .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_POWER)
      .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_MEDIUM)
      .setConnectable(true)
      .build()
    val data = AdvertiseData.Builder()
      .setIncludeDeviceName(false) // Radio privacy: never advertise device name
      .addServiceUuid(ParcelUuid(SERVICE_UUID))
      .build()
    adv.startAdvertising(settings, data, advertiseCallback)
  }

  @SuppressLint("MissingPermission")
  private fun startScanning(btAdapter: BluetoothAdapter) {
    val sc = btAdapter.bluetoothLeScanner ?: return
    scanner = sc
    val filter = ScanFilter.Builder()
      .setServiceUuid(ParcelUuid(SERVICE_UUID))
      .build()
    val settings = ScanSettings.Builder()
      .setScanMode(ScanSettings.SCAN_MODE_LOW_POWER)
      .build()
    sc.startScan(listOf(filter), settings, scanCallback)
  }
}
