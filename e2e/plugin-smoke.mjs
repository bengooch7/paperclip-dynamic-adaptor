import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startThrowawayPaperclip } from "./throwaway-paperclip.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const args = { paperclipRoot: undefined, screenshotDir: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--paperclip" && argv[i + 1]) {
      args.paperclipRoot = argv[++i];
    } else if (argv[i] === "--screenshot-dir" && argv[i + 1]) {
      args.screenshotDir = argv[++i];
    }
  }
  return args;
}

function loadPlaywright() {
  const req = createRequire(import.meta.url);
  const searchPaths = [
    repoRoot,
    path.join(os.homedir(), ".local", "lib", "node_modules"),
    "/usr/local/lib/node_modules",
    "/usr/lib/node_modules",
  ];
  for (const modName of ["playwright", "playwright-core", "@playwright/test"]) {
    try {
      const resolved = req.resolve(modName, { paths: searchPaths });
      return import(pathToFileURL(resolved).href);
    } catch {
      // try next
    }
  }
  throw new Error("Playwright module not found; install playwright or @playwright/test");
}

function extractCookies(res) {
  if (typeof res.headers.getSetCookie === "function") {
    return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  }
  const single = res.headers.get("set-cookie");
  return single ? single.split(",").map((c) => c.trim().split(";")[0]).join("; ") : "";
}

