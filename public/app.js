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
    placeholder.textContent = "Your phone's screen will appear here after it is connected and sharing is approved.";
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
        setStatus(status, "Connected. The phone owner controls when screen sharing starts.", "success");
        badge.textContent = "Waiting for phone screen";
      } else if (message.type === "error") {
        setStatus(status, message.message, "error");
        badge.textContent = "Unavailable";
      } else if (message.type === "sharing_stopped") {
        canvas.style.display = "none";
        placeholder.hidden = false;
        placeholder.textContent = "Screen sharing has stopped on the phone.";
        badge.textContent = "Stopped";
        badge.classList.remove("live");
        setStatus(status, "The phone owner stopped screen sharing.");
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
        cell.colSpan = 7;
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
if (page === "admin") startAdmin();
