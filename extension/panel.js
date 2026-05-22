// --- State ---
const requests = [];
const selectedIds = new Set();
const expandedIds = new Set();
let filter = "";
let recording = true;
const wsConnections = new Map(); // CDP requestId -> index in requests[]

// --- DOM refs ---
const requestBody = document.getElementById("requestBody");
const filterInput = document.getElementById("filterInput");
const clearBtn = document.getElementById("clearBtn");
const downloadBtn = document.getElementById("downloadBtn");
const selectAllBtn = document.getElementById("selectAllBtn");
const selectAllCheckbox = document.getElementById("selectAllCheckbox");
const recordingDot = document.getElementById("recordingDot");
const statusLeft = document.getElementById("statusLeft");
const statusRight = document.getElementById("statusRight");
const progress = document.getElementById("progress");

// --- Initiator source extraction ---

function extractSourceUrls(initiator) {
  const urls = new Set();
  if (!initiator) return urls;

  function walkStack(stack) {
    if (!stack) return;
    for (const frame of stack.callFrames || []) {
      if (frame.url && (frame.url.startsWith("http://") || frame.url.startsWith("https://"))) {
        urls.add(frame.url);
      }
    }
    walkStack(stack.parent);
  }

  walkStack(initiator.stack);
  if (initiator.url && (initiator.url.startsWith("http://") || initiator.url.startsWith("https://"))) {
    urls.add(initiator.url);
  }

  return urls;
}

function getInitiatorFrames(initiator) {
  const frames = [];
  if (!initiator?.stack) return frames;

  function walkStack(stack) {
    if (!stack) return;
    for (const frame of stack.callFrames || []) {
      if (frame.url && (frame.url.startsWith("http://") || frame.url.startsWith("https://"))) {
        const filename = frame.url.split("/").pop()?.split("?")[0] || frame.url;
        frames.push({
          url: frame.url,
          label: `${filename}:${frame.lineNumber + 1}:${frame.columnNumber + 1}`,
          fn: frame.functionName || "(anonymous)",
        });
      }
    }
    walkStack(stack.parent);
  }

  walkStack(initiator.stack);
  return frames;
}

// --- Rendering ---

