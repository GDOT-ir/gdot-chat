Pod::Spec.new do |s|
  s.name           = 'GdotHardwareKeys'
  s.version        = '1.0.0'
  s.summary        = 'Secure Enclave P-256 signing and wrap keys'
  s.description    = 'Non-exportable device keys for the gdot identity hierarchy'
  s.license        = 'MIT'
  s.author         = 'gdot'
  s.homepage       = 'https://github.com/local/gdot-hardware-keys'
  s.platforms      = { :ios => '15.1' }
  s.source         = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.resource_bundles = { 'GdotHardwareKeys_privacy' => ['PrivacyInfo.xcprivacy'] }
  s.source_files = '**/*.{h,c,m,mm,swift}'
  # Public so CocoaPods puts it in the module umbrella header, which Swift in this pod sees.
  s.public_header_files = 'GdotArgon2idC.h'
  s.preserve_paths = '../common/*.{c,h}'
  # Always optimize: an unoptimized debug build would be slow enough to trip the 1.6 s KDF fallback.
  s.compiler_flags = '-O3'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
