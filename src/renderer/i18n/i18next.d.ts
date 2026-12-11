import 'i18next'
import type { resources } from './resources'

// English is the source language: a key that is missing there is a typo, and
// the type checker says so instead of the screen showing the key.
declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'common'
    resources: (typeof resources)['en']
    returnNull: false
  }
}
