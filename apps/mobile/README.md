# Rorbu Mobile

Die Telefon-App zu Rorbu. React Native mit Expo, TypeScript.

- **Teil 1 – Begleit-Modus (M1):** Das Telefon koppelt sich per QR-Code mit Rorbu am Computer und nutzt dessen Chats, Modelle und Code-Agenten über die Begleit-API (`packages/core/src/shared/companion.ts`). Fertig bis auf den Gerätetest.
- **Teil 2 – Auf dem Gerät rechnen (M2):** `llama.rn` hinter derselben `InferenceBackend`-Schnittstelle. Grundgerüst.
- **Teil 3 – Sync (M3):** nur Konzept, unten.

> Gebaut und getestet wurde hier ohne Mac und ohne Android-SDK. Geprüft sind TypeScript, ESLint, die Unit-Tests der Logik, das Metro-Bundle für iOS und Android (`expo export`) und `expo prebuild` (erzeugt beide native Projekte). **Nicht** geprüft ist alles, was erst beim Kompilieren oder auf einem Gerät auffällt – Liste unten.

## Aufbau

```
apps/mobile/
  app.json                     Name, Bundle-ID io.github.aaronpxr.rorbu, Berechtigungen,
                               PrivacyInfo (ios.privacyManifests), targetSdk 36, Config-Plugins
  metro.config.js              watchFolders: ../../packages/core/src (gemeinsamer Kern, wird nicht kopiert)
  tsconfig.json                @shared/* → ../../packages/core/src/shared/*, @core/* → ../../packages/core/src/*,
                               @modules/* → ./modules/*
  modules/rorbu-pinned-fetch/ eigenes Expo-Modul: HTTPS mit Zertifikats-Pinning (Swift + Kotlin)
  scripts/run-tests.mjs        bündelt *.test.ts mit esbuild, startet node --test
  src/
    app/                       Expo Router: (tabs)/{index,models,agent,settings}, chat/[id], pair
    companion/                 Begleit-Modus, ohne React Native testbar:
      pairing.ts               QR-Angebot prüfen, Hosts der Reihe nach, POST /pair
      client.ts                typisierter Client für alle CompanionRoutes
      sse.ts, utf8.ts          SSE-Parser, UTF-8 über Chunk-Grenzen
      events.ts                GET /events: Last-Event-ID, Backoff, reset, Stopp bei 401/Pin
      reducer.ts               Events → Zustand (Chatliste, offene Chats, Streaming)
      discovery.ts, reach.ts   mDNS-Abgleich per Fingerprint-Präfix, erreichbare Adresse finden
      notify.ts                wann eine Freigabe eine Benachrichtigung wert ist
      session.ts               verdrahtet alles mit Store, Speicher und App-Zustand (RN)
      pinnedTransport.ts       Transport über das native Modul (RN)
    inference/                 InferenceBackend, RemoteRorbuBackend, LlamaRnBackend,
                               mobiler Katalog, Fit-Rechnung, Download-Planung
    markdown/blocks.ts         Markdown → Blockmodell (ohne HTML/WebView)
    i18n/                      i18next, de/en; native/*.json = lokalisierte Info.plist-Texte
    state/, ui/                zustand-Stores, Theme-Tokens, Komponenten
```

**Navigation: Expo Router** statt React Navigation direkt. Es baut auf React Navigation auf, ist der Standard des SDK, bringt Deep Links (`rorbu://chat/<id>`, später für Benachrichtigungen und Pairing-Links) ohne eigene Linking-Konfiguration und hält die Screens als Dateien übersichtlich.

## Bauen

Voraussetzungen: Node 22+ (getestet 22.22), für iOS ein Mac mit Xcode 26 und CocoaPods, für Android Android Studio mit SDK 36/37 und NDK. Eine Expo-Go-App reicht **nicht** (eigene native Module): es braucht einen Development Build.

```bash
cd apps/mobile
npm ci                         # lädt auch die vorgebauten llama.rn-Bibliotheken (postinstall, GitHub)
npm test                       # lint, typecheck, Unit-Tests

npx expo prebuild              # erzeugt ios/ und android/ (gitignored)
npx expo run:ios --device      # oder: ios/Rorbu.xcworkspace in Xcode öffnen
npx expo run:android --device  # oder: android/ in Android Studio öffnen
npm start                      # Metro für den Development Build
```

