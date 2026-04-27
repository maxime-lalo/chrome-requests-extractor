#!/usr/bin/env bun

import { mkdir, writeFile } from "fs/promises";
import { basename } from "path";
import { js_beautify } from "js-beautify";

const CHROME_DEBUG_URL = "http://localhost:9222";

// --- CDP WebSocket helpers ---

function cdpConnect(wsUrl: string) {
  let idCounter = 0;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  const listeners = new Map<string, ((params: any) => void)[]>();

  const ws = new WebSocket(wsUrl);

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        msg.error ? p.reject(msg.error) : p.resolve(msg.result);
      }
    } else if (msg.method) {
      for (const cb of listeners.get(msg.method) ?? []) cb(msg.params);
    }
  });

  const ready = new Promise<void>((resolve) => ws.addEventListener("open", () => resolve()));

  return {
    ready,
    send(method: string, params: Record<string, any> = {}): Promise<any> {
      const id = ++idCounter;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    on(event: string, cb: (params: any) => void) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event)!.push(cb);
    },
    close() {
      ws.close();
    },
  };
}

// --- Extract script URLs from an initiator stack ---

function extractScriptUrls(initiator: any): string[] {
  const urls: string[] = [];

  function walkStack(stack: any) {
    if (!stack) return;
    for (const frame of stack.callFrames ?? []) {
      if (frame.url && frame.url.startsWith("http")) urls.push(frame.url);
    }
    walkStack(stack.parent);
  }

  if (initiator?.stack) walkStack(initiator.stack);
  if (initiator?.url && initiator.url.startsWith("http")) urls.push(initiator.url);

  return urls;
}

// --- Source map URL extraction ---

function extractSourceMapUrl(source: string, baseUrl: string): string | null {
  const match = source.match(/\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/m);
  if (!match) return null;
  const raw = match[1]!;
  if (raw.startsWith("data:")) return null;
  try {
    return new URL(raw, baseUrl).href;
  } catch {
    return null;
  }
}

// --- CLI ---

