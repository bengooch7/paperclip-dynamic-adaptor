import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const PROD_SERVER_PORT = 3100;
const PROD_POSTGRES_PORT = 54329;
const PROD_STATE_DIR = "/var/lib/paperclip-inference-state";

function normalizeResolved(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function isSameOrChildPath(parentPath, candidatePath) {
  const parent = normalizeResolved(parentPath);
  const candidate = normalizeResolved(candidatePath);
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function assertSafeThrowawayTargets({
  port,
  pgPort,
  homeDir,
  paperclipHome,
  stateDir,
  databaseUrl,
}) {
  if (port === PROD_SERVER_PORT) {
    throw new Error(`Refusing to bind throwaway Paperclip to production port ${PROD_SERVER_PORT}`);
  }
  if (pgPort === PROD_POSTGRES_PORT) {
    throw new Error(`Refusing to bind throwaway Postgres to production port ${PROD_POSTGRES_PORT}`);
  }
  if (isSameOrChildPath(PROD_STATE_DIR, stateDir)) {
    throw new Error(`Refusing to point throwaway stateDir at live directory ${PROD_STATE_DIR}`);
  }
  const forbiddenHomes = [
    path.join(os.homedir(), ".paperclip"),
    "/home/agent/.paperclip",
  ];
  for (const forbidden of forbiddenHomes) {
    if (isSameOrChildPath(forbidden, homeDir) || isSameOrChildPath(forbidden, paperclipHome)) {
      throw new Error(`Refusing HOME/PAPERCLIP_HOME inside ${forbidden}`);
    }
  }
  if (databaseUrl) {
    let parsedPort = "";
    try {
      parsedPort = new URL(databaseUrl).port;
    } catch {
      throw new Error("Invalid DATABASE_URL supplied to throwaway harness");
    }
    if (Number(parsedPort) === PROD_POSTGRES_PORT) {
      throw new Error(`Refusing DATABASE_URL pointing at production port ${PROD_POSTGRES_PORT}`);
    }
  }
}

export async function getFreeLoopbackPort(excludePorts = new Set()) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.on("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : 0;
        srv.close((err) => (err ? reject(err) : resolve(boundPort)));
      });
    });
    if (port && port !== PROD_SERVER_PORT && port !== PROD_POSTGRES_PORT && !excludePorts.has(port)) {
      return port;
    }
  }
  throw new Error("Unable to allocate a safe loopback port");
}

export function resolvePaperclipInstallRoot(explicitDir) {
  if (explicitDir) {
    return path.resolve(explicitDir);
  }
  if (process.env.PAPERCLIP_PACKAGE_ROOT) {
    return path.resolve(process.env.PAPERCLIP_PACKAGE_ROOT);
  }
  const installsRoot = path.join(os.homedir(), ".paperclip", "cli", "installs", "npm");
  if (fs.existsSync(installsRoot)) {
    const versions = fs
      .readdirSync(installsRoot)
      .filter((entry) => /^\d+\.\d+\.\d+/.test(entry))
      .sort()
      .reverse();
    for (const version of versions) {
      const nm = path.join(installsRoot, version, "node_modules");
      if (fs.existsSync(path.join(nm, "@paperclipai", "server", "dist", "index.js"))) {
        return nm;
      }
    }
  }
  throw new Error("Could not locate @paperclipai/server installation; pass --paperclip <node_modules_dir>");
}

export function buildAllowlistedEnv(entries) {
  const clean = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    TZ: process.env.TZ ?? "UTC",
    NODE_ENV: "production",
    ...entries,
  };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("GH_") || key.startsWith("OPENROUTER_") || key.includes("GROK_API_KEY")) {
      delete clean[key];
    }
  }
  return clean;
}

