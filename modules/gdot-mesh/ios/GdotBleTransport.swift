import CoreBluetooth
import Foundation

protocol GdotBleTransportDelegate: AnyObject {
  func bleDidDiscoverPeer(peerId: String, rssi: Int)
  func bleDidReceivePacket(peerId: String, data: Data)
  func bleDidChangeActiveState(active: Bool)
}

/**
 * iOS CoreBluetooth BLE GATT mesh transport.
 *
 * Interoperates directly with Android's BleMeshTransport.kt using the exact same:
 * - Service UUID: 8d7b2a90-4c11-4f3b-9e6a-0c8e7f4a2102
 * - RX Char UUID: 8d7b2a90-4c11-4f3b-9e6a-0c8e7f4a2103 (central writes frames here)
 * - TX Char UUID: 8d7b2a90-4c11-4f3b-9e6a-0c8e7f4a2104 (peripheral notifies frames here)
 * - MeshFraming.fragmentBlePacket + BleFrameReassembler with IEEE CRC-32.
 *
 * Supports unlimited disk-streamed media (64 KiB .genc chunks) via flow-controlled
 * sequential GATT writes (didWriteValueFor) and peripheral notification backpressure
 * queuing (peripheralManagerIsReady(toUpdateSubscribers:)).
 */
final class GdotBleTransport: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate, CBPeripheralManagerDelegate {
  static let transportKind = "ble"
  static let serviceUUID = CBUUID(string: "8d7b2a90-4c11-4f3b-9e6a-0c8e7f4a2102")
  static let rxCharUUID = CBUUID(string: "8d7b2a90-4c11-4f3b-9e6a-0c8e7f4a2103")
  static let txCharUUID = CBUUID(string: "8d7b2a90-4c11-4f3b-9e6a-0c8e7f4a2104")

  weak var delegate: GdotBleTransportDelegate?

  private let queue = DispatchQueue(label: "chat.gdot.mesh.ios.ble", qos: .utility)
  private var centralManager: CBCentralManager?
  private var peripheralManager: CBPeripheralManager?
  private var rxCharacteristic: CBMutableCharacteristic?
  private var txCharacteristic: CBMutableCharacteristic?
  private var serviceAdded = false
  private(set) var isRunning = false

  private var discoveredPeripherals: [String: CBPeripheral] = [:]
  private var peripheralToPeerId: [UUID: String] = [:]
  private var peerRxChars: [String: CBCharacteristic] = [:]
  private var reassemblers: [String: BleFrameReassembler] = [:]

  private final class PendingSend {
    let peerId: String
    let payload: Data
    let completion: (Bool) -> Void
    var frames: [Data] = []
    var frameIndex: Int = 0
    var inFlight: Bool = false

    init(peerId: String, payload: Data, completion: @escaping (Bool) -> Void) {
      self.peerId = peerId
      self.payload = payload
      self.completion = completion
    }
  }

  private var pendingSends: [String: [PendingSend]] = [:]
  private var subscribedCentrals: [CBCentral] = []
  private var pendingNotifications: [(Data, [CBCentral]?)] = []

  func start() {
    queue.async { [weak self] in
      guard let self = self else { return }
      if self.isRunning { return }
      self.isRunning = true
      self.centralManager = CBCentralManager(delegate: self, queue: self.queue)
      self.peripheralManager = CBPeripheralManager(delegate: self, queue: self.queue)
    }
  }

  func stop() {
    queue.async { [weak self] in
      guard let self = self else { return }
      let wasRunning = self.isRunning
      self.isRunning = false

      if let cm = self.centralManager {
        cm.stopScan()
        for p in self.discoveredPeripherals.values {
          cm.cancelPeripheralConnection(p)
        }
      }
      self.centralManager = nil

      if let pm = self.peripheralManager {
        pm.stopAdvertising()
        pm.removeAllServices()
      }
      self.peripheralManager = nil
      self.rxCharacteristic = nil
      self.txCharacteristic = nil
      self.serviceAdded = false

      for list in self.pendingSends.values {
        for s in list {
          s.completion(false)
        }
      }
      self.pendingSends.removeAll()
      self.discoveredPeripherals.removeAll()
      self.peripheralToPeerId.removeAll()
      self.peerRxChars.removeAll()
      self.reassemblers.removeAll()
      self.subscribedCentrals.removeAll()
      self.pendingNotifications.removeAll()

      if wasRunning {
        self.delegate?.bleDidChangeActiveState(active: false)
      }
    }
  }

  func isActive() -> Bool {
    return queue.sync {
      isRunning && (centralManager?.state == .poweredOn || peripheralManager?.state == .poweredOn)
    }
  }

