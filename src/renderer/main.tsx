import React from 'react'
import ReactDOM from 'react-dom/client'
// Our own @font-face rules: WOFF2 only, and only the icon glyphs in use.
import './styles/fonts.css'
import './styles/icons.css'
import './styles/tokens.css'
import './styles/app.css'
// Before App, so the first paint is already in the right language.
import './i18n'
import App from './App'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
