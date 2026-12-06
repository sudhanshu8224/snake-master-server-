const page = document.body.dataset.page;
const request = async (url, options = {}) => {
  const response = await fetch(url, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status}).`);
  return body;
};

function setStatus(element, message, kind = "") {
  element.textContent = message;
  element.className = `status ${kind}`.trim();
}

function startViewer() {
  const form = document.getElementById("pair-form");
  const codeInput = document.getElementById("pair-code");
  const status = document.getElementById("viewer-status");
  const canvas = document.getElementById("screen-canvas");
  const context = canvas.getContext("2d");
  const placeholder = document.getElementById("screen-placeholder");
  const badge = document.getElementById("stream-state");
  const title = document.getElementById("screen-title");
  let socket;
  let latestFrame;
  let drawing = false;

  async function drawLatest() {
    if (drawing) return;
    drawing = true;
    while (latestFrame) {
      const frame = latestFrame;
      latestFrame = null;
      try {
        const bitmap = await createImageBitmap(frame);
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        canvas.style.display = "block";
        placeholder.hidden = true;
        badge.textContent = "Live";
        badge.classList.add("live");
      } catch {
        setStatus(status, "Received a screen frame that could not be decoded.", "error");
      }
    }
    drawing = false;
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const code = codeInput.value.trim();
    if (!/^\d{6}$/.test(code)) {
      setStatus(status, "Enter all six digits.", "error");
      return;
    }
    if (socket) socket.close();
    canvas.style.display = "none";
    placeholder.hidden = false;
    placeholder.textContent = "A phone or laptop screen will appear here after it is connected and sharing is approved.";
    badge.textContent = "Connecting";
    badge.classList.remove("live");
    setStatus(status, "Connecting to Snake Master…");
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    socket = new WebSocket(`${scheme}//${location.host}/ws`);
    socket.binaryType = "blob";
    socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "viewer_pair", code })));
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") {
        latestFrame = event.data;
        drawLatest();
        return;
      }
      const message = JSON.parse(event.data);
      if (message.type === "paired") {
        title.textContent = `Live screen · ${message.deviceName}`;
        setStatus(status, "Connected. The screen owner controls when sharing starts.", "success");
        badge.textContent = "Waiting for screen";
      } else if (message.type === "error") {
        setStatus(status, message.message, "error");
        badge.textContent = "Unavailable";
      } else if (message.type === "sharing_stopped") {
        canvas.style.display = "none";
        placeholder.hidden = false;
        placeholder.textContent = "Screen sharing has stopped on the phone.";
        badge.textContent = "Stopped";
        badge.classList.remove("live");
        setStatus(status, "The screen owner stopped sharing.");
      }
    });
    socket.addEventListener("close", () => {
      if (socket.readyState !== WebSocket.CLOSED) return;
      badge.classList.remove("live");
      if (badge.textContent !== "Unavailable") badge.textContent = "Offline";
    });
    socket.addEventListener("error", () => setStatus(status, "Connection failed. Check the service and network.", "error"));
  });
}

