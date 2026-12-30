Pod::Spec.new do |s|
  s.name           = 'GdotPir'
  s.version        = '0.1.0'
  s.summary        = 'InsPIRe single-server PIR native client for GDOT-chat'
  s.license        = 'Apache-2.0'
  s.author         = 'GDOT-chat'
  s.homepage       = 'https://gdot.chat'
  s.platforms      = { :ios => '15.1' }
  s.source         = { :git => '' }
  s.source_files   = '*.swift', '../include/*.h'
  s.vendored_frameworks = 'GdotPirFfi.xcframework'
  s.dependency 'ExpoModulesCore'
  s.swift_version  = '5.9'
end