Für Release-Builds auf iOS fügt das Config-Plugin von `llama.rn` die Entitlements `increased-memory-limit` und `extended-virtual-addressing` nur hinzu, wenn `EAS_BUILD_PROFILE=production` gesetzt ist (oder `NODE_ENV=production` beim Prebuild ankommt). Das Provisioning-Profil braucht dann diese Capabilities; mit einem kostenlosen Apple-Account lässt man sie weg.

## Sicherheitsmodell des Begleit-Modus

- **Vertrauensanker ist der QR-Code.** Er enthält den SHA-256 des Desktop-Zertifikats (DER). Das Telefon vertraut danach genau diesem einen Zertifikat – keiner CA, keinem Hostnamen. Wer sich unter der Desktop-Adresse meldet und ein anderes Zertifikat zeigt, bekommt keinen Token zu sehen; die App meldet „anderes Zertifikat“ und stoppt, statt es endlos zu versuchen.
- **Pinning im nativen Code** (`modules/rorbu-pinned-fetch`): iOS über einen `URLSessionDelegate`, der die Server-Trust-Challenge selbst beantwortet; Android über OkHttp mit eigenem `X509TrustManager`. Es gibt bewusst keinen Rückfall auf `fetch`. Hostnamen werden nicht geprüft, weil die LAN-Adresse wechselt; der Pin ist strenger als jede Hostnamenprüfung.
- **App Transport Security:** Das Modul-Plugin setzt `NSAllowsLocalNetworking = true` und `NSAllowsArbitraryLoads = false`. Damit sind nur LAN-Adressen von ATS ausgenommen, das Internet nicht.
- **Token** liegen in Keychain/Keystore (`expo-secure-store`, `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`): im Hintergrund lesbar (Wiederverbindung bei gesperrtem Telefon), nie in einem Backup, nie auf einem neuen Gerät.
- **Einmal-Code:** Ein abgelaufener Code wird schon am Telefon abgelehnt. Antwortet der Desktop mit einem Fehler, probiert die App keine weiteren Adressen mit demselben Code.
- **mDNS findet nur, es beglaubigt nicht.** Das TXT-Feld `fp` (16 Hex-Zeichen) dient zum Wiedererkennen nach einem Adresswechsel; jede Verbindung pinnt trotzdem den vollen Fingerprint.
- **Markdown ohne HTML:** Antworten werden als native Views gerendert, Roh-HTML als Text, Bilder als Links, nur `http(s)`/`mailto`-Links sind klickbar. Ein Modell kann so kein Skript ausführen und keine Bilder von außen nachladen lassen.
- **Freigaben** für den Code-Agenten gehen nur aus der App heraus, mit dem vollständigen Befehl/Diff auf dem Bildschirm. Die Benachrichtigung öffnet nur den Agent-Tab; eine „Erlauben“-Aktion auf dem Sperrbildschirm gibt es absichtlich nicht.
- **Trennen** löscht die Kopplung am Telefon. Der Vertrag hat keine Route, mit der ein Gerät seinen eigenen Token widerruft; der Desktop listet das Telefon weiter, bis es dort entfernt wird. Die App sagt das beim Trennen.
- Für unterwegs: Tailscale/WireGuard; die App selbst baut keinen Tunnel.

## Was ungeprüft ist

Nicht kompiliert, nicht auf einem Gerät gelaufen:

1. **`rorbu-pinned-fetch` (Swift + Kotlin).** Höchstes Risiko. Zu prüfen: Kompiliert das Modul gegen ExpoModulesCore 58 (Record-Felder, `Promise`, `sendEvent`)? Kommt die Server-Trust-Challenge bei URLSession wie erwartet in der Task-Delegate-Methode an, und akzeptiert iOS `.useCredential` für ein selbstsigniertes Zertifikat an einer IP-Adresse (bei `NSAllowsLocalNetworking`)? Liefert `didReceive data` beim SSE-Stream wirklich inkrementell (kein Puffern bis zum Ende)? Auf Android: OkHttp 4.9 aus `react-android` ist transitiv verfügbar; `Response.body` ist dort nullable (Code nutzt `?.`). Der Lesekreis des Streams blockiert einen OkHttp-Dispatcher-Thread – gewollt, aber zu beobachten.
2. **Wiederverbindung im echten Netz:** Wechsel WLAN↔Mobilfunk, Telefon gesperrt, Desktop im Ruhezustand. Die Logik ist getestet (Unit-Tests mit Fake-Transport), das Zusammenspiel mit iOS-Hintergrundgrenzen nicht.
3. **`react-native-zeroconf` 0.17.6** unter RN 0.88 (läuft als Legacy-Modul über die Interop-Schicht der New Architecture; laut Projekt Expo-tauglich). Auf Android 17 (API 37) braucht mDNS die neue Berechtigung `ACCESS_LOCAL_NETWORK`; bei targetSdk 36 noch nicht.
4. **`llama.rn` 0.12.9** unter RN 0.88 (siehe Teil 2).
5. **UI auf echten Bildschirmen:** Dynamic Type in den größten Stufen, Tastatur-Verhalten im Chat (`KeyboardAvoidingView`-Offset ist ein Schätzwert), Kamera-Scan.
6. **Lokale Benachrichtigungen** (Berechtigung, Android-Kanal, Tippen öffnet den Agent-Tab).

