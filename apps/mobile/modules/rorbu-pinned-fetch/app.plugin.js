// Config plugin for the pinned-fetch module. Autolinking already adds the
// native code on `expo prebuild`; what it cannot do is relax App Transport
// Security for LAN addresses, which the module needs on iOS.
//
// NSAllowsLocalNetworking exempts IP addresses, unqualified host names and
// `.local` names from ATS and nothing else, so the app keeps full ATS for any
// address on the internet. The certificate check itself is not relaxed: the
// module accepts exactly the pinned certificate (see index.ts).
const { withInfoPlist, createRunOncePlugin } = require('expo/config-plugins')

const withPinnedFetch = (config) =>
  withInfoPlist(config, (c) => {
    const ats = c.modResults.NSAppTransportSecurity ?? {}
    ats.NSAllowsLocalNetworking = true
    // Stated explicitly rather than trusting the prebuild template's default.
    ats.NSAllowsArbitraryLoads = false
    c.modResults.NSAppTransportSecurity = ats
    return c
  })

module.exports = createRunOncePlugin(withPinnedFetch, 'rorbu-pinned-fetch', '1.0.0')
