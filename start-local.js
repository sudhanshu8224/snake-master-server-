const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { loadEnvFile } = require("./load-env");

loadEnvFile();

const port = Number(process.env.PORT || 8787);
const healthUrl = `http://127.0.0.1:${port}/api/health`;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function isRunning() {
  try {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(800) });
    return response.ok;
  } catch {
    return false;
  }
}

async function main() {
  if (!process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD.length < 16) {
    throw new Error("Admin password is not configured. Run Configure Snake Master.cmd first.");
  }
  if (await isRunning()) {
    console.log("Snake Master is already running.");
    return;
  }

  const dataDirectory = path.join(__dirname, "data");
  fs.mkdirSync(dataDirectory, { recursive: true });
  const logFd = fs.openSync(path.join(dataDirectory, "server.log"), "a");
  let child;
  try {
    child = spawn(process.execPath, [path.join(__dirname, "server.js")], {
      cwd: __dirname,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
    });
  } finally {
    fs.closeSync(logFd);
  }
  child.unref();

  for (let attempt = 0; attempt < 30; attempt += 1) {
    await delay(400);
    if (await isRunning()) {
      console.log("Snake Master started in the background.");
      return;
    }
  }
  throw new Error(`Snake Master did not start. Check ${path.join(dataDirectory, "server.log")}.`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