  func sendPacket(peerId: String, payload: Data, completion: @escaping (Bool) -> Void) {
    queue.async { [weak self] in
      guard let self = self, self.isRunning else {
        completion(false)
        return
      }
      guard let peripheral = self.discoveredPeripherals[peerId], let cm = self.centralManager else {
        // Fallback: if a subscribed central matches peerId, send via TX notifications
        if let central = self.subscribedCentrals.first(where: { self.centralPeerId($0) == peerId }),
           self.txCharacteristic != nil {
          let mtu = max(23, min(512, central.maximumUpdateValueLength + 3))
          let frames = MeshFraming.fragmentBlePacket(payload, mtu: mtu)
          guard !frames.isEmpty else {
            completion(false)
            return
          }
          for f in frames {
            self.pendingNotifications.append((f, [central]))
          }
          self.drainPendingNotifications()
          completion(true)
          return
        }
        completion(false)
        return
      }

      let job = PendingSend(peerId: peerId, payload: payload, completion: completion)
      var list = self.pendingSends[peerId] ?? []
      list.append(job)
      self.pendingSends[peerId] = list

      if list.count == 1 {
        self.driveNextSend(for: peerId, peripheral: peripheral, central: cm)
      }
    }
  }

  // MARK: - Central Role

  func centralManagerDidUpdateState(_ central: CBCentralManager) {
    guard isRunning else { return }
    if central.state == .poweredOn {
      central.scanForPeripherals(
        withServices: [Self.serviceUUID],
        options: [CBCentralManagerScanOptionAllowDuplicatesKey: false]
      )
      delegate?.bleDidChangeActiveState(active: true)
    } else {
      delegate?.bleDidChangeActiveState(active: false)
    }
  }

  func centralManager(
    _ central: CBCentralManager,
    didDiscover peripheral: CBPeripheral,
    advertisementData: [String: Any],
    rssi RSSI: NSNumber
  ) {
    guard isRunning else { return }
    let peerId = peripheralPeerId(peripheral)
    discoveredPeripherals[peerId] = peripheral
    peripheralToPeerId[peripheral.identifier] = peerId
    delegate?.bleDidDiscoverPeer(peerId: peerId, rssi: RSSI.intValue)
  }

