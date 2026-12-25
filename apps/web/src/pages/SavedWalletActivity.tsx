import { useState } from "react";
import { api } from "../api.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote } from "../ui.js";

type Event = { id: string; date?: string; created_at?: string; label?: string; type?: string; status?: string;
  amount: string | { amount: string; currency: string } | null; currency?: string | null };
type Page = { items: Event[]; next: string | null };

export function SavedWalletActivity({ provider, account }: { provider: string; account?: string }) {
  const session = useSession();
  const [cursor, setCursor] = useState<string[]>([]);
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (session.user?.privacyMode || session.offline) return null;
  async function load(stack: string[]) {
    const params = new URLSearchParams();
    if (account) params.set("account",account);
    if (stack.length) params.set("after",stack[stack.length - 1]);
    setBusy(true);
    setError("");
    try {
      const path = scoped(session.householdId,"/wallet-history/" + provider + "?" + params,session.spaceId);
      setPage(await api<Page>(path,{cache:"no-store"}));
      setCursor(stack);
    } catch { setError("Could not load saved history. Try again."); }
    finally { setBusy(false); }
  }
  return <details onToggle={e=>{if (e.currentTarget.open && !page && !busy) void load([]);}}>
    <summary>Browse saved history</summary>
    <p>Includes activity retained by this connection. Older records may still be syncing.</p>
    {error && <ErrorNote message={error}/>}
    {busy && <p role="status">Loading activity…</p>}
    {page?.items.length === 0 && <p>No saved activity on this page.</p>}
    <ul className="workspace-list">{page?.items.map(event=>{
      const value = typeof event.amount === "object" ? event.amount : {amount:event.amount,currency:event.currency};
      return <li key={event.id}>{(event.date || event.created_at || "").slice(0,10)} · {event.label ?? event.type}
        {value && " · " + value.amount + " " + (value.currency ?? "")} {event.status}</li>;
    })}</ul>
    {cursor.length>0 && <button type="button" disabled={busy} onClick={()=>void load(cursor.slice(0,-1))}>Newer</button>}
    {page?.next && <button type="button" disabled={busy} onClick={()=>void load([...cursor,page.next!])}>Older</button>}
    <button type="button" className="btn-quiet" disabled={busy} onClick={()=>void load([])}>Reload latest</button>
  </details>;
}
