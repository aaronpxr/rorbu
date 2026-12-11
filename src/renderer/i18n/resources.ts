import enCommon from './locales/en/common.json'
import enChat from './locales/en/chat.json'
import enCode from './locales/en/code.json'
import enDesign from './locales/en/design.json'
import enModels from './locales/en/models.json'
import enSettings from './locales/en/settings.json'
import enOverlays from './locales/en/overlays.json'
import deCommon from './locales/de/common.json'
import deChat from './locales/de/chat.json'
import deCode from './locales/de/code.json'
import deDesign from './locales/de/design.json'
import deModels from './locales/de/models.json'
import deSettings from './locales/de/settings.json'
import deOverlays from './locales/de/overlays.json'

/** One file per area of the app, so a translator can work through one screen at a time. */
export const NAMESPACES = ['common', 'chat', 'code', 'design', 'models', 'settings', 'overlays'] as const

export const resources = {
  en: {
    common: enCommon,
    chat: enChat,
    code: enCode,
    design: enDesign,
    models: enModels,
    settings: enSettings,
    overlays: enOverlays
  },
  de: {
    common: deCommon,
    chat: deChat,
    code: deCode,
    design: deDesign,
    models: deModels,
    settings: deSettings,
    overlays: deOverlays
  }
}
