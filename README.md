# chrome-requests-extractor

Extract the JavaScript sources that initiate a network request or WebSocket connection on a web page, via the Chrome DevTools Protocol (CDP).

Two complementary tools share the same goal:

1. **CLI** (`index.ts`) — script-friendly, drives a headed Chrome over `--remote-debugging-port=9222`.
2. **Chrome extension** (`extension/`) — interactive DevTools panel, click-to-export as a ZIP.

Useful for reverse-engineering third-party APIs, understanding which bundle file calls which endpoint, or grabbing the entire JS call stack and WebSocket traffic that produced a given request.

---

## What it captures

For every matched request:

- The full **initiator call stack** (every script URL in every parent frame).
- The **source files** themselves, downloaded from the page and beautified with `js-beautify`.
- Optionally the corresponding **source maps** (`*.js.map`).
- For WebSocket connections: every **frame sent and received** (the extension also hooks `window.WebSocket` so binary frames metadata is preserved).

---

## CLI — Installation

Requires [Bun](https://bun.sh) (>= 1.3).

```bash
bun install
```

### Usage

Start Chrome with the remote debugging port open, then run the script.

```bash
# 1. Launch Chrome with the debug port
open -a "Google Chrome" --args --remote-debugging-port=9222

# 2. List the available tabs
bun run index.ts --list-tabs

# 3. Extract the sources behind any request whose URL matches the pattern
bun run index.ts <pattern> [options]
```

### Options

| Flag | Description |
|---|---|
| `<pattern>` | Substring or regex (wrapped in `/.../`) to match against request URLs |
| `-o, --out <dir>` | Output directory (default: `./sources`) |
| `-t, --tab <n>` | Chrome tab index to attach to (default: `0`, the first page tab) |
| `--with-maps` | Also download source maps (`.map` files) |
| `--list-tabs` | Print the available Chrome tabs and exit |
| `--timeout <ms>` | How long to listen for matching requests (default: `15000`) |
| `--no-reload` | Don't reload the page; passively listen instead |

### Examples

```bash
# Substring match
bun run index.ts /api/orders

# Regex match + source maps + custom output
bun run index.ts "/graphql/" --with-maps -o ./graphql-sources

# WebSocket capture (frames are saved to <out>/_websockets.json)
bun run index.ts "wss://realtime" -o ./ws-sources

# Attach to the second tab without reloading
bun run index.ts /api/v2 -t 1 --no-reload
```

By default the page is reloaded once so requests fired during init are captured. Use `--no-reload` if you want to trigger requests yourself (e.g. by clicking a button).

---

## Chrome extension — Installation

The extension adds an **Extractor** panel inside Chrome DevTools and does not need the remote debugging port.

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked**.
4. Select the `extension/` folder of this repo.
5. Open DevTools on any page (⌥⌘I / F12) → switch to the **Extractor** tab.

### Usage

1. The extension records network requests as soon as the panel is open (the red dot indicates it's recording).
2. Filter the list with the search box. Click a row to expand its initiator call stack and (for WebSockets) the captured frames.
3. Select rows you want to export — or hit **All** to select everything visible.
4. Click **ZIP (n)** to download a ZIP archive containing:
   - One folder per request, with all JS source files referenced in its initiator stack (beautified)
   - For WebSocket connections: a `frames.json` with every payload sent/received
5. **Clear** wipes the request list.

The extension uses a content script injected at `document_start` in the `MAIN` world to wrap `window.WebSocket`, so it captures WebSocket frames even when DevTools wasn't open at connection time (after a page reload).

---

## Project structure

```
.
├── index.ts             # CLI entry point (Bun)
├── package.json
├── tsconfig.json
├── extension/           # Chrome extension (Manifest v3)
│   ├── manifest.json
│   ├── devtools.html / devtools.js   # registers the DevTools panel
│   ├── panel.html / panel.js         # the panel UI
│   ├── content.js                    # WebSocket hook (MAIN world)
│   └── vendor/                       # jszip + js-beautify (no build step)
└── README.md
```

---

## Notes & limitations

- Chrome DevTools Protocol must be reachable: the CLI requires `--remote-debugging-port=9222`; the extension uses the in-DevTools `chrome.devtools.network` API instead.
- Sources are only fetchable while the page is still serving them. If a script is loaded with short-lived signed URLs, run the extractor close to the time of capture.
- The CLI beautifies `.js` and `.mjs` files only. Other content (HTML, CSS, JSON) is saved as-is.
- Bundlers can produce identical filenames; duplicates are prefixed with the parent directory hash to avoid overwrites.