function formatTime(ms) {
  if (ms == null || ms < 0) return "-";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function timeClass(ms) {
  if (ms == null || ms < 0) return "";
  if (ms < 300) return "fast";
  if (ms < 1000) return "medium";
  return "slow";
}

function timeTooltip(entry) {
  const t = entry.timings;
  if (!t) return "";
  const parts = [];
  for (const k of ["blocked", "dns", "connect", "ssl", "send", "wait", "receive"]) {
    if (typeof t[k] === "number" && t[k] >= 0) parts.push(`${k}: ${t[k].toFixed(1)} ms`);
  }
  return parts.join("\n");
}

function matchesFilter(entry) {
  if (!filter) return true;
  const url = entry.request.url.toLowerCase();
  const method = entry.request.method.toLowerCase();
  return url.includes(filter) || method.includes(filter);
}

function renderAll() {
  requestBody.innerHTML = "";
  let visibleCount = 0;
  for (let i = 0; i < requests.length; i++) {
    const entry = requests[i];
    if (!matchesFilter(entry)) continue;
    visibleCount++;
    renderRequest(entry, i);
  }
  updateStatus();
}

function renderRequest(entry, index) {
  const isSelected = selectedIds.has(index);
  const isExpanded = expandedIds.has(index);
  const initiator = entry._initiator;
  const sourceUrls = extractSourceUrls(initiator);
  const frames = getInitiatorFrames(initiator);

  // Request row
  const tr = document.createElement("tr");
  tr.className = `request-row${isSelected ? " selected" : ""}`;
  tr.dataset.index = index;

  const status = entry.response.status;
  const isWs = entry._isWebSocket;
  const statusDisplay = isWs ? `${entry._wsFrames?.length || 0} msg` : status;
  const statusClass = isWs ? "ws" : (status >= 200 && status < 400 ? "ok" : "err");
  const urlPath = (() => {
    try { return new URL(entry.request.url).pathname + new URL(entry.request.url).search; }
    catch { return entry.request.url; }
  })();

  const timeMs = isWs ? null : entry.time;
  const timeDisplay = isWs ? "-" : formatTime(timeMs);
  const timeCls = isWs ? "" : timeClass(timeMs);
  const timeTitle = isWs ? "" : timeTooltip(entry);

  tr.innerHTML = `
    <td><input type="checkbox" ${isSelected ? "checked" : ""}></td>
    <td class="method${isWs ? ' ws' : ''}">${entry.request.method}</td>
    <td class="url" title="${entry.request.url}">${urlPath}</td>
    <td class="status ${statusClass}">${statusDisplay}</td>
    <td class="time ${timeCls}" title="${timeTitle}">${timeDisplay}</td>
    <td class="sources-count">${sourceUrls.size || "-"}</td>
  `;

  // Click on the row toggles the detail expansion (checkbox handles selection separately)
  tr.addEventListener("click", (e) => {
    if (e.target.tagName === "INPUT") return;
    toggleExpand(index);
  });

  const checkbox = tr.querySelector("input");
  checkbox.addEventListener("click", (e) => e.stopPropagation());
  checkbox.addEventListener("change", () => toggleSelect(index));

  requestBody.appendChild(tr);

  // Initiator detail row
  const detailTr = document.createElement("tr");
  detailTr.className = `initiator-detail${isExpanded ? " open" : ""}`;
  const detailTd = document.createElement("td");
  detailTd.colSpan = 6;

  // Payload (request body)
  const postData = entry.request.postData;
  if (postData?.text) {
    const label = document.createElement("div");
    label.className = "payload-label";
    label.textContent = `Payload${postData.mimeType ? ` (${postData.mimeType})` : ""}`;
    detailTd.appendChild(label);

    const payloadDiv = document.createElement("pre");
    payloadDiv.className = "payload";
    // Try to pretty-print JSON
    try {
      const parsed = JSON.parse(postData.text);
      payloadDiv.textContent = JSON.stringify(parsed, null, 2);
    } catch {
      payloadDiv.textContent = postData.text;
    }
    detailTd.appendChild(payloadDiv);
  }

  // WebSocket frames
  if (entry._isWebSocket && entry._wsFrames?.length > 0) {
    const framesLabel = document.createElement("div");
    framesLabel.className = "payload-label";
    framesLabel.textContent = `Frames (${entry._wsFrames.length} messages)`;
    detailTd.appendChild(framesLabel);

    const framesDiv = document.createElement("div");
    framesDiv.className = "ws-frames";
    for (const frame of entry._wsFrames.slice(-100)) {
      const frameEl = document.createElement("div");
      frameEl.className = `ws-frame ${frame.direction}`;
      const arrow = frame.direction === "sent" ? "\u2192" : "\u2190";
      const preview = frame.data?.length > 200 ? frame.data.slice(0, 200) + "\u2026" : (frame.data || "");
      frameEl.textContent = `${arrow} ${preview}`;
      framesDiv.appendChild(frameEl);
    }
    detailTd.appendChild(framesDiv);
  }

  // Initiator stack
  if (frames.length > 0) {
    const ul = document.createElement("ul");
    for (const frame of frames) {
      const li = document.createElement("li");
      li.textContent = `${frame.fn} — ${frame.label}`;
      li.title = frame.url;
      ul.appendChild(li);
    }
    detailTd.appendChild(ul);
  } else {
    const div = document.createElement("div");
    div.className = "no-sources";
    div.textContent = initiator
      ? `initiator type: ${initiator.type} (pas de call stack)`
      : "pas d'info initiator disponible";
    detailTd.appendChild(div);
  }

  detailTr.appendChild(detailTd);
  requestBody.appendChild(detailTr);
}

function toggleSelect(index) {
  if (selectedIds.has(index)) {
    selectedIds.delete(index);
  } else {
    selectedIds.add(index);
  }
  renderAll();
}

function toggleExpand(index) {
  if (expandedIds.has(index)) {
    expandedIds.delete(index);
  } else {
    expandedIds.add(index);
  }
  renderAll();
}

function updateStatus() {
  const total = requests.length;
  const visibleRows = requestBody.querySelectorAll(".request-row");
  const visible = visibleRows.length;
  statusLeft.textContent = filter
    ? `${visible}/${total} requêtes`
    : `${total} requêtes`;

  // Count unique sources for selected requests
  const allSources = new Set();
  for (const id of selectedIds) {
    for (const url of extractSourceUrls(requests[id]?._initiator)) {
      allSources.add(url);
    }
  }

  downloadBtn.disabled = selectedIds.size === 0;
  downloadBtn.textContent = `ZIP (${selectedIds.size})`;
  statusRight.textContent = selectedIds.size
    ? `${selectedIds.size} sélectionnées — ${allSources.size} sources`
    : "";

  // Update header "select all" checkbox state based on visible rows
  const visibleIndices = [...visibleRows].map((r) => parseInt(r.dataset.index));
  const selectedVisibleCount = visibleIndices.filter((i) => selectedIds.has(i)).length;
  if (visibleIndices.length === 0 || selectedVisibleCount === 0) {
    selectAllCheckbox.checked = false;
    selectAllCheckbox.indeterminate = false;
  } else if (selectedVisibleCount === visibleIndices.length) {
    selectAllCheckbox.checked = true;
    selectAllCheckbox.indeterminate = false;
  } else {
    selectAllCheckbox.checked = false;
    selectAllCheckbox.indeterminate = true;
  }
}

// --- Source map extraction ---

function extractSourceMapUrl(source, baseUrl) {
  const match = source.match(/\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/m);
  if (!match) return null;
  const raw = match[1];
  if (raw.startsWith("data:")) return null;
  try { return new URL(raw, baseUrl).href; }
  catch { return null; }
}

// --- ZIP download ---

async function downloadZip() {
  if (selectedIds.size === 0) return;

  const zip = new JSZip();

  // Collect all unique source URLs
  const allSourceUrls = new Set();
  const selectedEntries = [];

  const entriesToProcess = [];
  for (const id of selectedIds) {
    const entry = requests[id];
    if (!entry) continue;
    entriesToProcess.push(entry);
    for (const url of extractSourceUrls(entry._initiator)) {
      allSourceUrls.add(url);
    }
  }

  // Fetch response bodies via HAR getContent()
  showProgress("Récupération des réponses...");
  for (const entry of entriesToProcess) {
    const responseBody = await new Promise((resolve) => {
      if (typeof entry.getContent === "function") {
        entry.getContent((content, encoding) => resolve({ content, encoding }));
      } else {
        resolve({ content: null, encoding: null });
      }
    });

    // Try to parse JSON payloads for readability
    let requestPayload = entry.request.postData?.text ?? null;
    try { if (requestPayload) requestPayload = JSON.parse(requestPayload); } catch {}

    let responseContent = responseBody.content;
    try { if (responseContent) responseContent = JSON.parse(responseContent); } catch {}

    const manifestEntry = {
      method: entry.request.method,
      url: entry.request.url,
      startedDateTime: entry.startedDateTime ?? null,
      time: entry.time ?? null,
      timings: entry.timings ?? null,
      request: {
        headers: entry.request.headers,
        queryString: entry.request.queryString,
        payload: requestPayload,
        mimeType: entry.request.postData?.mimeType ?? null,
      },
      response: {
        status: entry.response.status,
        statusText: entry.response.statusText,
        headers: entry.response.headers,
        mimeType: entry.response.content?.mimeType ?? null,
        body: responseContent,
        encoding: responseBody.encoding,
      },
      initiatorSources: [...extractSourceUrls(entry._initiator)],
    };
    if (entry._isWebSocket) {
      manifestEntry.frames = entry._wsFrames;
    }
    selectedEntries.push(manifestEntry);
  }

  // Add request manifest
  zip.file("_requests.json", JSON.stringify(selectedEntries, null, 2));

  // Fetch sources
  const urls = [...allSourceUrls];
  const usedNames = new Set();
  let fetched = 0;

  for (const url of urls) {
    showProgress(`Téléchargement ${++fetched}/${urls.length}: ${url.split("/").pop()}`);
    try {
      const resp = await fetch(url);
      const text = await resp.text();

      let filename = url.split("/").pop()?.split("?")[0] || "index.js";
      if (usedNames.has(filename)) {
        const parts = url.split("/");
        const prefix = parts[parts.length - 2] || "dup";
        filename = `${prefix}_${filename}`;
      }
      usedNames.add(filename);

      // Beautify JS before adding to ZIP
      let beautified = text;
      if (filename.endsWith(".js") || filename.endsWith(".mjs")) {
        try {
          beautified = js_beautify(text, { indent_size: 2, space_in_empty_paren: true });
        } catch (e) {
          console.warn(`Beautify failed for ${filename}, using raw source`, e);
        }
      }
      zip.file(filename, beautified);

      // Also grab source map if available (from original text, not beautified)
      const mapUrl = extractSourceMapUrl(text, url);
      if (mapUrl) {
        try {
          const mapResp = await fetch(mapUrl);
          if (mapResp.ok) {
            const mapText = await mapResp.text();
            zip.file(`${filename}.map`, mapText);
          }
        } catch { /* source map not available, skip */ }
      }
    } catch (e) {
      console.warn(`Failed to fetch ${url}:`, e);
    }
  }

  // Generate and download
  showProgress("Génération du ZIP...");
  const blob = await zip.generateAsync({ type: "blob" });

  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);

  // Name the zip after the hostname of the first selected request
  let zipName = "sources";
  try {
    const firstUrl = selectedEntries[0]?.url;
    if (firstUrl) zipName = new URL(firstUrl).hostname.replace(/\./g, "_");
  } catch {}
  a.download = `${zipName}_sources.zip`;

  a.click();
  URL.revokeObjectURL(a.href);

  showProgress(`${fetched} sources téléchargées.`);
  setTimeout(() => hideProgress(), 3000);
}