## Benachrichtigungen ohne Push-Server

Echtes Push braucht einen Server mit APNs-/FCM-Schlüssel, der dem Telefon schreibt – das widerspricht „keine Cloud“. Was ohne Server geht:

- **Android:** Solange der Prozess lebt (oft Minuten bis Stunden im Hintergrund), bleibt der Event-Stream offen und die App zeigt eine lokale Benachrichtigung bei einer neuen Freigabe. Zuverlässig dauerhaft nur mit einem Foreground-Service mit sichtbarer Dauerbenachrichtigung (nicht gebaut; Play verlangt dafür einen passenden Service-Typ).
- **iOS:** Nach dem Wechsel in den Hintergrund bleiben Sekunden bis wenige Minuten, dann wird die App eingefroren und der Stream reißt ab. Die Benachrichtigung kommt also nur, wenn die Freigabe kurz nach dem Verlassen der App fällig wird. Beim nächsten Öffnen holt die App den Stand sofort nach (Wiederverbindung ohne Backoff, `GET /agent`).
- **Später möglich:** Ein selbst gehosteter Relay-Dienst (z. B. ntfy oder UnifiedPush auf Android) als Opt-in, oder Push über einen vom Nutzer betriebenen Server. Beides ist eine Produktentscheidung.

## Teil 2 – Auf dem Gerät rechnen

- **`llama.rn` 0.12.9** ist die letzte stabile Version (04.08.2026). Auf npm zeigt `latest` auf `0.13.0-rc.8`; Release Candidates wurden hier bewusst nicht gepinnt. Ob 0.12.9 gegen RN 0.88 kompiliert, ist ungeprüft – falls nicht, ist 0.13 der nächste Versuch.
- **16-KB-Seiten (Android, Play-Pflicht):** Die vorgebauten `librnllama*.so` (arm64-v8a, x86_64) haben LOAD-Segmente mit Alignment `0x4000` (16 KB) – geprüft mit `readelf -lW`. Die Hexagon-Bibliotheken `libggml-htp-v7x/v8x.so` sind 4-KB-aligned, werden aber als **Assets** für den DSP mitgeliefert, nicht als `lib/`-Bibliotheken geladen; ob Plays Prüfung sie trotzdem anmahnt, ist offen. Wer sicher gehen will, schaltet `enableOpenCLAndHexagon` im Plugin ab.
- **Katalog** (`src/inference/catalog.ts`): absichtlich leer. huggingface.co war aus der Bauumgebung nicht erreichbar, deshalb ist kein Repo/Dateiname verifiziert. Kandidaten zum Prüfen (Dateiliste, Größe, SHA-256 aus dem LFS-Pointer, Commit für `revision`): Qwen3 1.7B (Q4_0/Q4_K_M), Llama 3.2 3B Instruct (Q4_0), Gemma 3 1B oder 4B it (Q4_0), Qwen2.5 0.5B Instruct (Q4_K_M) – alle mit Repos, die der Desktop-Katalog schon nennt.
- **Speicher:** Fit gegen einen Anteil des Gerätespeichers (`src/inference/fit.ts`, iOS 60 % mit Entitlement, 45 % ohne, Android 50 %), Kontext wird an das Budget angepasst. Die Anteile sind Faustwerte und auf echten Geräten zu kalibrieren.
- **Download:** `expo-file-system` `DownloadTask` mit Pause/Fortsetzen; der Fortsetzungsstand wird in `models/pending.json` gespeichert. Auf iOS läuft er in einer Background-`URLSession`. Freier Platz wird vorher geprüft (Download + 1 GB Reserve). Noch offen: SHA-256-Prüfung des fertigen Modells (braucht einen nativen Streaming-Hash) und User-initiated Data Transfer Jobs auf Android 14+.
- **Ohne Download – Apple Foundation Models / Gemini Nano:** nicht gebaut. Apple Foundation Models (iOS 26+, Geräte mit Apple Intelligence, ~3B, 4 096 Token Kontext) wären ein drittes `InferenceBackend` über ein kleines Swift-Modul (`LanguageModelSession` mit Streaming). Gemini Nano läuft über ML Kit GenAI/AICore nur auf ausgewählten Android-Geräten, mit eigener Verfügbarkeitsprüfung und Download durch das System. Beide sind sinnvoll als „sofort chatten ohne Download“, aber gerätespezifisch, nicht mit dem GGUF-Katalog vergleichbar und erst nach dem Gerätetest von `llama.rn` dran.

