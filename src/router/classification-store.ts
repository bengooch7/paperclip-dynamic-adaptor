import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import type {
  CardClassification,
  CardSize,
  Job,
  Priority,
  ResolvedJobProfile,
  Sensitivity,
  WorkType,
} from "./types.js";

const SIZE_TOKENS: Record<CardSize, number> = {
  light: 8_000,
  general: 32_000,
  deep: 60_000,
  extreme: 100_000,
};

const VALID_SIZES = new Set<CardSize>(["light", "general", "deep", "extreme"]);
const VALID_WORK_TYPES = new Set<WorkType>([
  "planning",
  "research",
  "web",
  "review",
  "build",
  "fix",
  "test",
  "ops",
  "general",
]);
const VALID_PRIORITIES = new Set<Priority>(["low", "medium", "high", "critical"]);
const SENSITIVITY_RANK: Record<Sensitivity, number> = {
  no: 0,
  unknown: 1,
  yes: 2,
};

interface ClassificationStoreFile {
  version?: number;
  by_id?: Record<string, CardClassification>;
  by_identifier?: Record<string, string>;
}

function normalizeClassification(raw: unknown): CardClassification | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !obj.id.trim()) return null;
  if (typeof obj.identifier !== "string" || !obj.identifier.trim()) return null;
  if (typeof obj.contentHash !== "string" || !obj.contentHash.trim()) return null;

  const rawSize = String(obj.size ?? "general") as CardSize;
  const size: CardSize = VALID_SIZES.has(rawSize) ? rawSize : "general";
  const rawWorkType = String(obj.workType ?? "general") as WorkType;
  const workType: WorkType = VALID_WORK_TYPES.has(rawWorkType) ? rawWorkType : "general";
  const rawPriority = String(obj.priority ?? "medium") as Priority;
  const priority: Priority = VALID_PRIORITIES.has(rawPriority) ? rawPriority : "medium";
  const rawSensitivity = String(obj.sensitivity ?? "unknown") as Sensitivity;
  const sensitivity: Sensitivity =
    rawSensitivity in SENSITIVITY_RANK ? rawSensitivity : "unknown";
  const piiCategories = Array.isArray(obj.piiCategories)
    ? obj.piiCategories.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
    : [];
  const estTokens = Number.isFinite(Number(obj.estTokens))
    ? Math.max(0, Math.floor(Number(obj.estTokens)))
    : SIZE_TOKENS[size];
  const turnBudget = Number.isFinite(Number(obj.turnBudget))
    ? Math.max(1, Math.floor(Number(obj.turnBudget)))
    : 30;

  return {
    id: obj.id,
    identifier: obj.identifier,
    contentHash: obj.contentHash,
    ...(typeof obj.fullDescriptionRead === "boolean"
      ? { fullDescriptionRead: obj.fullDescriptionRead }
      : {}),
    ...(obj.issueUpdatedAt === null || typeof obj.issueUpdatedAt === "string"
      ? { issueUpdatedAt: obj.issueUpdatedAt }
      : {}),
    size,
    estTokens,
    workType,
    securityInfra: Boolean(obj.securityInfra),
    priority,
    sensitivity,
    piiCategories,
    turnBudget,
    source: typeof obj.source === "string" && obj.source.trim() ? obj.source : "unknown",
    classifiedAt: typeof obj.classifiedAt === "string" ? obj.classifiedAt : "",
  };
}

/**
 * Safely read one entry from a local mode-0600 classification store.
 * Opens with O_NOFOLLOW, verifies regular file, owner match, and no group/world
 * write/read permissions. Validates enums and fails closed on sensitivity.
 * Returns null on any missing or invalid file/entry.
 */
