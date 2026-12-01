import { z } from "zod";
import { ApiError } from "../finance.js";

export const fundingId = z.string().uuid();
const mode = z.enum(["sandbox", "live"]);
export const funding = z.object({ key: z.string().regex(/^[a-zA-Z0-9-]{1,60}$/), label: z.string().min(1).max(100),
  role: z.enum(["checking", "savings", "payee"]), fundingId, customerId: z.string().uuid(), ledgerId: z.string().uuid().optional() });
const enrollment = z.object({ householdId: z.string().uuid(), spaceId: z.string().uuid(), userId: z.string().uuid(),
  accounts: z.array(funding).min(2).max(40).refine((rows) => new Set(rows.map((a) => a.key)).size === rows.length) });
export type Funding = z.infer<typeof funding>;
export type DwollaMode = z.infer<typeof mode>;
const hal = "application/vnd.dwolla.v1.hal+json";

export function dwollaConfig() {
  const environment = mode.safeParse(process.env.BUDGETCENTS_DWOLLA_MODE);
  const appKey = process.env.BUDGETCENTS_DWOLLA_CLIENT_ID, secret = process.env.BUDGETCENTS_DWOLLA_SECRET;
  if (!environment.success || !appKey || !secret || (environment.data === "live" && process.env.BUDGETCENTS_DWOLLA_LIVE_APPROVED !== "true")) return null;
  let bindings: z.infer<typeof enrollment>[];
  try { bindings = z.array(enrollment).max(10000).parse(JSON.parse(process.env.BUDGETCENTS_DWOLLA_ENROLLMENTS ?? "[]")); }
  catch { return null; }
  return { environment: environment.data, appKey, secret, bindings,
    host: environment.data === "sandbox" ? "https://api-sandbox.dwolla.com" : "https://api.dwolla.com" };
}

export class DwollaFailure extends Error {
  constructor(public readonly status: number, public readonly uncertain: boolean, message: string) { super(message); }
}

export async function openDwolla(config: NonNullable<ReturnType<typeof dwollaConfig>>, fetcher: typeof fetch) {
  const timeout = () => ({ redirect: "error" as const, signal: AbortSignal.timeout(12000) });
  const auth = Buffer.from(`${config.appKey}:${config.secret}`).toString("base64");
  const tokens = await fetcher(`${config.host}/token`, { ...timeout(), method: "POST",
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials" }) }).catch(() => null);
  const token = tokens?.ok ? z.object({ access_token: z.string().min(1).max(4000) }).safeParse(await tokens.json().catch(() => null)) : null;
  if (!token?.success) throw new DwollaFailure(tokens?.status ?? 502, false, "Dwolla authorization is unavailable.");
  const authorization = `Bearer ${token.data.access_token}`;
  async function call(path: string, body?: object, key?: string) {
    const response = await fetcher(`${config.host}${path}`, { ...timeout(), method: body ? "POST" : "GET", headers: {
      Authorization: authorization, Accept: hal, ...(body ? { "Content-Type": hal } : {}), ...(key ? { "Idempotency-Key": key } : {}),
    }, body: body ? JSON.stringify(body) : undefined }).catch(() => null);
    if (!response?.ok) throw new DwollaFailure(response?.status ?? 502, Boolean(body) && (!response || response.status >= 500 || [408, 409, 429].includes(response.status)),
      response?.status === 429 ? "Dwolla asked to retry later." : "Dwolla did not accept the request.");
    return response;
  }
  const read = async <T,>(path: string, schema: z.ZodType<T>) => {
    const response = await call(path);
    const data = schema.safeParse(await response.json().catch(() => null));
    if (!data.success) throw new DwollaFailure(502, false, "Dwolla returned an incomplete response.");
    return data.data;
  };
  async function verifiedBank(account: Funding) {
    await read(`/customers/${account.customerId}`, z.object({ id: z.literal(account.customerId), status: z.literal("verified") }));
    const sources = await read(`/customers/${account.customerId}/funding-sources?removed=false`, z.object({
      _embedded: z.object({ "funding-sources": z.array(z.object({ id: z.string(), status: z.string(), type: z.string(),
        removed: z.boolean(), channels: z.array(z.string()), bankAccountType: z.string().optional() })) }),
    }));
    const selected = sources._embedded["funding-sources"].find((row) => row.id === account.fundingId);
    if (!selected || selected.type !== "bank" || selected.status !== "verified" || selected.removed || !selected.channels.includes("ach") ||
      (account.role !== "payee" && selected.bankAccountType !== account.role)) throw new ApiError(409, "The selected bank account needs ACH verification.");
  }
  async function create(source: Funding, destination: Funding, amountMinor: number, requestId: string) {
    const response = await call("/transfers", { _links: {
      source: { href: `${config.host}/funding-sources/${source.fundingId}` }, destination: { href: `${config.host}/funding-sources/${destination.fundingId}` },
    }, amount: { currency: "USD", value: (amountMinor / 100).toFixed(2) }, correlationId: requestId }, requestId);
    const location = response.headers.get("Location");
    const url = location && URL.canParse(location) ? new URL(location) : null;
    const transferId = url?.pathname.match(/^\/transfers\/([a-fA-F0-9-]{36})$/)?.[1];
    if (url?.origin !== config.host || !transferId || !fundingId.safeParse(transferId).success) {
      throw new DwollaFailure(502, true, "Dwolla accepted a request without a usable tracking reference.");
    }
    return transferId;
  }
  async function transfer(providerId: string) {
    return read(`/transfers/${fundingId.parse(providerId)}`, z.object({ id: z.literal(providerId),
      status: z.enum(["pending", "processed", "failed", "cancelled", "returned"]),
      amount: z.object({ currency: z.literal("USD"), value: z.string().regex(/^\d+\.\d{2}$/) }),
      correlationId: z.string().nullish(), _links: z.object({ cancel: z.object({ href: z.string() }).optional() }).optional(),
    }));
  }
  async function cancel(providerId: string) {
    await call(`/transfers/${fundingId.parse(providerId)}`, { status: "cancelled" });
  }
  return { verifiedBank, create, transfer, cancel };
}