## Teil 3 – Sync (Konzept, nicht gebaut)

Ziel: Chats und Einstellungen zwischen Telefon und Desktop abgleichen, ohne Cloud, Ende-zu-Ende verschlüsselt.

1. **Der Desktop ist der Knoten.** Das Telefon synchronisiert nur mit dem gekoppelten Desktop, über dieselbe gepinnte TLS-Verbindung. Kein Dritter sieht Daten, also braucht es zunächst keine zusätzliche Inhaltsverschlüsselung; E2E wird erst relevant, wenn ein Relay dazwischen sitzt (dann: Schlüssel beim Pairing über den QR-Code austauschen, Inhalte mit XChaCha20-Poly1305 verschlüsseln, der Relay sieht nur Chiffrat).
2. **Datenmodell:** Nachrichten haben UUIDs; dazu kommen `updatedAt` pro Nachricht und Chat, und **Tombstones** (`deletedAt`) statt Löschen. Speicherung auf beiden Seiten in SQLite (`node:sqlite` am Desktop, `expo-sqlite` am Telefon).
3. **Protokoll:** pro Gerät ein Cursor (höchster gesehener Änderungszeitpunkt bzw. Lamport-Zähler). `GET /sync?since=<cursor>` liefert geänderte Chats/Nachrichten/Tombstones, `POST /sync` schickt die eigenen. Konflikte: Nachrichten sind praktisch unveränderlich (anhängen statt ändern); für Titel/Pin/Einstellungen gilt „letzter Schreiber gewinnt“ nach `updatedAt` mit Geräte-ID als Gleichstand-Regel.
4. **Umfang:** zuerst die lokalen Telefon-Chats auf den Desktop (Backup), dann Einstellungen; Modelle werden nie synchronisiert (zu groß, gerätespezifisch).
5. **Vertrag:** neue Routen mit eigenem Scope `sync` und `COMPANION_API_VERSION` 2, oder als optionale Fähigkeit in `InfoResponse` angekündigt.

## Vertrag (`packages/core/src/shared/companion.ts`)

Die Lücken, die hier gesammelt waren, sind im Vertrag geschlossen und auf beiden Seiten umgesetzt:

- **Nachricht des Nutzers:** Event `message.user` (vor `message.start`), auch für Nachrichten aus dem Desktop-Fenster und von anderen Geräten. Eine bekannte ID ist die eigene Nachricht oder eine am Desktop bearbeitete; bei einer Bearbeitung fällt alles danach weg.
- **Eigenen Token widerrufen:** `DELETE /pair` (Scope `any`); „Trennen“ ruft es auf und sagt Bescheid, wenn der Desktop nicht erreichbar war.
- **Heartbeat und `retry`:** `COMPANION_HEARTBEAT_MS` (15 s, `: ping`) und `COMPANION_SSE_RETRY_MS` (3 s) stehen im Vertrag; der Leerlauf-Timeout ist drei Heartbeats.
- **`X-Filename`:** prozentkodiert (`encodeURIComponent`), `COMPANION_FILENAME_HEADER`.
- **`GET /chats/:id` während einer Antwort:** `messages` enthält nur Gespeichertes; der Teiltext steht in `streaming` mit der `seq`, bis zu der er reicht. Deltas mit kleinerer oder gleicher `seq` überspringt der Reducer.
- **HTTP-Status je Fehlercode:** `COMPANION_ERROR_STATUS`; ohne lesbaren Body leitet `companionErrorCodeFor` den Code aus dem Status ab.
- `CompanionAgent.progress` ist als „0–100“ dokumentiert.
