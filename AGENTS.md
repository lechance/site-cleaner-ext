# zzkit – AGENTS.md

Chrome MV3 extension. No build system, no test runner, no package.json.

## Loading & testing

- **Load in Chrome:** `chrome://extensions`, Developer mode, "Load unpacked", select repo root.
- **Reload:** refresh icon on extension card, then reopen popup.
- **Debug popup:** right-click icon > "Inspect popup".
- **Debug service worker:** click "service worker" link on extension card.
- **Debug content script:** DevTools on any tab. Logs use `[zzkit]` prefix.

## Architecture

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest. Permissions: `storage`, `cookies`, `browsingData`, `alarms`, `tabs`, `privacy`. Host: `<all_urls>`. Service worker is an **ES module** (`"type": "module"`). Content script runs at `document_start`. |
| `background.js` | Service worker. Stores config in `chrome.storage.sync`. `chrome.alarms` for periodic cleanup. `chrome.browsingData.remove` for data removal. `chrome.privacy` for WebRTC IP handling policy. Broadcasts `themeChanged` to all tabs on config save. |
| `popup.html` / `popup.js` | Popup UI with three tabs: **Theme** (dark-mode switch, auto-saves), **Privacy** (WebRTC dropdown), **Clean** (everything else + Save + Clean Now). Only Clean has Save/Clean Now buttons. Reads/writes config via `chrome.runtime.sendMessage`. CSS uses `:root` (dark default) and `:root.force-light`. |
| `content.js` | Content script on all URLs. Injects dark/light theme CSS (`themeChanged`), measuring the page background to leave already-dark pages alone, and has a `clearTabData` handler (localStorage, sessionStorage, IndexedDB via `webkitGetDatabaseNames`, cache). |
| `icons/` | PNG icons (16, 48, 128) + `zzkit-logo.svg` source. PNGs optimized with `optipng -o7 -strip all`. |

## Config persistence

- `chrome.storage.sync`, keyed as `{config: {...}}`.
- Defaults in `DEFAULT_CONFIG` at top of `background.js`.
- If you add a new config field, add it to `DEFAULT_CONFIG`, the DOM read in `loadConfig`, `collectConfig`, and (if it affects the UI) `updateUI`.
- `collectConfig()` must include ALL fields. Missing a field will cause `saveConfig` to overwrite storage without it, falling back to `DEFAULT_CONFIG`.

## Dark mode

