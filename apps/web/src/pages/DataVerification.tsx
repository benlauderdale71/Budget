import { useState } from "react";
import { Link } from "react-router-dom";
import type { StatementCoverage } from "@budgetcents/domain";
import { api } from "../api.js";
import { monthLabel, todayISO } from "../format.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Loading, Money, Notice, Page, useLoad } from "../ui.js";

type Account = StatementCoverage["accounts"][number] & { pending: number; posted: number; sources: { file: number; linked: number; manual: number }; overlap: Array<{ date: string; payee: string; amountMinor: number; ids: string[] }> };
type Report = Omit<StatementCoverage, "accounts"> & { asOf: string; accounts: Account[]; links: Array<{ name: string; lastFetch: string | null; stale: boolean }> };

export function DataVerification() {
  const session = useSession();
  const [year, setYear] = useState(todayISO().slice(0, 4));
  const url = scoped(session.householdId, `/planning-workspaces/verification?year=${year}`, session.spaceId);
  const state = useLoad(async () => ({ url, report: await api<Report>(url, { cache: "no-store" }) }), [url, session.tick]);
  const report = state.data?.url === url ? state.data.report : undefined;
  const reportParams = `from=${year}-01-01&to=${year}-12-31`;
  return <Page title="Financial data verification" lede="See which statement periods support your totals and where to review missing or conflicting evidence."
    actions={<Link className="btn-secondary" to={`/statement-coverage?year=${year}`}>Statement coverage</Link>}>
    <form className="row" key={year} onSubmit={(event) => { event.preventDefault(); setYear(String(new FormData(event.currentTarget).get("year"))); }}>
      <Field label="Report year"><input name="year" type="number" min="1900" max="2200" required defaultValue={year} /></Field><button className="btn-secondary" type="submit">Show year</button>
    </form>
    {state.error && <ErrorNote message={state.error} onRetry={session.bump} />}
    {!report && state.loading && <Loading label="Checking ledger evidence" />}
    {report && <>
      <section className="card"><h2>Coverage summary</h2><p>{report.completeMonths.length} of 12 months verified across the visible accounts required for reports. Data as of {report.asOf}.</p>
        <div className="row"><Link to={`/spending?${reportParams}`}>View spending report</Link><Link to="/forecast">View forecast</Link><Link to="/import">Import statement or transactions</Link></div>
      </section>
      <section className="card"><h2>Bank feed freshness</h2>
        {report.links.length ? <ul>{report.links.map((link, index) => <li key={`${link.name}:${index}`}>{link.name} · {link.lastFetch?.slice(0, 10) ?? "Never fetched"} · {link.stale ? "Fetch overdue" : "Fetched within three days"}</li>)}</ul> : <p>No active bank feeds owned by this sign-in. Statement imports can still supply evidence.</p>}
        <Link to="/providers">Manage connections</Link>
      </section>
      {report.accounts.map((account) => {
        const issues = account.months.filter((month) => !["Reconciled", "Upcoming", "Outside account dates"].includes(month.status));
        return <section className="card" key={account.accountId}><h2>{account.name}</h2>
          <p>{account.posted} posted · {account.pending} pending · {account.sources.file} file import · {account.sources.linked} linked feed · {account.sources.manual} entered or uncategorized by source</p>
          <div className="row"><Link to={`/statement-coverage?year=${year}&accountId=${encodeURIComponent(account.accountId)}`}>Inspect statement periods</Link><Link to={`/activity?accountId=${encodeURIComponent(account.accountId)}`}>Open transactions</Link><Link to={`/spending?${reportParams}&accountId=${encodeURIComponent(account.accountId)}`}>Trace into spending report</Link></div>
          {issues.length ? <details><summary>{issues.length} months to review</summary><ul>{issues.map((month) => <li key={month.month}>{monthLabel(month.month)} · {month.status}{month.gaps.length ? ` · ${month.gaps.map((gap) => `${gap.start} to ${gap.end}`).join(", ")}` : ""}</li>)}</ul></details> : <Notice>No coverage issues in elapsed account months.</Notice>}
          {account.overlap.length > 0 && <details><summary>{account.overlap.length} possible overlapping imports</summary><p>Same date, amount and payee across different imports can also be legitimate purchases.</p><ul>{account.overlap.map((group) => <li key={group.ids[0]}>{group.date} · {group.payee} · <Money minor={group.amountMinor} currency={account.currency} /> · <Link to={`/activity?ids=${encodeURIComponent(group.ids.join(","))}`}>Review matching transactions</Link></li>)}</ul></details>}
        </section>;
      })}
    </>}
  </Page>;
}
