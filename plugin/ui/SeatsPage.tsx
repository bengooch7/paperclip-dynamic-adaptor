import { useCallback, useEffect, useState } from "react";
import { useHostContext, type PluginPageProps } from "@paperclipai/plugin-sdk/ui";

const PLUGIN_ID = "goochmakes.seat-ladder";
const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

interface SeatConfig {
  version: number;
  revision: number;
  updatedAt: string | null;
  updatedBy: string | null;
  hosts: Record<string, { seats: number }>;
}

interface SeatsResponse {
  ok: boolean;
  missing?: boolean;
  error?: string;
  canEdit: boolean;
  storePath: string;
  knownHosts: string[];
  config: SeatConfig | null;
}

const inputStyle: React.CSSProperties = {
  boxSizing: "border-box",
  minHeight: 44,
  padding: "8px 12px",
  borderRadius: 6,
  border: "1px solid var(--border, #3f3f46)",
  background: "var(--background, #09090b)",
  color: "inherit",
  fontSize: 14,
  maxWidth: "100%",
};

const buttonStyle: React.CSSProperties = {
  boxSizing: "border-box",
  minHeight: 44,
  minWidth: 44,
  padding: "8px 14px",
  borderRadius: 6,
  border: "1px solid var(--border, #3f3f46)",
  background: "var(--secondary, #27272a)",
  color: "inherit",
  fontSize: 14,
  fontWeight: 500,
  cursor: "pointer",
};

const primaryButtonStyle: React.CSSProperties = {
  ...buttonStyle,
  background: "var(--primary, #2563eb)",
  borderColor: "var(--primary, #2563eb)",
  color: "#ffffff",
};

const dangerButtonStyle: React.CSSProperties = {
  ...buttonStyle,
  borderColor: "#dc2626",
  color: "#dc2626",
};