export function readCardClassification(
  storePath: string,
  idOrIdentifier: string,
): CardClassification | null {
  if (!storePath || !idOrIdentifier) return null;
  let fd: number;
  try {
    fd = openSync(storePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return null;
    if ((st.mode & 0o077) !== 0) return null;
    const raw = readFileSync(fd, "utf8");
    const parsed = JSON.parse(raw) as ClassificationStoreFile;
    if (!parsed || typeof parsed !== "object" || !parsed.by_id || typeof parsed.by_id !== "object") {
      return null;
    }
    const direct = parsed.by_id[idOrIdentifier];
    if (direct && typeof direct === "object") return normalizeClassification(direct);
    const mappedId = parsed.by_identifier?.[idOrIdentifier];
    if (mappedId && parsed.by_id[mappedId]) return normalizeClassification(parsed.by_id[mappedId]);
    return null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

export function mergeSensitivity(a?: Sensitivity, b?: Sensitivity): Sensitivity {
  const va: Sensitivity = a && a in SENSITIVITY_RANK ? a : "unknown";
  const vb: Sensitivity = b && b in SENSITIVITY_RANK ? b : "unknown";
  return SENSITIVITY_RANK[va] >= SENSITIVITY_RANK[vb] ? va : vb;
}

export interface TurnBudgetOverrideLog {
  minTurnBudget?: number;
  maxTurnBudget?: number;
  before: number;
  after: number;
}

function normalizeTurnBudgetBound(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const floored = Math.floor(raw);
  return floored >= 1 ? floored : undefined;
}

/**
 * Resolve a job's effective turn budget with optional per-agent floor/ceiling
 * overrides, alongside the un-overridden baseline for decision logging.
 */
export function resolveTurnBudget(
  job: Pick<Job, "turnBudget" | "overrides">,
  classification: CardClassification | null | undefined,
  globalMaxTurnBudget?: number,
): { turnBudget: number; override?: TurnBudgetOverrideLog } {
  const globalCeiling = Number.isFinite(globalMaxTurnBudget)
    ? Math.max(1, Math.floor(Number(globalMaxTurnBudget)))
    : 60;
  const rawTurnBudget =
    job.turnBudget ??
    classification?.turnBudget ??
    job.overrides?.defaultTurnBudget ??
    30;
  const baseTurnBudget = Math.floor(Number(rawTurnBudget) || 30);
  const before = Math.max(1, Math.min(globalCeiling, baseTurnBudget));

  const minTurnBudget = normalizeTurnBudgetBound(job.overrides?.minTurnBudget);
  const maxTurnBudget = normalizeTurnBudgetBound(job.overrides?.maxTurnBudget);
  const ceiling = maxTurnBudget ?? globalCeiling;

  let after = Math.max(1, Math.min(ceiling, baseTurnBudget));
  if (minTurnBudget !== undefined) {
    after = Math.max(after, minTurnBudget);
  }
  if (maxTurnBudget !== undefined) {
    after = Math.min(after, ceiling);
  }

  if (minTurnBudget === undefined && maxTurnBudget === undefined) {
    return { turnBudget: after };
  }
  return {
    turnBudget: after,
    override: {
      ...(minTurnBudget !== undefined ? { minTurnBudget } : {}),
      ...(maxTurnBudget !== undefined ? { maxTurnBudget } : {}),
      before,
      after,
    },
  };
}

export function resolveJobProfile(
  job: Job,
  classification: CardClassification | null | undefined,
  options: {
    trajectoryFactor?: number;
    turnOverheadTokens?: number;
    maxTurnBudget?: number;
  } = {},
): ResolvedJobProfile {
  const factor = Number.isFinite(options.trajectoryFactor)
    ? Math.max(1, Number(options.trajectoryFactor))
    : 1.5;
  const perTurnOverhead = Number.isFinite(options.turnOverheadTokens)
    ? Math.max(0, Number(options.turnOverheadTokens))
    : 500;

  const rawSize = job.size ?? classification?.size ?? "general";
  const size: CardSize = VALID_SIZES.has(rawSize) ? rawSize : "general";

  const rawWorkType = job.workType ?? classification?.workType ?? "general";
  const workType: WorkType = VALID_WORK_TYPES.has(rawWorkType) ? rawWorkType : "general";

  const rawPriority = job.priority ?? classification?.priority ?? "medium";
  const priority: Priority = VALID_PRIORITIES.has(rawPriority) ? rawPriority : "medium";

  const securityInfra = Boolean(job.securityInfra ?? classification?.securityInfra ?? false);

  let sensitivity: Sensitivity;
  if (job.sensitivity && classification?.sensitivity) {
    sensitivity = mergeSensitivity(job.sensitivity, classification.sensitivity);
  } else if (job.sensitivity) {
    sensitivity = job.sensitivity in SENSITIVITY_RANK ? job.sensitivity : "unknown";
  } else if (classification?.sensitivity) {
    sensitivity = classification.sensitivity in SENSITIVITY_RANK ? classification.sensitivity : "unknown";
  } else {
    // Fail closed when no sensitivity signal is available.
    sensitivity = "unknown";
  }

  const piiCategories = Array.from(
    new Set([
      ...(Array.isArray(job.piiCategories) ? job.piiCategories : []),
      ...(Array.isArray(classification?.piiCategories) ? classification.piiCategories : []),
    ]),
  ).sort();

  const { turnBudget } = resolveTurnBudget(job, classification, options.maxTurnBudget);

  const baseEstTokens = Math.max(
    0,
    Math.floor(
      Number.isFinite(job.estTokens)
        ? Number(job.estTokens)
        : Number.isFinite(classification?.estTokens)
          ? Number(classification?.estTokens)
          : SIZE_TOKENS[size],
    ),
  );

  // Account for multi-turn tool-output growth when evaluating local context caps.
  const effectiveEstTokens = Math.ceil(baseEstTokens * factor + Math.min(turnBudget, 30) * perTurnOverhead);

  return {
    id: job.id,
    mode: job.mode,
    size,
    baseEstTokens,
    effectiveEstTokens,
    workType,
    priority,
    securityInfra,
    sensitivity,
    piiCategories,
    previousFailures: Math.max(0, Math.floor(Number(job.previousFailures) || 0)),
    ...(job.routingFailures !== undefined
      ? { routingFailures: Math.max(0, Math.floor(Number(job.routingFailures) || 0)) }
      : {}),
    turnBudget,
    retryCount: Math.max(0, Math.floor(Number(job.retryCount) || 0)),
    source: classification ? `classification:${classification.source}` : "job-default",
  };
}