function startComputerSharing() {
  const startButton = document.getElementById("start-share");
  const stopButton = document.getElementById("stop-share");
  const status = document.getElementById("sender-status");
  const codeWrap = document.getElementById("sender-code-wrap");
  const codeDisplay = document.getElementById("sender-code");
  const preview = document.getElementById("sender-preview");
  const frameCanvas = document.createElement("canvas");
  const frameContext = frameCanvas.getContext("2d", { alpha: false });
  let stream;
  let socket;
  let frameTimer;
  let encodingFrame = false;
  let stopping = false;
  let started = false;

  function getIdentity() {
    let deviceId = localStorage.getItem("snake-master-computer-id");
    let secret = localStorage.getItem("snake-master-computer-secret");
    if (!deviceId || !secret) {
      const idBytes = crypto.getRandomValues(new Uint8Array(16));
      idBytes[6] = (idBytes[6] & 0x0f) | 0x40;
      idBytes[8] = (idBytes[8] & 0x3f) | 0x80;
      const idHex = Array.from(idBytes, (value) => value.toString(16).padStart(2, "0")).join("");
      deviceId = crypto.randomUUID
        ? crypto.randomUUID()
        : `${idHex.slice(0, 8)}-${idHex.slice(8, 12)}-${idHex.slice(12, 16)}-${idHex.slice(16, 20)}-${idHex.slice(20)}`;
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      secret = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
      localStorage.setItem("snake-master-computer-id", deviceId);
      localStorage.setItem("snake-master-computer-secret", secret);
    }
    return { deviceId, secret };
  }

  function captureFrame() {
    if (!stream || !socket || socket.readyState !== WebSocket.OPEN ||
        preview.videoWidth === 0 || preview.videoHeight === 0 || encodingFrame ||
        socket.bufferedAmount > 1_000_000) return;
    const scale = Math.min(1, 1280 / Math.max(preview.videoWidth, preview.videoHeight));
    const width = Math.max(1, Math.round(preview.videoWidth * scale));
    const height = Math.max(1, Math.round(preview.videoHeight * scale));
    if (frameCanvas.width !== width || frameCanvas.height !== height) {
      frameCanvas.width = width;
      frameCanvas.height = height;
    }
    frameContext.drawImage(preview, 0, 0, width, height);
    encodingFrame = true;
    frameCanvas.toBlob((frame) => {
      encodingFrame = false;
      if (frame && socket?.readyState === WebSocket.OPEN && socket.bufferedAmount <= 1_000_000) {
        socket.send(frame);
      }
    }, "image/jpeg", 0.58);
  }

  function stopComputerSharing(message, isError = false) {
    if (stopping) return;
    stopping = true;
    started = false;
    clearInterval(frameTimer);
    frameTimer = undefined;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "sharing_stopped" }));
      socket.close(1000, "Screen sharing stopped");
    } else if (socket?.readyState === WebSocket.CONNECTING) {
      socket.close();
    }
    socket = null;
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
    }
    stream = null;
    preview.srcObject = null;
    preview.hidden = true;
    startButton.disabled = false;
    stopButton.hidden = true;
    codeWrap.hidden = true;
    codeDisplay.textContent = "";
    setStatus(status, message, isError ? "error" : "");
    stopping = false;
  }

  startButton.addEventListener("click", async () => {
    if (!window.isSecureContext || !navigator.mediaDevices?.getDisplayMedia) {
      setStatus(status, "This browser cannot capture a screen here. Open this page over HTTPS in a recent Chrome, Edge, or Firefox browser.", "error");
      return;
    }
    if (started) return;

    startButton.disabled = true;
    setStatus(status, "Choose a screen or window in the browser prompt…");
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 4, max: 5 } },
        audio: false,
      });
      preview.srcObject = stream;
      await preview.play();
      const { deviceId, secret } = getIdentity();
      const scheme = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(`${scheme}//${location.host}/ws`);
      socket.binaryType = "blob";
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({
          type: "screen_register",
          deviceId,
          secret,
          name: "Laptop screen",
        }));
      });
      socket.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        const message = JSON.parse(event.data);
        if (message.type === "registered") {
          started = true;
          startButton.disabled = true;
          stopButton.hidden = false;
          preview.hidden = false;
          codeDisplay.textContent = message.pairingCode;
          codeWrap.hidden = false;
          setStatus(status, "Screen sharing is active. Enter the code on the viewer device.", "success");
          frameTimer = setInterval(captureFrame, 250);
        } else if (message.type === "pairing_code") {
          codeDisplay.textContent = message.code;
          setStatus(status, "A new pairing code is ready.", "success");
        } else if (message.type === "viewer_connected") {
          setStatus(status, "Viewer connected. Your selected screen is being shared.", "success");
        } else if (message.type === "error") {
          stopComputerSharing(message.message, true);
        }
      });
      socket.addEventListener("close", (event) => {
        if (started && !stopping) {
          stopComputerSharing(
            event.code === 1008
              ? "The server rejected this screen-sharing session. Check admin device restrictions."
              : "The connection ended. Start sharing again to reconnect.",
            true
          );
        }
      });
      socket.addEventListener("error", () => {
        setStatus(status, "Could not connect to the screen-sharing server.", "error");
      });
      stream.getVideoTracks()[0]?.addEventListener("ended", () => {
        stopComputerSharing("Screen sharing stopped in the browser.");
      }, { once: true });
      startButton.disabled = true;
      started = true;
      setStatus(status, "Screen selected. Connecting securely…");
      stopButton.hidden = false;
      preview.hidden = false;
    } catch (error) {
      const message = error.name === "NotAllowedError"
        ? "Screen capture was cancelled or not permitted."
        : `Could not start screen sharing: ${error.message}`;
      stopComputerSharing(message, true);
    }
  });

  stopButton.addEventListener("click", () => {
    stopComputerSharing("Screen sharing stopped.");
  });
}

