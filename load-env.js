const fs = require("node:fs");
const path = require("node:path");

function loadEnvFile(filePath = path.join(__dirname, ".env"), environment = process.env) {
  if (!fs.existsSync(filePath)) return;
  const contents = fs.readFileSync(filePath, "utf8");
  for (const [index, rawLine] of contents.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) throw new Error(`Invalid .env entry on line ${index + 1}.`);
    const key = match[1];
    if (environment[key] !== undefined) continue;
    const rawValue = match[2].trim();
    let value = rawValue;
    if (rawValue.startsWith('"')) {
      try {
        value = JSON.parse(rawValue);
      } catch {
        throw new Error(`Invalid quoted value for ${key} on line ${index + 1}.`);
      }
      if (typeof value !== "string") {
        throw new Error(`Environment value for ${key} must be a string.`);
      }
    } else if (rawValue.startsWith("'")) {
      if (!rawValue.endsWith("'") || rawValue.length < 2) {
        throw new Error(`Invalid quoted value for ${key} on line ${index + 1}.`);
      }
      value = rawValue.slice(1, -1);
    }
    environment[key] = value;
  }
}

module.exports = { loadEnvFile };