  func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
    guard isRunning else { return }
    peripheral.delegate = self
    peripheral.discoverServices([Self.serviceUUID])
  }

  func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
    if let peerId = peripheralToPeerId[peripheral.identifier] {
      failCurrentSend(for: peerId)
    }
  }

  func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
    if let peerId = peripheralToPeerId[peripheral.identifier] {
      peerRxChars.removeValue(forKey: peerId)
      failCurrentSend(for: peerId)
    }
  }

  func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
    guard let peerId = peripheralToPeerId[peripheral.identifier] else { return }
    guard error == nil, let service = peripheral.services?.first(where: { $0.uuid == Self.serviceUUID }) else {
      failCurrentSend(for: peerId)
      return
    }
    peripheral.discoverCharacteristics([Self.rxCharUUID, Self.txCharUUID], for: service)
  }

  func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
    guard let peerId = peripheralToPeerId[peripheral.identifier] else { return }
    guard error == nil, let chars = service.characteristics else {
      failCurrentSend(for: peerId)
      return
    }
    if let tx = chars.first(where: { $0.uuid == Self.txCharUUID }), tx.properties.contains(.notify) {
      peripheral.setNotifyValue(true, for: tx)
    }
    guard let rx = chars.first(where: { $0.uuid == Self.rxCharUUID }) else {
      failCurrentSend(for: peerId)
      return
    }
    peerRxChars[peerId] = rx
    if let cm = centralManager {
      driveNextSend(for: peerId, peripheral: peripheral, central: cm)
    }
  }

  func peripheral(_ peripheral: CBPeripheral, didWriteValueFor characteristic: CBCharacteristic, error: Error?) {
    guard let peerId = peripheralToPeerId[peripheral.identifier] else { return }
    guard var list = pendingSends[peerId], let current = list.first else { return }

    if error != nil {
      failCurrentSend(for: peerId)
      return
    }

    current.frameIndex += 1
    if current.frameIndex >= current.frames.count {
      list.removeFirst()
      pendingSends[peerId] = list
      current.completion(true)
      if !list.isEmpty, let cm = centralManager {
        driveNextSend(for: peerId, peripheral: peripheral, central: cm)
      }
    } else if let rx = peerRxChars[peerId] {
      peripheral.writeValue(current.frames[current.frameIndex], for: rx, type: .withResponse)
    } else {
      failCurrentSend(for: peerId)
    }
  }

  func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
    guard error == nil, characteristic.uuid == Self.txCharUUID, let value = characteristic.value else { return }
    let peerId = peripheralToPeerId[peripheral.identifier] ?? peripheralPeerId(peripheral)
    handleIncomingBleFrame(peerId: peerId, frame: value)
  }

  private func driveNextSend(for peerId: String, peripheral: CBPeripheral, central: CBCentralManager) {
    guard let current = pendingSends[peerId]?.first, !current.inFlight else { return }
    if peripheral.state != .connected {
      peripheral.delegate = self
      central.connect(peripheral, options: nil)
      return
    }
    guard let rx = peerRxChars[peerId] else {
      peripheral.delegate = self
      peripheral.discoverServices([Self.serviceUUID])
      return
    }

    let maxWrite = peripheral.maximumWriteValueLength(for: .withResponse)
    let effectiveMtu = max(23, min(512, maxWrite + 3))
    let frames = MeshFraming.fragmentBlePacket(current.payload, mtu: effectiveMtu)
    guard !frames.isEmpty else {
      failCurrentSend(for: peerId)
      return
    }
    current.frames = frames
    current.frameIndex = 0
    current.inFlight = true
    peripheral.writeValue(frames[0], for: rx, type: .withResponse)
  }

  private func failCurrentSend(for peerId: String) {
    guard var list = pendingSends[peerId], !list.isEmpty else { return }
    let current = list.removeFirst()
    pendingSends[peerId] = list
    current.completion(false)
    if let peripheral = discoveredPeripherals[peerId], let cm = centralManager, !list.isEmpty {
      driveNextSend(for: peerId, peripheral: peripheral, central: cm)
    }
  }

  // MARK: - Peripheral Role

  func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
    guard isRunning else { return }
    if peripheral.state == .poweredOn {
      setupGattServiceAndAdvertise(peripheral)
      delegate?.bleDidChangeActiveState(active: true)
    } else {
      delegate?.bleDidChangeActiveState(active: false)
    }
  }

  private func setupGattServiceAndAdvertise(_ pm: CBPeripheralManager) {
    if !serviceAdded {
      let rx = CBMutableCharacteristic(
        type: Self.rxCharUUID,
        properties: [.write, .writeWithoutResponse],
        value: nil,
        permissions: [.writeable]
      )
      let tx = CBMutableCharacteristic(
        type: Self.txCharUUID,
        properties: [.notify, .read],
        value: nil,
        permissions: [.readable]
      )
      let service = CBMutableService(type: Self.serviceUUID, primary: true)
      service.characteristics = [rx, tx]
      self.rxCharacteristic = rx
      self.txCharacteristic = tx
      pm.add(service)
      serviceAdded = true
    }
    // Radio privacy: never advertise device name, only the opaque mesh service UUID.
    pm.startAdvertising([
      CBAdvertisementDataServiceUUIDsKey: [Self.serviceUUID]
    ])
  }

  func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveWrite requests: [CBATTRequest]) {
    for req in requests {
      if req.characteristic.uuid == Self.rxCharUUID, let value = req.value {
        let peerId = centralPeerId(req.central)
        handleIncomingBleFrame(peerId: peerId, frame: value)
      }
      peripheral.respond(to: req, withResult: .success)
    }
  }

  func peripheralManager(
    _ peripheral: CBPeripheralManager,
    central: CBCentral,
    didSubscribeTo characteristic: CBCharacteristic
  ) {
    if !subscribedCentrals.contains(where: { $0.identifier == central.identifier }) {
      subscribedCentrals.append(central)
    }
    delegate?.bleDidDiscoverPeer(peerId: centralPeerId(central), rssi: -60)
  }

  func peripheralManager(
    _ peripheral: CBPeripheralManager,
    central: CBCentral,
    didUnsubscribeFrom characteristic: CBCharacteristic
  ) {
    subscribedCentrals.removeAll { $0.identifier == central.identifier }
  }

  func peripheralManagerIsReady(toUpdateSubscribers peripheral: CBPeripheralManager) {
    drainPendingNotifications()
  }

  private func drainPendingNotifications() {
    guard let pm = peripheralManager, let tx = txCharacteristic else { return }
    while !pendingNotifications.isEmpty {
      let (chunk, centrals) = pendingNotifications[0]
      let ok = pm.updateValue(chunk, for: tx, onSubscribedCentrals: centrals)
      if !ok {
        // CoreBluetooth transmit queue full; will resume in peripheralManagerIsReady(toUpdateSubscribers:).
        return
      }
      pendingNotifications.removeFirst()
    }
  }

  // MARK: - Helpers

  private func handleIncomingBleFrame(peerId: String, frame: Data) {
    let reassembler: BleFrameReassembler
    if let existing = reassemblers[peerId] {
      reassembler = existing
    } else {
      reassembler = BleFrameReassembler()
      reassemblers[peerId] = reassembler
    }
    if let complete = reassembler.pushFrame(frame) {
      delegate?.bleDidReceivePacket(peerId: peerId, data: complete)
    }
  }

  private func peripheralPeerId(_ peripheral: CBPeripheral) -> String {
    return "ble-" + peripheral.identifier.uuidString.lowercased().replacingOccurrences(of: "-", with: "")
  }

  private func centralPeerId(_ central: CBCentral) -> String {
    return "ble-" + central.identifier.uuidString.lowercased().replacingOccurrences(of: "-", with: "")
  }
}