function startAdmin() {
  const loginPanel = document.getElementById("login-panel");
  const adminPanel = document.getElementById("admin-panel");
  const loginForm = document.getElementById("login-form");
  const loginStatus = document.getElementById("login-status");
  const status = document.getElementById("admin-status");
  const rows = document.getElementById("device-rows");
  const countryForm = document.getElementById("country-form");
  const countryInput = document.getElementById("blocked-countries");
  let refreshTimer;

  function showAuthenticated(authenticated) {
    loginPanel.hidden = authenticated;
    adminPanel.hidden = !authenticated;
    if (authenticated) {
      refresh();
      refreshTimer = setInterval(refresh, 5000);
    } else if (refreshTimer) {
      clearInterval(refreshTimer);
    }
  }

  async function refresh() {
    try {
      const result = await request("/api/admin/devices");
      countryInput.value = result.blockedCountries.join(", ");
      rows.replaceChildren();
      for (const device of result.devices) {
        const row = document.createElement("tr");
        const cells = [
          device.name,
          device.type,
          device.countryCode || "Unknown",
          new Date(device.createdAt).toLocaleString(),
          new Date(device.lastSeenAt).toLocaleString(),
          device.blocked ? "Blocked" : (device.online ? "Online" : "Offline"),
          device.pairingCode || "—",
        ];
        for (const value of cells) {
          const cell = document.createElement("td");
          cell.textContent = value;
          if (value === device.pairingCode && device.pairingCode) cell.className = "code-cell";
          row.append(cell);
        }
        const actionCell = document.createElement("td");
        if (device.online && !device.blocked) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "secondary-button";
          button.textContent = "New code";
          button.addEventListener("click", async () => {
            try {
              await request(`/api/admin/devices/${encodeURIComponent(device.id)}/pairing-code`, { method: "POST" });
              await refresh();
              setStatus(status, "A fresh pairing code was generated.", "success");
            } catch (error) {
              setStatus(status, error.message, "error");
            }
          });
          actionCell.append(button);
        }
        const blockButton = document.createElement("button");
        blockButton.type = "button";
        blockButton.className = "secondary-button";
        blockButton.textContent = device.blocked ? "Unblock" : "Block device";
        blockButton.addEventListener("click", async () => {
          try {
            await request(`/api/admin/devices/${encodeURIComponent(device.id)}/block`, {
              method: "PUT",
              body: JSON.stringify({ blocked: !device.blocked }),
            });
            await refresh();
            setStatus(status, device.blocked ? "Device unblocked." : "Device blocked.", "success");
          } catch (error) {
            setStatus(status, error.message, "error");
          }
        });
        actionCell.append(blockButton);
        row.append(actionCell);
        rows.append(row);
      }
      if (result.devices.length === 0) {
        const row = document.createElement("tr");
        const cell = document.createElement("td");
        cell.colSpan = 8;
        cell.textContent = "No devices registered yet.";
        row.append(cell);
        rows.append(row);
      }
    } catch (error) {
      if (error.message.includes("Admin login required")) showAuthenticated(false);
      else setStatus(status, error.message, "error");
    }
  }

  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await request("/api/admin/login", {
        method: "POST",
        body: JSON.stringify({ password: document.getElementById("admin-password").value }),
      });
      document.getElementById("admin-password").value = "";
      setStatus(loginStatus, "");
      showAuthenticated(true);
    } catch (error) {
      setStatus(loginStatus, error.message, "error");
    }
  });

  document.getElementById("logout-button").addEventListener("click", async () => {
    try {
      await request("/api/admin/logout", { method: "POST", body: "{}" });
      showAuthenticated(false);
    } catch (error) {
      setStatus(status, error.message, "error");
    }
  });

  countryForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const countries = countryInput.value.split(",").map((value) => value.trim().toUpperCase()).filter(Boolean);
    try {
      const result = await request("/api/admin/blocked-countries", {
        method: "PUT",
        body: JSON.stringify({ countries }),
      });
      setStatus(status, `Saved ${result.blockedCountries.length} blocked country code(s).`, "success");
      await refresh();
    } catch (error) {
      setStatus(status, error.message, "error");
    }
  });

  request("/api/admin/session")
    .then((result) => showAuthenticated(result.authenticated))
    .catch((error) => setStatus(loginStatus, error.message, "error"));
}

if (page === "viewer") startViewer();
if (page === "viewer") startComputerSharing();
if (page === "admin") startAdmin();
