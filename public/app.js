const page = document.body.dataset.page;
const request = async (url, options = {}) => {
  const response = await fetch(url, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const body = await response.json();
  if (!response.ok) {
    const error = new Error(body.error || `Request failed (${response.status}).`);
    error.status = response.status;
    error.body = body;
    throw error;
  }
  return body;
};

function setStatus(element, message, kind = "") {
  element.textContent = message;
  element.className = `status ${kind}`.trim();
}

function startViewer() {
  const form = document.getElementById("pair-form");
  const codeInput = document.getElementById("pair-code");
  const passwordWrap = document.getElementById("access-password-wrap");
  const passwordInput = document.getElementById("access-password");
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

  function connectViewer(pairMessage) {
    if (socket) socket.close();
    canvas.style.display = "none";
    placeholder.hidden = false;
    placeholder.textContent = "Connecting to the selected device…";
    badge.textContent = "Connecting";
    badge.classList.remove("live");
    setStatus(status, "Connecting to Snake Master…");
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    socket = new WebSocket(`${scheme}//${location.host}/ws`);
    socket.binaryType = "blob";
    socket.addEventListener("open", () => socket.send(JSON.stringify(pairMessage)));
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") {
        latestFrame = event.data;
        drawLatest();
        return;
      }
      const message = JSON.parse(event.data);
      if (message.type === "paired") {
        title.textContent = `Live screen · ${message.deviceName}`;
        setStatus(status, "Connected. Waiting for the screen owner to share.", "success");
        badge.textContent = "Waiting for screen";
      } else if (message.type === "error") {
        setStatus(status, message.message, "error");
        badge.textContent = "Unavailable";
      } else if (message.type === "sharing_stopped") {
        canvas.style.display = "none";
        placeholder.hidden = false;
        placeholder.textContent = "Screen sharing has stopped.";
        badge.textContent = "Stopped";
        badge.classList.remove("live");
        setStatus(status, "The screen owner stopped sharing.");
      }
    });
    socket.addEventListener("close", () => {
      if (socket.readyState !== WebSocket.CLOSED) return;
      badge.classList.remove("live");
      if (badge.textContent !== "Unavailable" && badge.textContent !== "Stopped") badge.textContent = "Offline";
    });
    socket.addEventListener("error", () => setStatus(status, "Connection failed. Check the service and network.", "error"));
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const code = codeInput.value.trim();
    if (/^\d{6}$/.test(code)) {
      passwordWrap.hidden = true;
      passwordInput.value = "";
      connectViewer({ type: "viewer_pair", code });
      return;
    }
    if (!/^\d{9}$/.test(code)) {
      setStatus(status, "Enter a 9-digit permanent address or a 6-digit one-time code.", "error");
      return;
    }
    try {
      setStatus(status, "Checking the permanent address…");
      const result = await request("/api/viewer/authorize-address", {
        method: "POST",
        body: JSON.stringify({
          permanentAddressCode: code,
          accessPassword: passwordWrap.hidden ? undefined : passwordInput.value,
        }),
      });
      passwordWrap.hidden = true;
      passwordInput.value = "";
      connectViewer({ type: "viewer_pair_address", token: result.token });
    } catch (error) {
      if (error.body?.passwordRequired) {
        passwordWrap.hidden = false;
        passwordInput.focus();
        setStatus(status, "Enter this device's access password to continue.");
      } else {
        setStatus(status, error.message, "error");
      }
    }
  });
}

