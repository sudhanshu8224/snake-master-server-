const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline/promises");
const { stdin, stdout } = require("node:process");

async function main() {
  const configPath = path.join(__dirname, ".env");
  const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    const password = await rl.question("Choose an admin password (at least 16 characters): ");
    if (password.length < 16) {
      throw new Error("Password must contain at least 16 characters. Run setup again and choose a longer password.");
    }
    const otherSettings = existing
      .split(/\r?\n/)
      .filter((line) => !/^\s*ADMIN_PASSWORD\s*=/.test(line))
      .filter((line) => line.length > 0);
    otherSettings.push(`ADMIN_PASSWORD=${JSON.stringify(password)}`);
    fs.writeFileSync(configPath, `${otherSettings.join("\n")}\n`, { mode: 0o600 });
    console.log("Admin password saved in the private local .env file.");
  } finally {
    rl.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
