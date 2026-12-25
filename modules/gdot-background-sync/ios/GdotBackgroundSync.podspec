Pod::Spec.new do |s|
  s.name           = 'GdotBackgroundSync'
  s.version        = '1.0.0'
  s.summary        = 'iOS BGTaskScheduler background sync module for GDOT-chat'
  s.description    = 'Schedules BGAppRefreshTask wake checks against /v1/messages/pending alongside APNs silent push wakes.'
  s.license        = 'MIT'
  s.author         = 'gdot'
  s.homepage       = 'https://github.com/local/gdot-background-sync'
  s.platforms      = { :ios => '15.1' }
  s.source         = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.resource_bundles = { 'GdotBackgroundSync_privacy' => ['PrivacyInfo.xcprivacy'] }
  s.source_files = '**/*.{h,m,mm,swift}'
end