function startComputerSharing() {
  const startButton = document.getElementById("start-share");
  const stopButton = document.getElementById("stop-share");
  const addressDisplay = document.getElementById("permanent-address-code");
  const accessForm = document.getElementById("share-access-settings-form");
  const accessPasswordInput = document.getElementById("share-access-password");
  const accessStatus = document.getElementById("share-access-status");
  const status = document.getElementById("sender-status");
  const codeWrap = document.getElementById("sender-code-wrap");
  const codeDisplay = document.getElementById("sender-code");
  const preview = document.getElementById("sender-preview");
  const frameCanvas = document.createElement("canvas");
  const frameContext = frameCanvas.getContext("2d", { alpha: false });
  let stream;
  let socket;
  let frameTimer;
  let heartbeatTimer;
  let encodingFrame = false;
  let stopping = false;
  let started = false;
  let registered = false;
  let viewerConnected = false;
  let pendingAccessPassword;
  let pendingAccessPasswordUpdate = false;

  function getIdentity() {
    let deviceId = localStorage.getItem("snake-master-computer-id");
    let secret = localStorage.getItem("snake-master-computer-secret");
    let permanentAddressCode = localStorage.getItem("snake-master-computer-address");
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
    if (!/^\d{9}$/.test(permanentAddressCode || "")) {
      let value;
      do {
        const bytes = crypto.getRandomValues(new Uint8Array(4));
        value = bytes[0] * 0x1000000 + (bytes[1] << 16) + (bytes[2] << 8) + bytes[3];
      } while (value >= 4_000_000_000);
      permanentAddressCode = String(value % 1_000_000_000).padStart(9, "0");
      localStorage.setItem("snake-master-computer-address", permanentAddressCode);
    }
    return { deviceId, secret, permanentAddressCode };
  }

  const identity = getIdentity();
  addressDisplay.textContent = identity.permanentAddressCode;

  accessForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const password = accessPasswordInput.value;
    if (password && (password.length < 8 || password.length > 128)) {
      setStatus(accessStatus, "Use a password of 8 to 128 characters.", "error");
      return;
    }
    pendingAccessPassword = password || null;
    pendingAccessPasswordUpdate = true;
    accessPasswordInput.value = "";
    if (registered && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({
        type: "access_settings",
        permanentAddressCode: identity.permanentAddressCode,
        accessPassword: pendingAccessPassword,
      }));
      setStatus(accessStatus, "Saving access password…");
    } else {
      setStatus(accessStatus, "Password will sync when this screen connects.", "success");
    }
  });

  function captureFrame() {
    if (!viewerConnected || !stream || !socket || socket.readyState !== WebSocket.OPEN ||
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

  function stopComputerSharing(message, isError = false, keepConnection = false) {
    if (stopping) return;
    stopping = true;
    started = false;
    viewerConnected = false;
    clearInterval(frameTimer);
    frameTimer = undefined;
    if (!keepConnection) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "sharing_stopped" }));
      if (!keepConnection) socket.close(1000, "Screen sharing stopped");
    } else if (!keepConnection && socket?.readyState === WebSocket.CONNECTING) {
      socket.close();
    }
    if (!keepConnection) {
      socket = null;
      registered = false;
    }
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
    }
    stream = null;
    preview.srcObject = null;
    preview.hidden = true;
    startButton.disabled = false;
    stopButton.hidden = true;
    if (!keepConnection) {
      codeWrap.hidden = true;
      codeDisplay.textContent = "";
    }
    setStatus(status, message, isError ? "error" : "");
    stopping = false;
  }

  function activateCapture() {
    started = true;
    startButton.disabled = true;
    stopButton.hidden = false;
    preview.hidden = false;
    setStatus(status, "Screen is ready. Enter the code on the viewer device to watch.", "success");
    frameTimer = setInterval(captureFrame, 250);
  }

  startButton.addEventListener("click", async () => {
    if (!window.isSecureContext || !navigator.mediaDevices?.getDisplayMedia) {
      setStatus(status, "This browser cannot capture a screen here. Open this page over HTTPS in a recent Chrome, Edge, or Firefox browser.", "error");
      return;
    }
    if (started) return;

    startButton.disabled = true;
    setStatus(status, "Choose “Entire Screen” in the browser prompt…");
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 4, max: 5 } },
        audio: false,
        monitorTypeSurfaces: "include",
        preferCurrentTab: false,
        selfBrowserSurface: "exclude",
      });
      const track = stream.getVideoTracks()[0];
      if (!track || track.getSettings().displaySurface !== "monitor") {
        stopComputerSharing("Only an entire monitor screen can be shared. Select “Entire Screen” and try again.", true);
        return;
      }
      preview.srcObject = stream;
      await preview.play();
      track.addEventListener("ended", () => {
        stopComputerSharing("Screen sharing stopped in the browser.");
      }, { once: true });
      if (registered && socket?.readyState === WebSocket.OPEN) {
        activateCapture();
        return;
      }
      const { deviceId, secret, permanentAddressCode } = identity;
      const scheme = location.protocol === "https:" ? "wss:" : "ws:";
      const currentSocket = new WebSocket(`${scheme}//${location.host}/ws`);
      let connectionHeartbeat;
      socket = currentSocket;
      currentSocket.binaryType = "blob";
      currentSocket.addEventListener("open", () => {
        currentSocket.send(JSON.stringify({
          type: "screen_register",
          deviceId,
          secret,
          name: "Laptop screen",
          permanentAddressCode,
          ...(pendingAccessPasswordUpdate ? { accessPassword: pendingAccessPassword } : {}),
        }));
        connectionHeartbeat = setInterval(() => {
          if (currentSocket.readyState === WebSocket.OPEN) {
            currentSocket.send(JSON.stringify({ type: "ping" }));
          }
        }, 60_000);
        heartbeatTimer = connectionHeartbeat;
      });
      currentSocket.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        const message = JSON.parse(event.data);
        if (message.type === "registered") {
          if (!/^\d{6}$/.test(message.pairingCode)) {
            stopComputerSharing("The server did not issue a valid pairing code.", true);
            return;
          }
          registered = true;
          if (/^\d{9}$/.test(message.permanentAddressCode || "")) {
            localStorage.setItem("snake-master-computer-address", message.permanentAddressCode);
            addressDisplay.textContent = message.permanentAddressCode;
          }
          setStatus(
            accessStatus,
            message.accessPasswordSet ? "Access password is set." : "No access password is set."
          );
          if (pendingAccessPasswordUpdate) {
            pendingAccessPassword = undefined;
            pendingAccessPasswordUpdate = false;
            setStatus(
              accessStatus,
              message.accessPasswordSet ? "Access password is set." : "No access password is set.",
              "success"
            );
          }
          viewerConnected = false;
          codeDisplay.textContent = message.pairingCode;
          codeWrap.hidden = false;
          activateCapture();
        } else if (message.type === "pairing_code") {
          viewerConnected = false;
          codeDisplay.textContent = message.code;
          setStatus(status, "A new pairing code is ready.", "success");
        } else if (message.type === "viewer_connected") {
          viewerConnected = true;
          setStatus(status, "Viewer connected. Your entire screen is being shared.", "success");
        } else if (message.type === "admin_stop_sharing") {
          viewerConnected = false;
          stopComputerSharing("Screen sharing was stopped by the administrator.", false, true);
        } else if (message.type === "error") {
          stopComputerSharing(message.message, true);
        } else if (message.type === "access_settings_updated") {
          if (!message.success) {
            setStatus(accessStatus, message.message, "error");
            return;
          }
          pendingAccessPassword = undefined;
          pendingAccessPasswordUpdate = false;
          setStatus(
            accessStatus,
            message.accessPasswordSet ? "Access password saved." : "Access password removed.",
            "success"
          );
        }
      });
      currentSocket.addEventListener("close", (event) => {
        clearInterval(connectionHeartbeat);
        if (heartbeatTimer === connectionHeartbeat) heartbeatTimer = undefined;
        if (socket === currentSocket && !stopping && (started || !registered)) {
          stopComputerSharing(
            event.code === 1008
              ? "The server rejected this screen-sharing session. Check admin device restrictions."
              : "The server connection ended before a pairing code was ready. Try again.",
            true
          );
        }
      });
      currentSocket.addEventListener("error", () => {
        setStatus(status, "Could not connect to the screen-sharing server.", "error");
      });
      startButton.disabled = true;
      setStatus(status, "Screen approved. Connecting to get a pairing code…");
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
        const isSharingOn = Boolean(
          device.sharingActive ??
          device.sharing_active ??
          device.screenSharingActive ??
          device.screen_sharing_active
        );
        const cells = [
          device.name,
          device.type,
          device.countryCode || "Unknown",
          new Date(device.createdAt).toLocaleString(),
          new Date(device.lastSeenAt).toLocaleString(),
          device.blocked ? "Blocked" : (device.online ? "Online" : "Offline"),
          isSharingOn ? "SCREEN SHARING ON" : "SCREEN SHARING OFF",
          device.pairingCode || "—",
          device.permanentAddressCode || "—",
          device.accessPasswordSet ? "Set" : "Not set",
        ];
        for (let i = 0; i < cells.length; i++) {
          const value = cells[i];
          const cell = document.createElement("td");
          cell.textContent = value;
          if (i === 6) {
            cell.className = isSharingOn ? "badge badge-on" : "badge badge-off";
          } else if (value === device.pairingCode && device.pairingCode) {
            cell.className = "code-cell";
          }
          row.append(cell);
        }
        const actionCell = document.createElement("td");
        actionCell.className = "action-controls";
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
          if (device.type === "Android") {
            const requestSharingButton = document.createElement("button");
            requestSharingButton.type = "button";
            requestSharingButton.className = "secondary-button";
            requestSharingButton.textContent = "Request sharing";
            requestSharingButton.addEventListener("click", async () => {
              requestSharingButton.disabled = true;
              try {
                await request(`/api/admin/devices/${encodeURIComponent(device.id)}/request-sharing`, {
                  method: "POST",
                  body: "{}",
                });
                setStatus(status, "Request sent. The phone owner must approve screen sharing.", "success");
              } catch (error) {
                setStatus(status, error.message, "error");
              } finally {
                requestSharingButton.disabled = false;
              }
            });
            actionCell.append(requestSharingButton);
          }
          const stopButton = document.createElement("button");
          stopButton.type = "button";
          stopButton.className = "danger-button";
          stopButton.textContent = "Stop sharing";
          stopButton.addEventListener("click", async () => {
            try {
              await request(`/api/admin/devices/${encodeURIComponent(device.id)}/stop-sharing`, {
                method: "POST",
                body: "{}",
              });
              await refresh();
              setStatus(status, "Sharing stopped for this device.", "success");
            } catch (error) {
              setStatus(status, error.message, "error");
            }
          });
          actionCell.append(stopButton);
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
        cell.colSpan = 11;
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
if (page === "share") startComputerSharing();
if (page === "admin") startAdmin();