function showProgress(msg) {
  progress.textContent = msg;
  progress.classList.add("active");
}

function hideProgress() {
  progress.classList.remove("active");
}

// --- Event listeners ---

filterInput.addEventListener("input", (e) => {
  filter = e.target.value.toLowerCase();
  renderAll();
});

clearBtn.addEventListener("click", () => {
  requests.length = 0;
  selectedIds.clear();
  expandedIds.clear();
  wsConnections.clear();
  renderAll();
});

function setSelectionForVisible(shouldSelect) {
  const visibleRows = requestBody.querySelectorAll(".request-row");
  const visibleIndices = [...visibleRows].map((r) => parseInt(r.dataset.index));
  for (const i of visibleIndices) {
    if (shouldSelect) selectedIds.add(i);
    else selectedIds.delete(i);
  }
  renderAll();
}

selectAllBtn.addEventListener("click", () => {
  const visibleRows = requestBody.querySelectorAll(".request-row");
  const visibleIndices = [...visibleRows].map((r) => parseInt(r.dataset.index));
  const allSelected = visibleIndices.length > 0 && visibleIndices.every((i) => selectedIds.has(i));
  setSelectionForVisible(!allSelected);
});

selectAllCheckbox.addEventListener("change", () => {
  setSelectionForVisible(selectAllCheckbox.checked);
});

