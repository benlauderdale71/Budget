import { useState } from "react";
import { downloadBlob } from "../api.js";
import { parseAmount } from "../format.js";
import { Field } from "../ui.js";

const descriptions = {
  interest: "Taxable interest",
  dividend: "Ordinary dividends",
  "exempt-interest": "Exempt interest",
} as const;
type PayerKind = keyof typeof descriptions;
export type SchedulePayer = { payer: string; kind: PayerKind; minor: number };
type DraftPayer = { id: number; payer: string; kind: PayerKind; amount: string };
type Totals = { interestMinor?: number; dividendsMinor?: number; exemptInterestMinor?: number };
const input = (minor?: number) => minor === undefined ? "" : (minor / 100).toFixed(2);
const read = (fields: FormData, name: string) => String(fields.get(name) ?? "").trim();

export function investmentEntries(fields: FormData) {
  if (fields.get("investmentMode") !== "payers") return {
    interestMinor: parseAmount(read(fields, "interest") || "0"),
    dividendsMinor: parseAmount(read(fields, "dividends") || "0"),
    exemptInterestMinor: parseAmount(read(fields, "exemptInterest") || "0"),
  };
  const names = fields.getAll("payerName"), kinds = fields.getAll("payerKind"), amounts = fields.getAll("payerAmount");
  return { payers: names.map((name, index) => ({
    payer: String(name).trim(), kind: kinds[index], minor: parseAmount(String(amounts[index] ?? "")),
  })) };
}

export function ScheduleBFields({ totals, payers, federal }: { totals?: Totals; payers?: SchedulePayer[]; federal?: boolean }) {
  const [mode, setMode] = useState(payers === undefined ? "totals" : "payers");
  const [rows, setRows] = useState<DraftPayer[]>(() => (payers ?? []).map((row, id) => ({
    id, payer: row.payer, kind: row.kind, amount: input(row.minor),
  })));
  const edit = (id: number, fields: Partial<Omit<DraftPayer, "id">>) =>
    setRows((previous) => previous.map((row) => row.id === id ? { ...row, ...fields } : row));
  return <fieldset>
    <legend>Interest and dividends</legend>
    <Field label="Entry method"><select name="investmentMode" value={mode} onChange={(event) => setMode(event.target.value)}>
      <option value="totals">Enter totals</option><option value="payers">Enter individual payers</option>
    </select></Field>
    {mode === "totals" ? <>
      <Field label={federal ? "Federal taxable interest" : "Alabama taxable interest"}>
        <input name="interest" inputMode="decimal" defaultValue={input(totals?.interestMinor)} />
      </Field>
      <Field label={federal ? "Total ordinary dividends, including qualified dividends" : "Alabama taxable dividends"}>
        <input name="dividends" inputMode="decimal" defaultValue={input(totals?.dividendsMinor)} />
      </Field>
      <Field label={federal ? "Federal tax-exempt interest" : "Alabama exempt interest"}>
        <input name="exemptInterest" inputMode="decimal" defaultValue={input(totals?.exemptInterestMinor)} />
      </Field>
    </> : <>
      <p>The return uses the sum of the entries below. Add a separate row for each payer and income type. {federal && "Include qualified dividends in the ordinary dividend amounts."}</p>
      {rows.map((row, index) => <fieldset key={row.id}>
        <legend>Payer {index + 1}</legend>
        <Field label="Payer name"><input name="payerName" required maxLength={120} value={row.payer}
          onChange={(event) => edit(row.id, { payer: event.target.value })} /></Field>
        <Field label="Income type"><select name="payerKind" value={row.kind}
          onChange={(event) => edit(row.id, { kind: event.target.value as PayerKind })}>
          {Object.entries(descriptions).map(([kind, label]) => <option value={kind} key={kind}>{label}</option>)}
        </select></Field>
        <Field label="Amount in USD"><input name="payerAmount" inputMode="decimal" required value={row.amount}
          onChange={(event) => edit(row.id, { amount: event.target.value })} /></Field>
        <button type="button" className="btn-quiet" onClick={() => setRows((previous) => previous.filter(({ id }) => id !== row.id))}>Remove payer</button>
      </fieldset>)}
      <button type="button" className="btn-quiet" disabled={rows.length >= 80} onClick={() =>
        setRows((previous) => [...previous, { id: (previous.at(-1)?.id ?? -1) + 1, kind: "interest", payer: "", amount: "" }])
      }>Add payer</button>
    </>}
  </fieldset>;
}

export function ScheduleBDownload({ payers, federal }: { payers?: SchedulePayer[]; federal?: boolean }) {
  if (!payers?.length) return null;
  const csvCell = (cell: string) => `"${(/^[=+@\-\t\r\n]/.test(cell) ? "'" + cell : cell).replaceAll('"', '""')}"`;
  const location = federal
    ? { interest: "Part I line 1", dividend: "Part II line 5", "exempt-interest": "Form 1040 line 2a" }
    : { interest: "Line 1 column B", dividend: "Line 2 column B", "exempt-interest": "Line 1 column A" };
  return <button type="button" className="btn-secondary" onClick={() => {
    const rows = payers.map(({ payer, kind, minor }) =>
      [location[kind], descriptions[kind], payer].map(csvCell).concat((minor / 100).toFixed(2)).join(","));
    downloadBlob(new Blob(["Form location,Income type,Payer,USD\r\n", rows.join("\r\n")], { type: "text/csv;charset=utf-8" }),
      `2025-${federal ? "federal" : "alabama"}-schedule-b-payers.csv`);
  }}>Download payer worksheet CSV</button>;
}
