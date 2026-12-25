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
  s.source_files = '**/*.{h,m,mm,swift}'
end