recordingDot.addEventListener("click", () => {
  recording = !recording;
  recordingDot.classList.toggle("stopped", !recording);
  recordingDot.title = recording
    ? "Enregistrement actif — cliquer pour suspendre"
    : "Enregistrement suspendu — cliquer pour reprendre";
});

downloadBtn.addEventListener("click", downloadZip);

// --- Capture requests ---

chrome.devtools.network.onRequestFinished.addListener((request) => {
  if (!recording) return;
  requests.push(request);
  if (matchesFilter(request)) {
    renderRequest(request, requests.length - 1);
    updateStatus();
  }
});

// Load existing HAR entries
chrome.devtools.network.getHAR((harLog) => {
  for (const entry of harLog.entries) {
    requests.push(entry);
  }
  renderAll();
});

// --- WebSocket capture via content script polling ---

function parseStackString(stackStr) {
  const callFrames = [];
  const lines = stackStr.split("\n").slice(1);
  for (const line of lines) {
    const match = line.match(/at\s+(.+?)\s+\((.+?):(\d+):(\d+)\)/) ||
                  line.match(/at\s+(.+?):(\d+):(\d+)/);
    if (match) {
      if (match.length === 5) {
        callFrames.push({
          functionName: match[1],
          url: match[2],
          lineNumber: parseInt(match[3]) - 1,
          columnNumber: parseInt(match[4]) - 1,
        });
      } else {
        callFrames.push({
          functionName: "",
          url: match[1],
          lineNumber: parseInt(match[2]) - 1,
          columnNumber: parseInt(match[3]) - 1,
        });
      }
    }
  }
  return { callFrames };
}

function handleWsEvent(evt) {
  if (!recording) return;
  if (evt.type === "created") {
    const entry = {
      _isWebSocket: true,
      _wsFrames: [],
      _initiator: evt.stack ? { type: "script", stack: parseStackString(evt.stack) } : null,
      request: {
        method: "WS",
        url: evt.url,
        headers: [],
        queryString: [],
        postData: null,
      },
      response: {
        status: 101,
        statusText: "WebSocket",
        headers: [],
        content: { mimeType: "" },
      },
      getContent: (cb) => cb(null, null),
    };
    const index = requests.length;
    requests.push(entry);
    wsConnections.set(evt.id, index);
    if (matchesFilter(entry)) {
      renderRequest(entry, index);
      updateStatus();
    }
  }

  if (evt.type === "sent" || evt.type === "received") {
    const index = wsConnections.get(evt.id);
    if (index !== undefined) {
      requests[index]._wsFrames.push({
        direction: evt.type,
        data: evt.data,
        time: Date.now(),
      });
      renderAll();
    }
  }

  if (evt.type === "closed") {
    const index = wsConnections.get(evt.id);
    if (index !== undefined) {
      requests[index]._wsClosed = true;
    }
  }
}

setInterval(() => {
  chrome.devtools.inspectedWindow.eval(
    `(function() {
      var events = window.__extractor_ws_events || [];
      window.__extractor_ws_events = [];
      return JSON.stringify(events.slice(0, 50));
    })()`,
    (result, exceptionInfo) => {
      if (exceptionInfo || !result || result === "[]") return;
      try {
        const events = JSON.parse(result);
        for (const evt of events) handleWsEvent(evt);
      } catch {}
    }
  );
}, 500);

// Initial render
updateStatus();
