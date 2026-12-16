Pod::Spec.new do |s|
  s.name           = 'RorbuPinnedFetch'
  s.version        = '1.0.0'
  s.summary        = 'HTTPS with a pinned certificate fingerprint, for the Rorbu companion API'
  s.description    = 'URLSession requests and streams that trust exactly one certificate, named by its SHA-256.'
  s.author         = 'aaronpxr'
  s.homepage       = 'https://github.com/aaronpxr/rorbu-local-ai'
  s.license        = 'MIT'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES'
  }

  s.source_files = '**/*.{h,m,mm,swift}'
end