export function SeatsPage({ context }: PluginPageProps) {
  const hostCtx = useHostContext();
  const companyId = context?.companyId ?? hostCtx.companyId ?? "";

  const [state, setState] = useState<SeatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [newHostId, setNewHostId] = useState("");
  const [newHostSeats, setNewHostSeats] = useState("1");
  const [pendingUnknownHost, setPendingUnknownHost] = useState<string | null>(null);
  const [confirmDeleteHost, setConfirmDeleteHost] = useState<string | null>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);

  const loadSeats = useCallback(async (options?: { preserveError?: boolean }) => {
    if (!companyId) {
      setLoading(false);
      setErrorMsg("No active company selected.");
      return;
    }
    setLoading(true);
    try {
      const res = await fetch(
        `/api/plugins/${PLUGIN_ID}/api/seats?companyId=${encodeURIComponent(companyId)}`,
        { credentials: "include" },
      );
      const data = (await res.json()) as SeatsResponse & { error?: string };
      if (!res.ok) {
        setErrorMsg(data.error ?? `Failed to load seat config (${res.status})`);
        setLoading(false);
        return;
      }
      setState(data);
      if (!options?.preserveError) {
        setErrorMsg(data.ok ? null : (data.error ?? "Invalid seat config file"));
      } else if (!data.ok && data.error) {
        setErrorMsg(data.error);
      }
      const nextDrafts: Record<string, string> = {};
      const hosts = data.config?.hosts ?? {};
      const allHosts = Array.from(new Set([...(data.knownHosts ?? []), ...Object.keys(hosts)]));
      for (const host of allHosts) {
        nextDrafts[host] = Object.hasOwn(hosts, host) ? String(hosts[host].seats) : "1";
      }
      setDrafts(nextDrafts);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to load seat config");
    } finally {
      setLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    void loadSeats();
  }, [loadSeats]);

  const applyResponseConfig = (data: SeatsResponse) => {
    setState(data);
    const nextDrafts: Record<string, string> = {};
    const hosts = data.config?.hosts ?? {};
    const allHosts = Array.from(new Set([...(data.knownHosts ?? []), ...Object.keys(hosts)]));
    for (const host of allHosts) {
      nextDrafts[host] = Object.hasOwn(hosts, host) ? String(hosts[host].seats) : "1";
    }
    setDrafts(nextDrafts);
  };

  async function saveHostSeats(hostId: string, seatsNum: number) {
    if (!state?.config || !companyId) return;
    setSavingKey(hostId);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetch(
        `/api/plugins/${PLUGIN_ID}/api/seats/${encodeURIComponent(hostId)}?companyId=${encodeURIComponent(companyId)}`,
        {
          method: "PATCH",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            seats: seatsNum,
            expectRevision: state.config.revision,
          }),
        },
      );
      const body = (await res.json()) as SeatsResponse & {
        error?: string;
        currentRevision?: number;
      };
      if (res.status === 409) {
        await loadSeats({ preserveError: true });
        setErrorMsg(
          `Revision conflict (409): ${body.error ?? "Configuration changed elsewhere"}. Reloaded latest revision.`,
        );
        return;
      }
      if (!res.ok) {
        setErrorMsg(body.error ?? `Save failed (${res.status})`);
        return;
      }
      applyResponseConfig(body);
      setStatusMsg(`Saved ${hostId}: ${seatsNum} seat${seatsNum === 1 ? "" : "s"}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to save seat count");
    } finally {
      setSavingKey(null);
    }
  }

  async function deleteHostSeats(hostId: string) {
    if (!state?.config || !companyId) return;
    setSavingKey(hostId);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const rev = state.config.revision;
      const res = await fetch(
        `/api/plugins/${PLUGIN_ID}/api/seats/${encodeURIComponent(hostId)}?companyId=${encodeURIComponent(companyId)}&expectRevision=${rev}`,
        {
          method: "DELETE",
          credentials: "include",
        },
      );
      const body = (await res.json()) as SeatsResponse & { error?: string };
      if (res.status === 409) {
        setConfirmDeleteHost(null);
        await loadSeats({ preserveError: true });
        setErrorMsg(
          `Revision conflict (409): ${body.error ?? "Configuration changed elsewhere"}. Reloaded latest revision.`,
        );
        return;
      }
      if (!res.ok) {
        setErrorMsg(body.error ?? `Delete failed (${res.status})`);
        return;
      }
      setConfirmDeleteHost(null);
      applyResponseConfig(body);
      setStatusMsg(`Removed ${hostId} from seat config.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to delete host");
    } finally {
      setSavingKey(null);
    }
  }

  async function handleAddHost(e: React.FormEvent) {
    e.preventDefault();
    if (!state?.config) return;
    const hostId = newHostId.trim().toLowerCase();
    const seatsNum = Number(newHostSeats);
    if (!HOST_ID_RE.test(hostId)) {
      setErrorMsg("Host id must match lowercase alphanumeric/hyphen slug (e.g. host-a).");
      return;
    }
    if (!Number.isInteger(seatsNum) || seatsNum < 1 || seatsNum > 16) {
      setErrorMsg("Seats must be an integer between 1 and 16.");
      return;
    }
    const isKnown =
      state.knownHosts.includes(hostId) || Object.hasOwn(state.config.hosts ?? {}, hostId);
    if (!isKnown && pendingUnknownHost !== hostId) {
      setPendingUnknownHost(hostId);
      setErrorMsg(null);
      setStatusMsg(null);
      return;
    }
    setPendingUnknownHost(null);
    await saveHostSeats(hostId, seatsNum);
    setNewHostId("");
    setNewHostSeats("1");
  }

  if (loading && !state) {
    return (
      <div style={{ padding: 16, maxWidth: "100%", boxSizing: "border-box" }}>
        <p>Loading inference seat configuration...</p>
      </div>
    );
  }

  const configuredHosts = state?.config?.hosts ?? {};
  const hostRows = Array.from(
    new Set([...(state?.knownHosts ?? []), ...Object.keys(configuredHosts)]),
  );
  const canWrite = Boolean(state?.canEdit && state?.ok && state?.config);

  return (
    <div
      style={{
        boxSizing: "border-box",
        width: "100%",
        maxWidth: 880,
        margin: "0 auto",
        padding: 16,
        display: "grid",
        gap: 16,
      }}
    >
      <header style={{ display: "grid", gap: 6, minWidth: 0 }}>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <h1 style={{ margin: 0, fontSize: 20, fontWeight: 600 }}>Inference Seat Counts</h1>
          <span
            data-testid="access-mode"
            style={{
              fontSize: 12,
              padding: "4px 10px",
              borderRadius: 999,
              border: "1px solid var(--border, #3f3f46)",
            }}
          >
            {state?.canEdit ? "Editor access" : "Read-only"}
          </span>
        </div>

        <div style={{ fontSize: 13, opacity: 0.9, minWidth: 0, overflowWrap: "anywhere" }}>
          <span>Store file: </span>
          <code data-testid="seat-store-path">{state?.storePath ?? "unknown"}</code>
        </div>

        <div style={{ fontSize: 12, opacity: 0.8, display: "flex", flexWrap: "wrap", gap: 12 }}>
          <span>Revision: {state?.config?.revision ?? "—"}</span>
          <span>Last changed: {state?.config?.updatedAt ?? "Not set yet"}</span>
          <span>Changed by: {state?.config?.updatedBy ?? "—"}</span>
        </div>
      </header>

      {errorMsg && (
        <div
          role="alert"
          style={{
            padding: 12,
            borderRadius: 8,
            border: "1px solid #dc2626",
            background: "rgba(220, 38, 38, 0.12)",
            fontSize: 14,
            overflowWrap: "anywhere",
          }}
        >
          {errorMsg}
        </div>
      )}

      {statusMsg && (
        <div
          role="status"
          style={{
            padding: 12,
            borderRadius: 8,
            border: "1px solid #16a34a",
            background: "rgba(22, 163, 74, 0.12)",
            fontSize: 14,
            overflowWrap: "anywhere",
          }}
        >
          {statusMsg}
        </div>
      )}

      <section aria-label="Configured inference hosts" style={{ display: "grid", gap: 12 }}>
        {hostRows.map((hostId) => {
          const isConfigured = Object.hasOwn(configuredHosts, hostId);
          const storedSeats = isConfigured ? configuredHosts[hostId].seats : null;
          const inputId = `seats-input-${hostId}`;
          const draftValue = drafts[hostId] ?? "1";
          const parsedDraft = Number(draftValue);
          const isSaving = savingKey === hostId;
          const isConfirmingDelete = confirmDeleteHost === hostId;

          return (
            <div
              key={hostId}
              data-testid={`host-row-${hostId}`}
              style={{
                boxSizing: "border-box",
                border: "1px solid var(--border, #3f3f46)",
                borderRadius: 8,
                padding: 12,
                display: "grid",
                gap: 10,
                minWidth: 0,
              }}
            >
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  minWidth: 0,
                }}
              >
                <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
                  <label htmlFor={inputId} style={{ fontWeight: 600, fontSize: 15 }}>
                    {hostId} seats
                  </label>
                  <span style={{ fontSize: 12, opacity: 0.75 }}>
                    {isConfigured ? `Status: ${storedSeats} stored` : "Status: not set"}
                  </span>
                </div>

                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                  <input
                    id={inputId}
                    type="number"
                    min={1}
                    max={16}
                    step={1}
                    disabled={!canWrite || isSaving}
                    value={draftValue}
                    onChange={(e) =>
                      setDrafts((prev) => ({ ...prev, [hostId]: e.target.value }))
                    }
                    style={{ ...inputStyle, width: 84 }}
                  />
                  {canWrite && (
                    <button
                      type="button"
                      disabled={isSaving}
                      onClick={() => {
                        if (!Number.isInteger(parsedDraft) || parsedDraft < 1 || parsedDraft > 16) {
                          setErrorMsg("Seats must be an integer between 1 and 16.");
                          return;
                        }
                        void saveHostSeats(hostId, parsedDraft);
                      }}
                      style={primaryButtonStyle}
                    >
                      Save
                    </button>
                  )}
                  {canWrite && isConfigured && !isConfirmingDelete && (
                    <button
                      type="button"
                      disabled={isSaving}
                      onClick={() => setConfirmDeleteHost(hostId)}
                      style={dangerButtonStyle}
                    >
                      Delete
                    </button>
                  )}
                </div>
              </div>

              <div style={{ fontSize: 12, opacity: 0.8 }}>
                {isConfigured
                  ? `${storedSeats} stored, probe may lower the effective count`
                  : "not set (fallback: 1), probe may lower the effective count"}
              </div>

              {canWrite && isConfirmingDelete && (
                <div
                  role="region"
                  aria-label={`Confirm deletion for ${hostId}`}
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    gap: 8,
                    padding: 10,
                    borderRadius: 6,
                    border: "1px solid #dc2626",
                    background: "rgba(220, 38, 38, 0.08)",
                  }}
                >
                  <span style={{ fontSize: 13 }}>
                    Remove stored seat override for <strong>{hostId}</strong>?
                  </span>
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={() => void deleteHostSeats(hostId)}
                    style={dangerButtonStyle}
                  >
                    Confirm delete
                  </button>
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={() => setConfirmDeleteHost(null)}
                    style={buttonStyle}
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </section>

      {canWrite && (
        <form
          onSubmit={handleAddHost}
          aria-label="Add host seat count"
          style={{
            boxSizing: "border-box",
            border: "1px solid var(--border, #3f3f46)",
            borderRadius: 8,
            padding: 12,
            display: "grid",
            gap: 10,
          }}
        >
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Add host</h2>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "flex-end" }}>
            <div style={{ display: "grid", gap: 4, flex: "1 1 180px", minWidth: 0 }}>
              <label htmlFor="add-host-id" style={{ fontSize: 13, fontWeight: 500 }}>
                Host ID
              </label>
              <input
                id="add-host-id"
                type="text"
                placeholder="e.g. host-a"
                value={newHostId}
                onChange={(e) => {
                  setNewHostId(e.target.value);
                  setPendingUnknownHost(null);
                }}
                style={{ ...inputStyle, width: "100%" }}
              />
            </div>

            <div style={{ display: "grid", gap: 4, width: 100 }}>
              <label htmlFor="add-host-seats" style={{ fontSize: 13, fontWeight: 500 }}>
                Seats
              </label>
              <input
                id="add-host-seats"
                type="number"
                min={1}
                max={16}
                step={1}
                value={newHostSeats}
                onChange={(e) => setNewHostSeats(e.target.value)}
                style={{ ...inputStyle, width: "100%" }}
              />
            </div>

            <button
              type="submit"
              disabled={savingKey !== null}
              style={primaryButtonStyle}
            >
              {pendingUnknownHost ? "Confirm add unknown host" : "Add host"}
            </button>
          </div>

          {pendingUnknownHost && (
            <div
              role="alert"
              data-testid="unknown-host-warning"
              style={{
                padding: 10,
                borderRadius: 6,
                border: "1px solid #d97706",
                background: "rgba(217, 119, 6, 0.14)",
                fontSize: 13,
              }}
            >
              Warning: "{pendingUnknownHost}" is not a known ladder or probe host. Click "Confirm
              add unknown host" to save anyway.
            </div>
          )}
        </form>
      )}
    </div>
  );
}
