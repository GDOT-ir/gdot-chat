Pod::Spec.new do |s|
  s.name           = 'GdotMesh'
  s.version        = '1.0.0'
  s.summary        = 'GDOT-chat offline mesh native module (iOS LAN/Bonjour, MultipeerConnectivity, CoreBluetooth BLE)'
  s.description    = 'Implements Local Wi-Fi / Hotspot LAN (Network.framework), Apple MultipeerConnectivity (P2P Wi-Fi/BLE), and CoreBluetooth BLE GATT (Android-interoperable) on iOS with unlimited streamed media support.'
  s.license        = 'MIT'
  s.author         = 'gdot'
  s.homepage       = 'https://example.org/gdot-mesh'
  s.platforms      = { :ios => '15.1' }
  s.source         = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks     = 'Network', 'CoreBluetooth', 'MultipeerConnectivity'
  s.source_files   = '**/*.{h,m,mm,swift}'
end
