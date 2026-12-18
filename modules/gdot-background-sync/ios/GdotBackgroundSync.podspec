Pod::Spec.new do |s|
  s.name           = 'GdotBackgroundSync'
  s.version        = '1.0.0'
  s.summary        = 'iOS no-op stub for Android foreground-service background sync'
  s.description    = 'Keeps iOS builds compiling cleanly while Android runs the dataSync foreground service'
  s.license        = 'MIT'
  s.author         = 'gdot'
  s.homepage       = 'https://github.com/local/gdot-background-sync'
  s.platforms      = { :ios => '15.1' }
  s.source         = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.{h,m,mm,swift}'
end
