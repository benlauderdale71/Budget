import type { CommerceRecord } from "@budgetcents/domain/operations";
import { Money } from "../ui.js";

export function VenmoDetails({ details, currency }: { details?: CommerceRecord["rows"][number]["venmo"]; currency: string }) {
  if (!details) return null;
  const fields = [
    ["From", details.from], ["To", details.to], ["Type", details.type],
    ["Funding source", details.fundingSource], ["Destination", details.destination],
  ].filter(([, value]) => !!value);
  return <dl className="workspace-grid">
    {fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    {details.feeMinor != null && <div><dt>Fee reported by Venmo</dt><dd><Money minor={details.feeMinor} currency={currency} /></dd></div>}
  </dl>;
}
