import type { PluginApiRequestInput, PluginApiResponse } from "@paperclipai/plugin-sdk";
import {
  DEFAULT_INFERENCE_STATE_DIR,
  seatConfigPath,
} from "../../src/router/inference-state.js";
import { DEFAULT_SEAT_LADDER } from "../../src/router/local-seat.js";
import {
  HOST_ID_RE,
  MAX_SEATS,
  MIN_SEATS,
  SeatConfigConflictError,
  SeatConfigCorruptError,
  SeatConfigNotFoundError,
  SeatConfigSymlinkError,
  SeatConfigValidationError,
  isValidHostId,
  isValidSeatCount,
  readSeatConfig,
  writeSeatConfig,
} from "../../src/router/seat-config.js";

export const KNOWN_LADDER_HOST_IDS: readonly string[] = Object.freeze(
  Array.from(new Set(DEFAULT_SEAT_LADDER.map((slot) => slot.host))),
);

export interface SeatsApiDeps {
  /** Test-only override; production always uses DEFAULT_INFERENCE_STATE_DIR. */
  stateDir?: string;
  getConfig: (companyId: string) => Promise<Record<string, unknown>>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractEditorUserIds(config: Record<string, unknown> | null | undefined): string[] {
  if (!config || !Array.isArray(config.editorUserIds)) return [];
  return config.editorUserIds.filter(
    (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
  );
}

export function validatePluginConfigShape(config: unknown): {
  ok: boolean;
  errors?: string[];
} {
  if (!isPlainRecord(config)) {
    return { ok: false, errors: ["Plugin config must be an object"] };
  }
  const errors: string[] = [];
  for (const key of Object.keys(config)) {
    if (key !== "editorUserIds") {
      errors.push(`Unsupported config key: ${key}`);
    }
  }
  if ("editorUserIds" in config && config.editorUserIds !== undefined) {
    if (!Array.isArray(config.editorUserIds)) {
      errors.push("editorUserIds must be an array of user id strings");
    } else {
      for (let i = 0; i < config.editorUserIds.length; i += 1) {
        const entry = config.editorUserIds[i];
        if (typeof entry !== "string" || entry.trim().length === 0) {
          errors.push(`editorUserIds[${i}] must be a non-empty string`);
        }
      }
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}

export function getAllowedEditorUserId(
  config: Record<string, unknown> | null | undefined,
  actor: PluginApiRequestInput["actor"],
): string | null {
  if (actor.actorType !== "user") return null;
  if (typeof actor.userId !== "string" || actor.userId.trim().length === 0) return null;
  const editors = extractEditorUserIds(config);
  return editors.includes(actor.userId) ? actor.userId : null;
}

export function canActorEditSeats(
  config: Record<string, unknown> | null | undefined,
  actor: PluginApiRequestInput["actor"],
): boolean {
  return getAllowedEditorUserId(config, actor) !== null;
}

function parseNonNegInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function parseDeleteRevision(
  query: PluginApiRequestInput["query"],
  body: unknown,
): { ok: true; expectRevision: number } | { ok: false; error: string } {
  let hasQuery = false;
  let queryRev: number | null = null;
  if (query && "expectRevision" in query && query.expectRevision !== undefined) {
    hasQuery = true;
    if (Array.isArray(query.expectRevision)) {
      return { ok: false, error: "expectRevision query parameter must not be repeated" };
    }
    queryRev = parseNonNegInt(query.expectRevision);
    if (queryRev === null) {
      return { ok: false, error: "Invalid expectRevision in query string" };
    }
  }

  let hasBody = false;
  let bodyRev: number | null = null;
  if (body !== null && body !== undefined) {
    if (!isPlainRecord(body)) {
      return { ok: false, error: "Request body must be a JSON object" };
    }
    if ("expectRevision" in body && body.expectRevision !== undefined) {
      hasBody = true;
      if (typeof body.expectRevision !== "number") {
        return { ok: false, error: "expectRevision in body must be an integer" };
      }
      bodyRev = parseNonNegInt(body.expectRevision);
      if (bodyRev === null) {
        return { ok: false, error: "Invalid expectRevision in JSON body" };
      }
    }
  }

  if (hasQuery && hasBody && queryRev !== bodyRev) {
    return { ok: false, error: "expectRevision in query string and JSON body do not match" };
  }
  if (!hasQuery && !hasBody) {
    return { ok: false, error: "expectRevision is required in query string or JSON body" };
  }

  return { ok: true, expectRevision: (hasQuery ? queryRev : bodyRev)! };
}

function jsonResponse(status: number, body: unknown): PluginApiResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body,
  };
}

export async function handleSeatsApiRequest(
  input: PluginApiRequestInput,
  deps: SeatsApiDeps,
): Promise<PluginApiResponse> {
  const stateDir = deps.stateDir ?? DEFAULT_INFERENCE_STATE_DIR;
  const storePath = seatConfigPath(stateDir);
  const config = await deps.getConfig(input.companyId);
  const editorUserId = getAllowedEditorUserId(config, input.actor);
  const canEdit = editorUserId !== null;
  const method = input.method.toUpperCase();

  if (input.routeKey === "seats.list" && method === "GET") {
    const readRes = readSeatConfig(stateDir);
    if (!readRes.ok) {
      return jsonResponse(200, {
        ok: false,
        error: readRes.error,
        canEdit,
        storePath,
        knownHosts: KNOWN_LADDER_HOST_IDS,
        config: null,
      });
    }
    return jsonResponse(200, {
      ok: true,
      missing: readRes.missing,
      canEdit,
      storePath,
      knownHosts: KNOWN_LADDER_HOST_IDS,
      config: readRes.config,
    });
  }

  if (input.routeKey === "seats.patch" && method === "PATCH") {
    if (!editorUserId) {
      return jsonResponse(403, { error: "Only allowed editors may modify seat counts" });
    }
    const hostId = input.params?.hostId;
    if (!isValidHostId(hostId)) {
      return jsonResponse(400, {
        error: `Invalid hostId; must match ${HOST_ID_RE.source}`,
      });
    }
    if (!isPlainRecord(input.body)) {
      return jsonResponse(400, { error: "Request body must be a JSON object" });
    }
    const { seats, expectRevision } = input.body;
    if (!isValidSeatCount(seats)) {
      return jsonResponse(400, {
        error: `seats must be an integer from ${MIN_SEATS} to ${MAX_SEATS}`,
      });
    }
    if (typeof expectRevision !== "number" || parseNonNegInt(expectRevision) === null) {
      return jsonResponse(400, { error: "expectRevision must be a non-negative integer" });
    }

    try {
      const updated = await writeSeatConfig({
        stateDir,
        hostId,
        seats,
        expectRevision,
        updatedBy: editorUserId,
      });
      return jsonResponse(200, {
        ok: true,
        canEdit,
        storePath,
        knownHosts: KNOWN_LADDER_HOST_IDS,
        config: updated,
      });
    } catch (err) {
      if (err instanceof SeatConfigConflictError) {
        return jsonResponse(409, {
          error: err.message,
          currentRevision: err.currentRevision,
          config: err.currentConfig,
        });
      }
      if (err instanceof SeatConfigValidationError) {
        return jsonResponse(400, { error: err.message });
      }
      if (err instanceof SeatConfigCorruptError) {
        return jsonResponse(422, { error: err.message });
      }
      if (err instanceof SeatConfigSymlinkError) {
        return jsonResponse(500, { error: err.message });
      }
      return jsonResponse(500, {
        error: err instanceof Error ? err.message : "Failed to write seat config",
      });
    }
  }

  if (input.routeKey === "seats.delete" && method === "DELETE") {
    if (!editorUserId) {
      return jsonResponse(403, { error: "Only allowed editors may delete host seat counts" });
    }
    const hostId = input.params?.hostId;
    if (!isValidHostId(hostId)) {
      return jsonResponse(400, {
        error: `Invalid hostId; must match ${HOST_ID_RE.source}`,
      });
    }
    const parsedRev = parseDeleteRevision(input.query, input.body);
    if (!parsedRev.ok) {
      return jsonResponse(400, { error: parsedRev.error });
    }

    try {
      const updated = await writeSeatConfig({
        stateDir,
        hostId,
        delete: true,
        expectRevision: parsedRev.expectRevision,
        updatedBy: editorUserId,
      });
      return jsonResponse(200, {
        ok: true,
        canEdit,
        storePath,
        knownHosts: KNOWN_LADDER_HOST_IDS,
        config: updated,
      });
    } catch (err) {
      if (err instanceof SeatConfigConflictError) {
        return jsonResponse(409, {
          error: err.message,
          currentRevision: err.currentRevision,
          config: err.currentConfig,
        });
      }
      if (err instanceof SeatConfigNotFoundError) {
        return jsonResponse(404, { error: err.message });
      }
      if (err instanceof SeatConfigValidationError) {
        return jsonResponse(400, { error: err.message });
      }
      if (err instanceof SeatConfigCorruptError) {
        return jsonResponse(422, { error: err.message });
      }
      if (err instanceof SeatConfigSymlinkError) {
        return jsonResponse(500, { error: err.message });
      }
      return jsonResponse(500, {
        error: err instanceof Error ? err.message : "Failed to delete host seat config",
      });
    }
  }

  if (method === "PUT") {
    return jsonResponse(405, { error: "PUT is not supported" });
  }
  return jsonResponse(404, { error: "Route not found" });
}
