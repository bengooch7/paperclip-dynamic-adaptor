import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginApiRequestInput } from "@paperclipai/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { seatLadderManifest } from "./manifest.js";
import { handleSeatsApiRequest, validatePluginConfigShape } from "./seats-api.js";
import { seatConfigPath } from "../../src/router/inference-state.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seats-api-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeReq(overrides: Partial<PluginApiRequestInput>): PluginApiRequestInput {
  return {
    routeKey: "seats.list",
    method: "GET",
    path: "/seats",
    params: {},
    query: {},
    body: null,
    actor: {
      actorType: "user",
      actorId: "editor-1",
      userId: "editor-1",
      agentId: null,
      runId: null,
    },
    companyId: "company-1",
    headers: {},
    ...overrides,
  };
}

describe("seats-api and manifest config schema", () => {
  it("rejects stateDir in both instanceConfigSchema and worker config validation", async () => {
    const schema = seatLadderManifest.instanceConfigSchema as Record<string, unknown>;
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys((schema.properties as Record<string, unknown>) ?? {})).toEqual(["editorUserIds"]);

    const res = validatePluginConfigShape({
      editorUserIds: ["editor-1"],
      stateDir: "/tmp/evil",
    });
    expect(res.ok).toBe(false);
    expect(res.errors?.[0]).toContain("stateDir");
  });

  it("refuses writes when editorUserIds is empty, actor is non-editor user, or actor is agent", async () => {
    const dir = makeTempDir();

    const emptyAllowlist = await handleSeatsApiRequest(
      makeReq({
        routeKey: "seats.patch",
        method: "PATCH",
        path: "/seats/host-a",
        params: { hostId: "host-a" },
        body: { seats: 4, expectRevision: 0 },
      }),
      { stateDir: dir, getConfig: async () => ({ editorUserIds: [] }) },
    );
    expect(emptyAllowlist.status).toBe(403);

    const nonEditor = await handleSeatsApiRequest(
      makeReq({
        routeKey: "seats.patch",
        method: "PATCH",
        path: "/seats/host-a",
        params: { hostId: "host-a" },
        body: { seats: 4, expectRevision: 0 },
        actor: { actorType: "user", actorId: "viewer-1", userId: "viewer-1", agentId: null, runId: null },
      }),
      { stateDir: dir, getConfig: async () => ({ editorUserIds: ["editor-1"] }) },
    );
    expect(nonEditor.status).toBe(403);

    const agentActor = await handleSeatsApiRequest(
      makeReq({
        routeKey: "seats.patch",
        method: "PATCH",
        path: "/seats/host-a",
        params: { hostId: "host-a" },
        body: { seats: 4, expectRevision: 0 },
        actor: { actorType: "agent", actorId: "agent-1", agentId: "agent-1", userId: null, runId: "run-1" },
      }),
      { stateDir: dir, getConfig: async () => ({ editorUserIds: ["editor-1"] }) },
    );
    expect(agentActor.status).toBe(403);
  });

  it("supports GET, PATCH, and DELETE (query or body, 400 on mismatch, 409 on stale)", async () => {
    const dir = makeTempDir();
    const deps = { stateDir: dir, getConfig: async () => ({ editorUserIds: ["editor-1"] }) };

    const list0 = await handleSeatsApiRequest(makeReq({}), deps);
    expect(list0.status).toBe(200);
    expect((list0.body as { storePath: string; canEdit: boolean }).storePath).toBe(seatConfigPath(dir));
    expect((list0.body as { canEdit: boolean }).canEdit).toBe(true);

    const patch1 = await handleSeatsApiRequest(
      makeReq({
        routeKey: "seats.patch",
        method: "PATCH",
        path: "/seats/host-a",
        params: { hostId: "host-a" },
        body: { seats: 4, expectRevision: 0 },
      }),
      deps,
    );
    expect(patch1.status).toBe(200);
    expect((patch1.body as { config: { revision: number } }).config.revision).toBe(1);

    const stale = await handleSeatsApiRequest(
      makeReq({
        routeKey: "seats.patch",
        method: "PATCH",
        path: "/seats/host-a",
        params: { hostId: "host-a" },
        body: { seats: 5, expectRevision: 0 },
      }),
      deps,
    );
    expect(stale.status).toBe(409);

    const badDeleteMismatch = await handleSeatsApiRequest(
      makeReq({
        routeKey: "seats.delete",
        method: "DELETE",
        path: "/seats/host-a",
        params: { hostId: "host-a" },
        query: { expectRevision: "1" },
        body: { expectRevision: 2 },
      }),
      deps,
    );
    expect(badDeleteMismatch.status).toBe(400);

    const delQuery = await handleSeatsApiRequest(
      makeReq({
        routeKey: "seats.delete",
        method: "DELETE",
        path: "/seats/host-a",
        params: { hostId: "host-a" },
        query: { expectRevision: "1" },
        body: null,
      }),
      deps,
    );
    expect(delQuery.status).toBe(200);
    expect((delQuery.body as { config: { revision: number; hosts: Record<string, unknown> } }).config.revision).toBe(2);
    expect((delQuery.body as { config: { hosts: Record<string, unknown> } }).config.hosts).toEqual({});

    const patch2 = await handleSeatsApiRequest(
      makeReq({
        routeKey: "seats.patch",
        method: "PATCH",
        path: "/seats/host-b",
        params: { hostId: "host-b" },
        body: { seats: 5, expectRevision: 2 },
      }),
      deps,
    );
    expect(patch2.status).toBe(200);

    const delBody = await handleSeatsApiRequest(
      makeReq({
        routeKey: "seats.delete",
        method: "DELETE",
        path: "/seats/host-b",
        params: { hostId: "host-b" },
        query: {},
        body: { expectRevision: 3 },
      }),
      deps,
    );
    expect(delBody.status).toBe(200);
    expect((delBody.body as { config: { revision: number } }).config.revision).toBe(4);
  });

  it("reports invalid store error on GET and refuses writes without overwriting", async () => {
    const dir = makeTempDir();
    const target = seatConfigPath(dir);
    fs.writeFileSync(target, "{invalid-json", "utf8");
    const deps = { stateDir: dir, getConfig: async () => ({ editorUserIds: ["editor-1"] }) };

    const listBad = await handleSeatsApiRequest(makeReq({}), deps);
    expect(listBad.status).toBe(200);
    expect((listBad.body as { ok: boolean; config: unknown }).ok).toBe(false);
    expect((listBad.body as { config: unknown }).config).toBeNull();

    const writeBad = await handleSeatsApiRequest(
      makeReq({
        routeKey: "seats.patch",
        method: "PATCH",
        path: "/seats/host-a",
        params: { hostId: "host-a" },
        body: { seats: 4, expectRevision: 0 },
      }),
      deps,
    );
    expect(writeBad.status).toBe(422);
    expect(fs.readFileSync(target, "utf8")).toBe("{invalid-json");
  });
});