export async function startThrowawayPaperclip(options = {}) {
  const serverNodeModules = resolvePaperclipInstallRoot(options.paperclipRoot);
  const serverEntry = path.join(serverNodeModules, "@paperclipai", "server", "dist", "index.js");
  const cliEntry = path.join(serverNodeModules, "paperclipai", "dist", "index.js");
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`Paperclip server entrypoint not found at ${serverEntry}`);
  }

  const requireFromInstall = createRequire(serverEntry);
  const embeddedPgMod = await import(
    pathToFileURL(requireFromInstall.resolve("embedded-postgres")).href
  );
  const EmbeddedPostgres = embeddedPgMod.default;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-throwaway-"));
  let serverChild = null;
  let pg = null;
  let cleaned = false;

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    if (serverChild && !serverChild.killed) {
      serverChild.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            serverChild?.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 5000);
        serverChild?.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (pg) {
      try {
        await pg.stop();
      } catch {
        // ignore stop error during teardown
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  const onSignal = () => {
    void cleanup().finally(() => process.exit(1));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const port = await getFreeLoopbackPort();
    const pgPort = await getFreeLoopbackPort(new Set([port]));
    const homeDir = path.join(tmpDir, "home");
    const paperclipHome = path.join(tmpDir, "paperclip-home");
    const stateDir = path.join(tmpDir, "inference-state");
    const pgDataDir = path.join(tmpDir, "pgdata");
    const instanceDir = path.join(paperclipHome, "instances", "default");
    const configPath = path.join(instanceDir, "config.json");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(instanceDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const pgPassword = randomBytes(12).toString("hex");
    const databaseUrl = `postgres://paperclip:${pgPassword}@127.0.0.1:${pgPort}/paperclip`;

    assertSafeThrowawayTargets({
      port,
      pgPort,
      homeDir,
      paperclipHome,
      stateDir,
      databaseUrl,
    });

    const cleanPgEnv = buildAllowlistedEnv({
      HOME: homeDir,
      LANG: process.env.LANG ?? "C.UTF-8",
      LC_ALL: process.env.LC_ALL ?? "C.UTF-8",
    });
    const savedEnv = { ...process.env };
    for (const k of Object.keys(process.env)) {
      if (!(k in cleanPgEnv)) delete process.env[k];
    }
    Object.assign(process.env, cleanPgEnv);
    try {
      pg = new EmbeddedPostgres({
        databaseDir: pgDataDir,
        user: "paperclip",
        password: pgPassword,
        port: pgPort,
        persistent: false,
        postgresFlags: ["-c", "listen_addresses=127.0.0.1"],
        onLog: () => {},
        onError: () => {},
      });
      await pg.initialise();
      await pg.start();
      await pg.createDatabase("paperclip");
    } finally {
      for (const k of Object.keys(process.env)) {
        if (!(k in savedEnv)) delete process.env[k];
      }
      Object.assign(process.env, savedEnv);
    }

    const logsDir = path.join(instanceDir, "logs");
    const backupsDir = path.join(instanceDir, "data", "backups");
    const storageDir = path.join(instanceDir, "data", "storage");
    const secretsDir = path.join(instanceDir, "secrets");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(backupsDir, { recursive: true });
    fs.mkdirSync(storageDir, { recursive: true });
    fs.mkdirSync(secretsDir, { recursive: true });

    const fileConfig = {
      $meta: { version: 1, updatedAt: new Date().toISOString(), source: "onboard" },
      server: {
        deploymentMode: "authenticated",
        exposure: "private",
        host: "127.0.0.1",
        port,
        allowedHostnames: ["127.0.0.1", "localhost"],
        serveUi: true,
      },
      database: {
        mode: "postgres",
        connectionString: databaseUrl,
        embeddedPostgresPort: pgPort,
        embeddedPostgresDataDir: pgDataDir,
        backup: {
          enabled: false,
          intervalMinutes: 60,
          retentionDays: 7,
          dir: backupsDir,
        },
      },
      logging: {
        mode: "file",
        logDir: logsDir,
      },
      auth: {
        baseUrlMode: "explicit",
        publicBaseUrl: `http://127.0.0.1:${port}`,
        disableSignUp: false,
      },
      storage: {
        provider: "local_disk",
        localDisk: {
          baseDir: storageDir,
        },
      },
      secrets: {
        provider: "local_encrypted",
        strictMode: false,
        localEncrypted: {
          keyFilePath: path.join(secretsDir, "master.key"),
        },
      },
    };
    fs.writeFileSync(configPath, `${JSON.stringify(fileConfig, null, 2)}\n`, "utf8");

    const childEnv = buildAllowlistedEnv({
      HOME: homeDir,
      PAPERCLIP_HOME: paperclipHome,
      PAPERCLIP_CONFIG: configPath,
      PAPERCLIP_INFERENCE_STATE_DIR: stateDir,
      GROK_PACE_PATH: path.join(stateDir, "grok-pace.json"),
      PAPERCLIP_DEPLOYMENT_MODE: "authenticated",
      PAPERCLIP_DEPLOYMENT_EXPOSURE: "private",
      HOST: "127.0.0.1",
      PORT: String(port),
      DATABASE_URL: databaseUrl,
      BETTER_AUTH_SECRET: randomBytes(24).toString("hex"),
      PAPERCLIP_AGENT_JWT_SECRET: randomBytes(24).toString("hex"),
      PAPERCLIP_UI_DEV_MIDDLEWARE: "false",
    });

    const serverLogPath = path.join(tmpDir, "server.log");
    const logFd = fs.openSync(serverLogPath, "a");
    serverChild = spawn(process.execPath, [serverEntry], {
      cwd: tmpDir,
      env: childEnv,
      stdio: ["ignore", logFd, logFd],
    });
    fs.closeSync(logFd);

    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 60_000;
    let healthy = false;
    while (Date.now() < deadline) {
      if (serverChild.exitCode !== null) {
        const logs = fs.existsSync(serverLogPath) ? fs.readFileSync(serverLogPath, "utf8") : "";
        throw new Error(`Throwaway server exited prematurely (${serverChild.exitCode}):\n${logs.slice(-2000)}`);
      }
      try {
        const res = await fetch(`${baseUrl}/api/health`);
        if (res.ok) {
          healthy = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!healthy) {
      const logs = fs.existsSync(serverLogPath) ? fs.readFileSync(serverLogPath, "utf8") : "";
      throw new Error(`Timed out waiting for throwaway server health:\n${logs.slice(-2000)}`);
    }

    const bootstrapOutput = execFileSync(
      process.execPath,
      [cliEntry, "auth", "bootstrap-ceo", "--config", configPath, "--base-url", baseUrl],
      { env: childEnv, encoding: "utf8" },
    );
    const tokenMatch = /\/invite\/(pcp_bootstrap_[a-f0-9]+)/.exec(bootstrapOutput);
    if (!tokenMatch) {
      throw new Error(`Failed to parse bootstrap invite token from output:\n${bootstrapOutput}`);
    }
    const bootstrapToken = tokenMatch[1];

    return {
      tmpDir,
      homeDir,
      paperclipHome,
      stateDir,
      configPath,
      databaseUrl,
      baseUrl,
      port,
      pgPort,
      bootstrapToken,
      serverNodeModules,
      childEnv,
      async cleanup() {
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
        await cleanup();
      },
    };
  } catch (err) {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await cleanup();
    throw err;
  }
}
