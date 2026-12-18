Pod::Spec.new do |s|
  s.name           = 'GdotApkUpdater'
  s.version        = '1.0.0'
  s.summary        = 'iOS no-op stub for self-hosted APK updater (Android-only feature)'
  s.description    = 'Provides a clean no-op native module on iOS so shared TypeScript code compiles cleanly'
  s.license        = 'MIT'
  s.author         = 'gdot'
  s.homepage       = 'https://github.com/local/gdot-apk-updater'
  s.platforms      = { :ios => '15.1' }
  s.source         = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.{h,m,mm,swift}'
end
