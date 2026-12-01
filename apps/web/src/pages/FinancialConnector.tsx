import { useState } from "react";
import { api } from "../api.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Notice, useFormError, useLoad } from "../ui.js";

const scopes = [
  ["balances", "Book balances of visible accounts in this space"],
  ["cash_flow", "Monthly income and expense totals by currency for the last 90 days"],
] as const;
type Entry = { id: string; label: string; expires_at: string; last_used_at: string | null; scopes: string[] };

export function FinancialConnector() {
  const session = useSession();
  const [open, setOpen] = useState(false);
  return <details className="card" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Developer API and AI connectors</summary>
    {open && !session.offline && !session.user?.privacyMode && <ConnectorKeys />}
    {open && (session.offline || session.user?.privacyMode) && <p>Connect online and show amounts to manage connector keys.</p>}
  </details>;
}

function ConnectorKeys() {
  const session = useSession();
  const url = scoped(session.householdId, "/financial-read-keys", session.spaceId);
  const [tick, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<{ key: string; expiresAt: string }>();
  const [revoked, setRevoked] = useState(false);
  const form = useFormError();
  const state = useLoad(() => api<{ dataPath: string; mcpPath: string; entries: Entry[] }>(url, { cache: "no-store" }), [url, tick]);
  return <>
    {state.error && <ErrorNote message={state.error} onRetry={() => reload((value) => value + 1)} />}
    {form.error && <ErrorNote message={form.error} />}
    {revoked && <Notice>Connector key revoked.</Notice>}
    {state.data && <>
      <p>Access is read-only and limited to the data you select in this budget space. Use the key in the Authorization header as a Bearer token. For AI clients that accept Bearer credentials, use the MCP endpoint with Streamable HTTP.</p>
      <ul>
        <li>MCP endpoint <code>{window.location.origin}{state.data.mcpPath}</code></li>
        <li>JSON endpoints {scopes.map(([scope]) => <div key={scope}><code>{window.location.origin}{state.data!.dataPath}/{scope}</code></div>)}</li>
      </ul>
      <form onSubmit={(event) => form.run(event, async () => {
        const element = event.currentTarget;
        const data = new FormData(element);
        if (!data.getAll("scope").length) throw new Error("Choose at least one data scope.");
        setBusy(true); setRevoked(false); setIssued(undefined);
        try {
          const result = await api<{ key: string; expiresAt: string }>(url, { method: "POST", body: JSON.stringify({
            label: data.get("label"), days: Number(data.get("days")), scopes: data.getAll("scope"), consent: data.get("consent") === "on",
          }) }, { queue: false });
          setIssued(result); element.reset(); reload((value) => value + 1);
        } finally { setBusy(false); }
      })}>
        <Field label="Name of the app using this key"><input name="label" maxLength={70} required /></Field>
        <Field label="Days until key expires"><input name="days" type="number" min={1} max={30} defaultValue={7} required /></Field>
        {scopes.map(([scope, label]) => <div key={scope}><label><input name="scope" type="checkbox" value={scope} /> {label}</label></div>)}
        <label><input name="consent" type="checkbox" required /> Authorize the app holding this key to read the selected financial data.</label>
        <p><button className="btn" disabled={busy}>Create connector key</button></p>
      </form>
      {issued && <Notice>Copy this key now. It expires {new Date(issued.expiresAt).toLocaleString()}.
        <Field label="Connector key"><input readOnly value={issued.key} onFocus={(event) => event.currentTarget.select()} /></Field>
        <button type="button" className="btn-quiet" onClick={() => setIssued(undefined)}>Hide key</button>
      </Notice>}
      <ul className="workspace-list">{state.data.entries.map((entry) => <li key={entry.id}>
        <strong>{entry.label}</strong><span>{entry.scopes.map((scope) => scopes.find(([name]) => name === scope)?.[1]).join(" · ")}</span>
        <span>Expires {new Date(entry.expires_at).toLocaleString()}{entry.last_used_at ? ` · Last used ${new Date(entry.last_used_at).toLocaleString()}` : ""}</span>
        <button type="button" className="btn-quiet" disabled={busy} onClick={async () => {
          setBusy(true); form.setError("");
          try {
            await api(scoped(session.householdId, `/financial-read-keys/${entry.id}`, session.spaceId), { method: "DELETE" }, { queue: false });
            setIssued(undefined); setRevoked(true); reload((value) => value + 1);
          } catch (error) { form.setError(error instanceof Error ? error.message : "Could not revoke the connector key."); }
          finally { setBusy(false); }
        }}>Revoke key</button>
      </li>)}</ul>
    </>}
  </>;
}