- Config field `darkMode` (boolean). On → dark theme everywhere; off → light theme everywhere.
- **Popup:** `force-dark` class when on, `force-light` when off (shields the popup from the `@media (prefers-color-scheme: light)` auto block).
- **Pages:** `themeChanged` message carries `'dark'`/`'light'`; content script injects the invert-filter (dark) or `color-scheme: light` (light) styles — but measures the page's real background and skips pages that already render dark. Runs in **all frames** (`all_frames: true`), so embedded iframes are themed too.
- Broadcast via **two paths**: `chrome.storage.onChanged` (content script listener) **and** direct `themeChanged` runtime message (background sends to all tabs via `chrome.tabs.query({})`).
- The Dark Mode switch **auto-saves** (sends `updateConfig` on toggle); `collectConfig()` reads `#darkModeSwitch`.
- Dark injection: invert filter on `html` (`filter:invert(1)hue-rotate(180deg)!important`) plus a **separate** `html`/`body{background:#d6d5d2}` override (kept apart so it can be dropped, synchronously no paint, to read the page's true background). Media, SVG logos, and text inside re-inverted containers get re-inverted so they stay visible — full selector list and rationale in Content script notes below. **Already-dark pages are skipped**, and **already-dark regions inside a light page are preserved** (`data-zzkit-keep-dark`, re-inverted) instead of flipping to white. Open shadow roots get their own copy of the re-invert/keep-dark CSS. See Content script notes.

## Version bump convention

Every commit increments `version` in `manifest.json` by +1 (minor bump). Current version is tracked in git.

## Popup quirks

- No on-the-fly validation of origin textarea — just `trim()` + filter empty.
- Show/hide of custom origins row is controlled by `matchAllUrls` checkbox in real-time (no save needed).
- WebRTC dropdown changes on Privacy are **not** auto-saved — they persist only when Save is clicked on Clean, or when the dark-mode switch toggles (its auto-save collects the whole DOM, including the dropdown).

## Content script notes

- Dark mode injects **two `<style>` elements** into the page head: an invert filter (`filter: invert(1) hue-rotate(180deg)` on `<html>`) plus the media/text re-invert and keep-dark rules, and a separate `html/body{background:#d6d5d2}` override (kept apart so the override can be removed — synchronously, no paint — to read the page's real background). The filter re-inverts media (`img,video,canvas,iframe,picture,embed,object,svg:not([role="img"]),[style*="background-image"],[role="img"]`). `svg:not([role="img"])` logos get their original explicit fills back (visible on dark), while `svg[role="img"]` icons inherit `currentColor` and stay under the page invert. Non-media descendants of `[style*="background-image"]`/`[role="img"]` are re-inverted a second time, so black text inside those containers flips back to white instead of going invisible. Form controls get `color-scheme: light !important` so the page invert turns UA widgets dark and input text stays readable (they are not re-inverted). Removes the styles on mode change. `!important` prevents page CSS from overriding.
- **Keep-dark regions:** after the filter is applied, `scanDarkRegions()` marks the outermost non-media/non-form elements whose own background is opaque and dark (`luminance < 0.35`, area ≥ 1200 px²) with `data-zzkit-keep-dark`. A rule `[data-zzkit-keep-dark]{filter:invert(1)hue-rotate(180deg)}` re-inverts them (net identity with the page invert) so an originally dark card/header/sidebar/code block **stays dark** instead of turning white. `[data-zzkit-keep-dark][data-zzkit-keep-dark] *{filter:none!important}` (doubled attribute for specificity) disables the media/text re-invert inside the region so its original colors are restored exactly. Marks are cleared and re-scanned on theme/content mutations; scan is debounced (400 ms), throttled to at most one per 1.5 s, idle-scheduled, capped at 500 marks / 6000 elements. `body`/`html` are never marked — a dark page is handled by the already-dark skip.
- **Shadow DOM:** the page invert crosses shadow boundaries but head stylesheet selectors do not, so `injectShadowStyles()` appends the media re-invert + keep-dark + form CSS to every **open** shadow root (nested roots included). It re-runs on scans/mutations so late-mounted shadow roots are covered.
- **All frames:** `manifest.json` sets `all_frames: true`, so the content script (and therefore dark mode) also runs in iframes. Note that embedded documents (e.g. Office/PDF viewers) will now render dark too.
- **Already-dark skip:** the dark filter is applied synchronously at `document_start` (before the async config read, so no white flash), then once ready the page's real background is measured. `pageLooksDark()` samples **five viewport points** (centre + mid-edges) with `document.elementFromPoint` and walks each up to the first opaque ancestor, so SPA shells that paint their background on a nested container (OneDrive) are detected; the majority vote decides (a dark modal/overlay cannot misclassify a light page). Luminance < 0.35 → dark. If nothing opaque is found it uses the page's own `color-scheme` (`'dark'` → dark, `'light'` → light, `'light dark'` unresolved until `load`, then OS preference). If the page already renders dark it removes the invert and leaves the page alone (`data-theme="dark"` + `color-scheme: dark` stay set). The filter boots at `document_start` (no white flash) and is removed at ready if the page turns out natively dark. The measurement waits for the page's styles — `whenReady()` runs at `DOMContentLoaded` when injected early, but waits for `load` when readyState is `interactive` (the async `storage.sync.get` boot or an extension reload landing after DCL); `scheduleThemeMeasurement()` also adds a token-guarded one-shot `load` re-check that re-runs the decision (SPAs that apply their background after `DOMContentLoaded` self-correct here, and a still-transparent page returns `'unknown'` — keep the filter — rather than being wrongly un-inverted). A `themeToken` is bumped on every `injectTheme()` so stale async measurements bail.
- **Mutation re-check:** a `MutationObserver` watches `html` class and the `body` subtree (`childList`/`class`/`style`/`data-theme`/`data-color-mode`) and debounces (500 ms) a fresh `evaluate()`. It deliberately does **not** watch our own writes (`data-theme`/`color-scheme` live on `html`, and keep-dark uses `data-zzkit-keep-dark`, which is not in the filter list), so it cannot self-trigger. This re-detects site theme flips (light↔dark) and late-mounted content, and re-scans keep-dark regions. The observer stays active in dark mode even when the page is already dark, so a later light flip is inverted. The decision is also re-run when the OS `prefers-color-scheme` flips.
- The `themeChanged` handler runs the theme through `effectiveTheme()` (content.js), which also maps `'off'` → `'system'` and falls back to OS `prefers-color-scheme`. background.js only ever sends `'dark'`/`'light'` (from the boolean `darkMode`), so those extra branches are reachable only from a future sender.
- Content script runs at `document_start` and appends the style to `document.head || document.documentElement`, so the dark filter is applied before first paint (avoids a white flash on reload).
- Light mode injects `<style>html{color-scheme:light}</style>`.
- Both `data-theme` attribute and `color-scheme` inline style are set on `<html>`.
- The `clearTabData` handler is **dead code** — neither background.js nor popup.js ever sends it. In-page cleanup effectively happens only via `browsingData`.

## Background notes

- IndexedDB via `browsingData` only works per-origin (loops over origins). When `matchAllUrls`, uses single `<all_urls>` call.
- `chrome.runtime.onInstalled` listener starts cleanup if extension was enabled before browser restart.
- `updateConfig` handler saves config, reschedules alarm, then broadcasts `themeChanged` to all tabs (silently catches errors for tabs without content script).
- WebRTC IP handling policy (`chrome.privacy.network.webRTCIPHandlingPolicy`, config field `webrtcPolicy`) is applied via `applyWebRTCPolicy()` on config save and on install/update. Feature-detected (no-op if unavailable); setting persists at browser level after uninstall (no MV3 uninstall hook). `'default'` = off.
- **Message types** (background.js): `getConfig` → returns merged config; `updateConfig` → saves, applies WebRTC policy, reschedules alarm, broadcasts `themeChanged`; `runCleanupNow` → immediate cleanup. Content script listens for `themeChanged` and the dead `clearTabData`.

## Keep in sync

`CLAUDE.md` mirrors much of this file (same facts, slightly different structure). If you change something fundamental here, update both.
