Pod::Spec.new do |s|
  s.name           = 'GdotLibSignal'
  s.version        = '1.0.0'
  s.summary        = 'GDOT-chat native libsignal Expo module (iOS Swift binding)'
  s.description    = 'Exposes official LibSignalClient (PQXDH, Double Ratchet, Sender Keys, Sealed Sender) to GDOT-chat.'
  s.license        = 'AGPL-3.0-only'
  s.author         = 'GDOT-chat'
  s.homepage       = 'https://github.com/artart222/gdot-chat'
  s.platforms      = { :ios => '15.0' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.source_files   = '**/*.swift'
  s.dependency 'ExpoModulesCore'
  # LibSignalClient XCFramework (v0.109.3) is linked via Swift Package Manager / vendored XCFramework in iOS builds.
end