function mergeCookies(existing, next) {
  const map = new Map();
  for (const src of [existing, next]) {
    for (const part of (src || "").split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function apiReq(baseUrl, cookie, method, reqPath, body) {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      origin: baseUrl,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, ok: res.ok, json, cookie: mergeCookies(cookie, extractCookies(res)) };
}

function prepareIsolatedPluginCopy(tmpDir, stateDir) {
  const srcPluginDir = path.join(repoRoot, "plugin");
  const builtWorker = path.join(srcPluginDir, "dist", "worker.js");
  const builtManifest = path.join(srcPluginDir, "dist", "manifest.js");
  const builtUi = path.join(srcPluginDir, "dist", "ui");
  if (!fs.existsSync(builtWorker) || !fs.existsSync(builtManifest) || !fs.existsSync(builtUi)) {
    throw new Error("Plugin build artifacts missing; run `npm run build:plugin` first");
  }

  const copyDir = path.join(tmpDir, "smoke-plugin");
  const distDir = path.join(copyDir, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  fs.copyFileSync(path.join(srcPluginDir, "package.json"), path.join(copyDir, "package.json"));
  fs.copyFileSync(builtManifest, path.join(distDir, "manifest.js"));
  fs.cpSync(builtUi, path.join(distDir, "ui"), { recursive: true });

  const workerEntryWrapper = [
    `import { pathToFileURL } from "node:url";`,
    `import { runWorker } from ${JSON.stringify(
      pathToFileURL(
        path.join(repoRoot, "node_modules", "@paperclipai", "plugin-sdk", "dist", "index.js"),
      ).href,
    )};`,
    `import { createSeatWorkerPlugin } from ${JSON.stringify(pathToFileURL(builtWorker).href)};`,
    `const plugin = createSeatWorkerPlugin({ stateDir: ${JSON.stringify(stateDir)} });`,
    `export default plugin;`,
    `if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {`,
    `  runWorker(plugin, import.meta.url);`,
    `}`,
    "",
  ].join("\n");
  fs.writeFileSync(path.join(distDir, "worker.js"), workerEntryWrapper, "utf8");
  return copyDir;
}

const args = parseArgs(process.argv.slice(2));
const pw = await loadPlaywright();
const server = await startThrowawayPaperclip({ paperclipRoot: args.paperclipRoot });

let browser = null;
try {
  // 1. Bootstrap User 1 (instance admin + editor)
  const adminEmail = "editor@example.test";
  const adminPassword = "smoke-editor-password-123";
  const signUp1 = await apiReq(server.baseUrl, "", "POST", "/api/auth/sign-up/email", {
    email: adminEmail,
    password: adminPassword,
    name: "Editor User",
  });
  assert.equal(signUp1.status, 200, `User 1 sign-up failed: ${JSON.stringify(signUp1.json)}`);
  const adminCookie = signUp1.cookie;
  const user1Id = signUp1.json?.user?.id;
  assert.ok(user1Id, "Expected user 1 id");

  const acceptBoot = await apiReq(
    server.baseUrl,
    adminCookie,
    "POST",
    `/api/invites/${server.bootstrapToken}/accept`,
    { requestType: "human" },
  );
  assert.equal(acceptBoot.status, 202, `Bootstrap accept failed: ${JSON.stringify(acceptBoot.json)}`);

  // Create company
  const companyRes = await apiReq(server.baseUrl, adminCookie, "POST", "/api/companies", {
    name: "SmokeCo",
    issuePrefix: "SMK",
  });
  assert.equal(companyRes.status, 201, `Create company failed: ${JSON.stringify(companyRes.json)}`);
  const companyId = companyRes.json.id;
  const companyPrefix = companyRes.json.issuePrefix ?? "SMK";

  // 2. Invite & sign up User 2 (non-editor company member)
  const inviteRes = await apiReq(
    server.baseUrl,
    adminCookie,
    "POST",
    `/api/companies/${companyId}/invites`,
    { allowedJoinTypes: "human", humanRole: "operator" },
  );
  assert.equal(inviteRes.status, 201, `Invite failed: ${JSON.stringify(inviteRes.json)}`);
  const inviteToken = inviteRes.json.token;

  const user2SignUp = await apiReq(server.baseUrl, "", "POST", "/api/auth/sign-up/email", {
    email: "viewer@example.test",
    password: "smoke-viewer-password-123",
    name: "NonEditor User",
  });
  assert.equal(user2SignUp.status, 200);
  const nonEditorCookie = user2SignUp.cookie;
  const acceptJoin = await apiReq(
    server.baseUrl,
    nonEditorCookie,
    "POST",
    `/api/invites/${inviteToken}/accept`,
    { requestType: "human" },
  );
  assert.equal(acceptJoin.status, 202, `User 2 join failed: ${JSON.stringify(acceptJoin.json)}`);

  // 3. Install & configure isolated plugin copy
  const pluginDir = prepareIsolatedPluginCopy(server.tmpDir, server.stateDir);
  const installRes = await apiReq(server.baseUrl, adminCookie, "POST", "/api/plugins/install", {
    packageName: pluginDir,
    isLocalPath: true,
  });
  assert.equal(installRes.status, 200, `Install failed: ${JSON.stringify(installRes.json)}`);
  assert.equal(installRes.json.status, "ready");
  console.log("PASS: install");

  const badConfigRes = await apiReq(
    server.baseUrl,
    adminCookie,
    "POST",
    "/api/plugins/goochmakes.seat-ladder/config",
    { companyId, configJson: { editorUserIds: [user1Id], stateDir: "/tmp/blocked" } },
  );
  assert.equal(badConfigRes.status, 400, "Config schema must reject stateDir");

  const cfgRes = await apiReq(
    server.baseUrl,
    adminCookie,
    "POST",
    "/api/plugins/goochmakes.seat-ladder/config",
    { companyId, configJson: { editorUserIds: [user1Id] } },
  );
  assert.equal(cfgRes.status, 200, `Config save failed: ${JSON.stringify(cfgRes.json)}`);

  // 4. Auth checks & query-string DELETE API check
  const unauthRes = await apiReq(
    server.baseUrl,
    "",
    "GET",
    `/api/plugins/goochmakes.seat-ladder/api/seats?companyId=${encodeURIComponent(companyId)}`,
  );
  assert.ok(unauthRes.status === 401 || unauthRes.status === 403, `Expected 401/403, got ${unauthRes.status}`);
  console.log("PASS: unauthenticated request is refused");

  const nonEditorWrite = await apiReq(
    server.baseUrl,
    nonEditorCookie,
    "PATCH",
    `/api/plugins/goochmakes.seat-ladder/api/seats/host-a?companyId=${encodeURIComponent(companyId)}`,
    { seats: 4, expectRevision: 0 },
  );
  assert.equal(nonEditorWrite.status, 403, `Expected 403, got ${nonEditorWrite.status}`);
  console.log("PASS: non-editor gets 403");

  const seedPatch = await apiReq(
    server.baseUrl,
    adminCookie,
    "PATCH",
    `/api/plugins/goochmakes.seat-ladder/api/seats/host-b?companyId=${encodeURIComponent(companyId)}`,
    { seats: 5, expectRevision: 0 },
  );
  assert.equal(seedPatch.status, 200);
  const delQuery = await apiReq(
    server.baseUrl,
    adminCookie,
    "DELETE",
    `/api/plugins/goochmakes.seat-ladder/api/seats/host-b?companyId=${encodeURIComponent(companyId)}&expectRevision=1`,
  );
  assert.equal(delQuery.status, 200, `Query-string DELETE failed: ${JSON.stringify(delQuery.json)}`);
  assert.equal(delQuery.json.config.revision, 2);
  assert.equal(delQuery.json.config.hosts["host-b"], undefined);
  console.log("PASS: query-string DELETE");

  // 5. Playwright UI checks + responsive screenshots at 320, 390, 768, 1280 px
  const chromium = pw.chromium ?? pw.default?.chromium;
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  // Sign in cleanly inside browser context so Better Auth session cookie applies to SPA & /api requests
  await page.goto(`${server.baseUrl}/`, { waitUntil: "networkidle" });
  const loginStatus = await page.evaluate(
    async ({ email, password }) => {
      const r = await fetch("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      return r.status;
    },
    { email: adminEmail, password: adminPassword },
  );
  assert.equal(loginStatus, 200, "Browser sign-in failed");

  await page.goto(`${server.baseUrl}/${companyPrefix}/inference`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="seat-store-path"]', { timeout: 15_000 });
  console.log("PASS: page served");

  const expectedStorePath = path.join(server.stateDir, "seat-config.json");
  const shownPath = (await page.locator('[data-testid="seat-store-path"]').textContent())?.trim();
  assert.equal(shownPath, expectedStorePath);
  console.log("PASS: absolute path shown");

  // Editor save writes the file (via Add host two-click confirmation for host-a, then inline row Save)
  await page.locator("#add-host-id").fill("host-a");
  await page.locator("#add-host-seats").fill("4");
  await page.getByRole("button", { name: "Add host" }).click();
  await page.waitForSelector('[data-testid="unknown-host-warning"]', { timeout: 5_000 });
  const diskBeforeConfirm = JSON.parse(fs.readFileSync(expectedStorePath, "utf8"));
  assert.equal(diskBeforeConfirm.hosts["host-a"], undefined);
  await page.getByRole("button", { name: "Confirm add unknown host" }).click();
  await page.waitForFunction(
    () => document.body.textContent?.includes("Saved host-a: 4 seats."),
    null,
    { timeout: 10_000 },
  );
  const hostARow = page.locator('[data-testid="host-row-host-a"]');
  await page.locator("#seats-input-host-a").fill("5");
  await hostARow.getByRole("button", { name: "Save" }).click();
  await page.waitForFunction(
    () => document.body.textContent?.includes("Saved host-a: 5 seats."),
    null,
    { timeout: 10_000 },
  );
  const diskAfterSave = JSON.parse(fs.readFileSync(expectedStorePath, "utf8"));
  assert.equal(diskAfterSave.hosts["host-a"].seats, 5);
  console.log("PASS: editor save writes the file");
  console.log("PASS: unknown host id needs a second click");

  // 409 conflict banner remains visible after automatic reload
  const conflictBump = await apiReq(
    server.baseUrl,
    adminCookie,
    "PATCH",
    `/api/plugins/goochmakes.seat-ladder/api/seats/host-a?companyId=${encodeURIComponent(companyId)}`,
    { seats: 6, expectRevision: diskAfterSave.revision },
  );
  assert.equal(conflictBump.status, 200);
  await page.locator("#seats-input-host-a").fill("7");
  await hostARow.getByRole("button", { name: "Save" }).click();
  await page.waitForFunction(
    () => document.querySelector('[role="alert"]')?.textContent?.includes("Revision conflict (409)"),
    null,
    { timeout: 10_000 },
  );
  await page.waitForTimeout(300);
  const conflictAlert = await page.locator('[role="alert"]').textContent();
  assert.ok(conflictAlert?.includes("Revision conflict (409)"), `Conflict alert missing after reload: ${conflictAlert}`);
  assert.equal(await page.locator("#seats-input-host-a").inputValue(), "6");
  console.log("PASS: 409 conflict message persists across reload");

  // DELETE asks for confirmation before running
  await hostARow.getByRole("button", { name: "Delete" }).click();
  await hostARow.getByRole("button", { name: "Confirm delete" }).waitFor({ timeout: 5_000 });
  const diskBeforeDeleteConfirm = JSON.parse(fs.readFileSync(expectedStorePath, "utf8"));
  assert.equal(diskBeforeDeleteConfirm.hosts["host-a"].seats, 6);
  await hostARow.getByRole("button", { name: "Confirm delete" }).click();
  await page.waitForFunction(
    () => document.body.textContent?.includes("Removed host-a from seat config."),
    null,
    { timeout: 10_000 },
  );
  const diskAfterDelete = JSON.parse(fs.readFileSync(expectedStorePath, "utf8"));
  assert.equal(diskAfterDelete.hosts["host-a"], undefined);
  console.log("PASS: DELETE asks for confirmation");

  // Layout, tap-target, label checks + screenshots at 320, 390, 768, 1280 px
  const screenshotOutDir = args.screenshotDir
    ? path.resolve(args.screenshotDir)
    : path.join(server.tmpDir, "screenshots");
  fs.mkdirSync(screenshotOutDir, { recursive: true });

  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(150);
    const metrics = await page.evaluate(() => {
      const root = document.documentElement;
      const scrollWidth = root.scrollWidth;
      const innerWidth = window.innerWidth;
      const main = document.querySelector("main") ?? document.body;
      const controls = Array.from(main.querySelectorAll("button, input"));
      const measured = controls
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            tag: el.tagName,
            text: (el.textContent || el.id || "").trim(),
            width: Math.round(r.width),
            height: Math.round(r.height),
          };
        })
        .filter((c) => c.width > 0 && c.height > 0);
      const smallControls = measured.filter((c) => c.height < 44);
      const minHeight = measured.reduce((m, c) => Math.min(m, c.height), Infinity);
      const minWidth = measured.reduce((m, c) => Math.min(m, c.width), Infinity);
      const allInputs = Array.from(main.querySelectorAll("input"));
      const unlabeledInputs = allInputs.filter((input) => {
        if (!input.id) return true;
        return !document.querySelector(`label[for="${CSS.escape(input.id)}"]`);
      });
      return {
        scrollWidth,
        innerWidth,
        smallControls,
        minWidth: Number.isFinite(minWidth) ? minWidth : 0,
        minHeight: Number.isFinite(minHeight) ? minHeight : 0,
        totalInputs: allInputs.length,
        unlabeledCount: unlabeledInputs.length,
      };
    });
    assert.ok(
      metrics.scrollWidth <= metrics.innerWidth,
      `Horizontal overflow at ${width}px: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
    );
    assert.deepEqual(
      metrics.smallControls,
      [],
      `Controls below 44px at ${width}px: ${JSON.stringify(metrics.smallControls)}`,
    );
    assert.equal(metrics.unlabeledCount, 0, `Unlabeled inputs found at ${width}px`);

    const shotPath = path.join(screenshotOutDir, `seats-${width}.png`);
    await page.screenshot({ path: shotPath, fullPage: true });
    console.log(
      `PASS: viewport ${width}px clean (scrollWidth=${metrics.scrollWidth} <= innerWidth=${metrics.innerWidth}, minTapTarget=${metrics.minWidth}x${metrics.minHeight}px, labeledInputs=${metrics.totalInputs - metrics.unlabeledCount}/${metrics.totalInputs}, saved=${shotPath})`,
    );
  }
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
  await server.cleanup();
}