async function main() {
  const args = process.argv.slice(2);

  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    console.log(`
cdp-source-extractor — Extrait les sources JS liées à une requête réseau ou WebSocket

Prérequis: Lance Chrome avec --remote-debugging-port=9222
  Ex: open -a "Google Chrome" --args --remote-debugging-port=9222

Usage:
  bun run index.ts <pattern> [options]

  <pattern>        Sous-chaîne ou regex (entre //) pour matcher l'URL de la requête
  -o, --out <dir>  Dossier de sortie (défaut: ./sources)
  -t, --tab <n>    Index de l'onglet Chrome à utiliser (défaut: 0 = premier)
  --with-maps      Télécharger aussi les source maps (.map)
  --list-tabs      Lister les onglets Chrome disponibles et quitter
  --timeout <ms>   Temps d'attente max pour capturer des requêtes (défaut: 15000)
  --no-reload      Ne pas recharger la page (écoute passive)

Les connexions WebSocket matchées sont automatiquement capturées
(frames envoyées/reçues sauvées dans _websockets.json).

Exemples:
  bun run index.ts /api/orders
  bun run index.ts "/graphql/" --with-maps -o ./graphql-sources
  bun run index.ts "wss://realtime" -o ./ws-sources
  bun run index.ts --list-tabs
`);
    process.exit(0);
  }

  // Parse args
  const listTabs = args.includes("--list-tabs");
  const withMaps = args.includes("--with-maps");
  const noReload = args.includes("--no-reload");

  let outDir = "./sources";
  let tabIndex = 0;
  let timeout = 15_000;
  let pattern: string | RegExp = "";

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-o" || arg === "--out") {
      outDir = args[++i]!;
    } else if (arg === "-t" || arg === "--tab") {
      tabIndex = parseInt(args[++i]!, 10);
    } else if (arg === "--timeout") {
      timeout = parseInt(args[++i]!, 10);
    } else if (!arg.startsWith("-")) {
      if (!pattern) {
        const regexMatch = arg.match(/^\/(.+)\/([gimsuy]*)$/);
        if (regexMatch) {
          pattern = new RegExp(regexMatch[1]!, regexMatch[2]);
        } else {
          pattern = arg;
        }
      }
    }
  }

  // Get available tabs
  let tabs: any[];
  try {
    const resp = await fetch(`${CHROME_DEBUG_URL}/json`);
    tabs = await resp.json();
  } catch {
    console.error(
      "Impossible de se connecter à Chrome.\nLance Chrome avec:\n  open -a 'Google Chrome' --args --remote-debugging-port=9222"
    );
    process.exit(1);
  }

  const pageTabs = tabs.filter((t: any) => t.type === "page");

  if (listTabs) {
    console.log("Onglets Chrome disponibles:\n");
    for (const [i, tab] of pageTabs.entries()) {
      console.log(`  [${i}] ${tab.title}`);
      console.log(`      ${tab.url}\n`);
    }
    process.exit(0);
  }

  if (!pattern) {
    console.error("Pattern manquant. Usage: bun run index.ts <pattern>");
    process.exit(1);
  }

  const tab = pageTabs[tabIndex];
  if (!tab) {
    console.error(`Onglet ${tabIndex} introuvable. Utilise --list-tabs pour voir les onglets.`);
    process.exit(1);
  }

  console.log(`Onglet: ${tab.title}`);
  console.log(`URL: ${tab.url}`);
  console.log(`Pattern: ${pattern}`);
  console.log(`Écoute des requêtes pendant ${timeout / 1000}s...${noReload ? " (pas de reload)" : ""}\n`);

  // Connect via CDP
  const cdp = cdpConnect(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Network.enable");

  const scriptUrls = new Set<string>();
  const matchedRequests: { url: string; method: string }[] = [];
  const wsFrames = new Map<string, { url: string; sent: string[]; received: string[] }>();

  function urlMatches(url: string): boolean {
    return typeof pattern === "string" ? url.includes(pattern) : pattern.test(url);
  }

  cdp.on("Network.requestWillBeSent", (params) => {
    const url: string = params.request.url;
    if (urlMatches(url)) {
      matchedRequests.push({ url, method: params.request.method });
      console.log(`→ Match: ${params.request.method} ${url}`);
      for (const scriptUrl of extractScriptUrls(params.initiator)) {
        scriptUrls.add(scriptUrl);
      }
    }
  });

  cdp.on("Network.webSocketCreated", (params) => {
    const url: string = params.url;
    if (urlMatches(url)) {
      matchedRequests.push({ url, method: "WS" });
      wsFrames.set(params.requestId, { url, sent: [], received: [] });
      console.log(`→ Match: WS ${url}`);
      for (const scriptUrl of extractScriptUrls(params.initiator)) {
        scriptUrls.add(scriptUrl);
      }
    }
  });

  cdp.on("Network.webSocketFrameSent", (params) => {
    const ws = wsFrames.get(params.requestId);
    if (ws) ws.sent.push(params.response.payloadData);
  });

  cdp.on("Network.webSocketFrameReceived", (params) => {
    const ws = wsFrames.get(params.requestId);
    if (ws) ws.received.push(params.response.payloadData);
  });

  if (!noReload) {
    await cdp.send("Page.reload");
  }

  await new Promise((resolve) => setTimeout(resolve, timeout));
  cdp.close();

  if (matchedRequests.length === 0) {
    console.log("Aucune requête matchée. Vérifie le pattern ou augmente --timeout.");
    process.exit(0);
  }

  console.log(`\n${matchedRequests.length} requête(s) matchée(s)`);
  if (wsFrames.size > 0) {
    for (const [, ws] of wsFrames) {
      console.log(`  WS ${ws.url}: ${ws.sent.length} envoyé(s), ${ws.received.length} reçu(s)`);
    }
  }
  console.log(`${scriptUrls.size} source(s) trouvée(s) dans les initiators\n`);

  if (scriptUrls.size === 0) {
    console.log("Aucune source JS dans les call stacks. La requête est peut-être initiée directement par le navigateur.");
    process.exit(0);
  }

  // Download sources
  await mkdir(outDir, { recursive: true });
  const usedNames = new Set<string>();
  let downloaded = 0;

  for (const scriptUrl of scriptUrls) {
    try {
      const resp = await fetch(scriptUrl);
      const text = await resp.text();

      let filename = basename(new URL(scriptUrl).pathname) || "index.js";
      if (usedNames.has(filename)) {
        const hash = scriptUrl.split("/").slice(-2, -1)[0] ?? "dup";
        filename = `${hash}_${filename}`;
      }
      usedNames.add(filename);

      // Beautify minified JS
      let output = text;
      if (filename.endsWith(".js") || filename.endsWith(".mjs")) {
        try {
          output = js_beautify(text, { indent_size: 2, space_in_empty_paren: true });
        } catch {
          console.log(`  ⚠ beautify échoué pour ${filename}, source brute conservée`);
        }
      }

      await writeFile(`${outDir}/${filename}`, output);
      console.log(`  ✓ ${filename} (${(text.length / 1024).toFixed(1)}KB → ${(output.length / 1024).toFixed(1)}KB formatté)`);
      downloaded++;

      if (withMaps) {
        const mapUrl = extractSourceMapUrl(text, scriptUrl);
        if (mapUrl) {
          try {
            const mapResp = await fetch(mapUrl);
            const mapText = await mapResp.text();
            const mapFilename = `${filename}.map`;
            await writeFile(`${outDir}/${mapFilename}`, mapText);
            console.log(`  ✓ ${mapFilename} (${(mapText.length / 1024).toFixed(1)}KB)`);
          } catch {
            console.log(`  ✗ source map: ${mapUrl}`);
          }
        }
      }
    } catch {
      console.log(`  ✗ ${scriptUrl}`);
    }
  }

  // Save WebSocket frames
  if (wsFrames.size > 0) {
    const wsData = [...wsFrames.values()].map((ws) => ({
      url: ws.url,
      frames: [
        ...ws.sent.map((data) => ({ direction: "sent", data })),
        ...ws.received.map((data) => ({ direction: "received", data })),
      ],
    }));
    await writeFile(`${outDir}/_websockets.json`, JSON.stringify(wsData, null, 2));
    console.log(`  ✓ _websockets.json (${wsFrames.size} connexion(s) WS)`);
  }

  console.log(`\n${downloaded}/${scriptUrls.size} fichiers téléchargés dans ${outDir}/`);
}

main();
