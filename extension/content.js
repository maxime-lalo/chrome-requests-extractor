(function () {
  if (window.__extractor_ws_hooked) return;
  window.__extractor_ws_hooked = true;
  window.__extractor_ws_events = [];

  const OrigWebSocket = window.WebSocket;
  let wsId = 0;

  window.WebSocket = function (url, protocols) {
    const id = ++wsId;
    const ws = protocols
      ? new OrigWebSocket(url, protocols)
      : new OrigWebSocket(url);
    const stack = new Error().stack || "";

    window.__extractor_ws_events.push({ type: "created", id, url, stack });

    ws.addEventListener("message", (e) => {
      const data = typeof e.data === "string" ? e.data : "[binary]";
      window.__extractor_ws_events.push({
        type: "received",
        id,
        data: data.slice(0, 5000),
      });
    });

    const origSend = ws.send.bind(ws);
    ws.send = function (data) {
      const payload = typeof data === "string" ? data : "[binary]";
      window.__extractor_ws_events.push({
        type: "sent",
        id,
        data: payload.slice(0, 5000),
      });
      return origSend(data);
    };

    ws.addEventListener("close", () => {
      window.__extractor_ws_events.push({ type: "closed", id });
    });

    return ws;
  };

  window.WebSocket.prototype = OrigWebSocket.prototype;
  Object.defineProperty(window.WebSocket, "CONNECTING", {
    value: OrigWebSocket.CONNECTING,
  });
  Object.defineProperty(window.WebSocket, "OPEN", {
    value: OrigWebSocket.OPEN,
  });
  Object.defineProperty(window.WebSocket, "CLOSING", {
    value: OrigWebSocket.CLOSING,
  });
  Object.defineProperty(window.WebSocket, "CLOSED", {
    value: OrigWebSocket.CLOSED,
  });
})();
