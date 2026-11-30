import { afterEach, expect, it } from "vitest";
import { addDays } from "@budgetcents/domain";
import { createApp } from "../src/http.js";
import { openMemoryDatabase, type Database } from "../src/db.js";

let db: Database;
afterEach(async () => { await db?.close(); });

async function fixture() {
  db = await openMemoryDatabase();
  const app = createApp(db);
  async function request(path: string, token: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
    return app.request(path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  async function call(path: string, token: string, body?: unknown, method?: string) {
    const response = await request(path, token, body, method);
    return { status: response.status, data: await response.json() };
  }
  async function person(name: string) {
    const user = await call("/api/auth/register", "", { email: `${name}@example.com`, displayName: name, householdName: `${name} household`, password: "test-passphrase" });
    expect(user.status).toBe(200);
    await db.query("UPDATE users SET email_verified_at=$1 WHERE id=$2", [new Date().toISOString(), user.data.user.id]);
    return { id: user.data.user.id as string, token: user.data.token as string };
  }
  const owner = await person("Owner"), helper = await person("Helper"), other = await person("Other");
  const homes = await call("/api/households", owner.token);
  const hid = homes.data.households[0].id as string;
  const root = `/api/households/${hid}`, base = `${root}/planning-workspaces`;
  for (const member of [helper, other]) await db.query("INSERT INTO memberships(household_id,user_id,role,created_at) VALUES($1,$2,'readonly',$3)", [hid, member.id, new Date().toISOString()]);
  const dashboard = (await call(`${root}/dashboard`, owner.token)).data;
  const snapshot = (await call(`${base}/snapshot`, owner.token)).data;
  const today = snapshot.asOf as string, spaceId = dashboard.spaceId as string;
  const evidence = Buffer.from("Fixture's private proof of purchase.");
  await db.query("INSERT INTO physical_asset_documents(id,household_id,owner_user_id,filename,data_base64,fingerprint,size_bytes,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", ["proof", hid, owner.id, "receipt.txt", evidence.toString("base64"), "fixture", evidence.length, new Date().toISOString()]);
  return { app, request, call, owner, helper, other, root, base, hid, today, spaceId, evidence };
}

it("keeps recurring detections and expected refunds scoped to visible posted transactions", async () => {
  const f = await fixture();
  const account = await f.call(`${f.root}/accounts`, f.owner.token, { name: "Private purchases", kind: "checking", visibility: "private", spaceId: f.spaceId, openingBalanceMinor: 100000, openingDate: addDays(f.today, -100) });
  expect(account.status).toBe(201);
  async function post(day: number, amountMinor: number, type: "expense" | "refund" = "expense", bankStatus = "posted") {
    const txn = await f.call(`${f.root}/transactions`, f.owner.token, { spaceId: f.spaceId, accountId: account.data.id, date: addDays(f.today, day), payee: "Fixture recurring", amountMinor, type, bankStatus, splits: [] });
    expect(txn.status).toBe(201);
    return txn.data.id as string;
  }
  await post(-18, -2000);
  await post(-11, -2000);
  const purchaseId = await post(-4, -2000);
  await post(-1, -2000, "expense", "pending");
  const recurring = `${f.base}/recurring`;
  const candidates = await f.call(recurring, f.owner.token);
  expect(candidates.data.suggestions).toEqual([expect.objectContaining({ payee: "Fixture recurring", cadence: "weekly", dismissed: false })]);
  expect((await f.call(recurring, f.helper.token)).data.suggestions).toEqual([]);
  const key = candidates.data.suggestions[0].key;
  expect((await f.call(recurring, f.owner.token, { key, dismissed: true })).status).toBe(200);
  expect((await f.call(recurring, f.owner.token)).data.suggestions[0].dismissed).toBe(true);
  expect((await f.call(recurring, f.owner.token, { key, dismissed: false })).status).toBe(200);
  const { cadence, nextDate, amountMinor, payee } = candidates.data.suggestions[0];
  expect((await f.call(`${f.root}/schedules`, f.owner.token, { spaceId: f.spaceId, name: "Renamed monthly bill", cadence, nextDate, amountMinor, payee, accountId: account.data.id, direction: "outflow", type: "bill" })).status).toBe(201);
  expect((await f.call(recurring, f.owner.token)).data.suggestions).toEqual([]);
  const refundId = await post(-2, 500, "refund");
  const payload = { kind: "return", purchaseId, expectedMinor: 2000, dueDate: addDays(f.today, -1), reference: "", refundIds: [refundId], cancelled: false, notes: "" };
  const saved = await f.call(f.base, f.owner.token, { title: "Return fixture", payload });
  expect(saved.status).toBe(200);
  expect((await f.call(`${f.base}/returns`, f.owner.token)).data.saved).toEqual([expect.objectContaining({ id: saved.data.id, status: "Overdue", postedMinor: 500, remainderMinor: 1500 })]);
  expect((await f.call(f.base, f.owner.token, { title: "Duplicate", payload })).status).toBe(409);
  expect((await f.call(`${f.base}/returns`, f.helper.token)).data).toMatchObject({ purchases: [], refunds: [], saved: [] });
});

it("saves valid invoice records privately and rejects duplicate numbers and overpayments", async () => {
  const f = await fixture();
  const payload = { kind: "invoice", number: "F-01", issuer: "Seller", customer: "Buyer", issueDate: f.today, dueDate: addDays(f.today, 30), state: "issued", taxBps: 0, notes: "", items: [{ key: "work", description: "Work", quantity: 2, unitMinor: 1000 }], payments: [] };
  const saved = await f.call(f.base, f.owner.token, { title: "Fixture invoice", payload });
  expect(saved.status).toBe(200);
  expect((await f.call(f.base, f.owner.token, { title: "Duplicate", payload: { ...payload, number: "f-01" } })).status).toBe(409);
  expect((await f.call(f.base, f.owner.token, { id: saved.data.id, version: saved.data.version, title: "Fixture invoice", payload: { ...payload, payments: [{ key: "payment", date: f.today, amountMinor: 2001, reference: "" }] } })).status).toBe(400);
  expect((await f.call(f.base, f.helper.token)).data.records).toEqual([]);
});

it("saves a private report definition and rejects unusable ranges or accounts", async () => {
  const f = await fixture();
  const payload = { kind: "spending-report", period: "last-month", filters: { from: addDays(f.today, -10), to: f.today, tag: "travel" } };
  const saved = await f.call(f.base, f.owner.token, { title: "Travel expenses", payload });
  expect(saved.status).toBe(200);
  expect((await f.call(f.base, f.owner.token)).data.records).toEqual([expect.objectContaining({ payload })]);
  expect((await f.call(f.base, f.helper.token)).data.records).toEqual([]);
  expect((await f.call(f.base, f.owner.token, { title: "Bad range", payload: { ...payload, filters: { ...payload.filters, from: "1990-01-01" } } })).status).toBe(400);
  expect((await f.call(f.base, f.owner.token, { title: "Bad account", payload: { ...payload, filters: { ...payload.filters, accountId: "missing" } } })).status).toBe(404);
});

it("limits handoff files to the named verified member, expires access, and revokes persistently when a member leaves", async () => {
  const f = await fixture();
  const form = new FormData();
  form.set("file", new Blob(["Private instructions for fixture upload."]), "instructions.txt");
  const uploaded = await f.app.request(`${f.base}/documents`, { method: "POST", headers: { authorization: `Bearer ${f.owner.token}` }, body: form });
  expect(uploaded.status).toBe(201);
  const ownFiles = (await f.call(`${f.base}/documents`, f.owner.token)).data.documents;
  expect(ownFiles).toContainEqual(expect.objectContaining({ filename: "instructions.txt" }));
  expect((await f.call(`${f.base}/documents`, f.helper.token)).data.documents).toEqual([]);
  const payload = { kind: "handoff", recipientId: f.helper.id, expires: addDays(f.today, 2), tasks: [], contacts: "Agent", instructions: "Private instructions", documentIds: ["proof"] };
  const saved = await f.call(f.base, f.owner.token, { title: "Emergency bills", payload });
  expect(saved.status).toBe(200);
  const file = `${f.base}/${saved.data.id}/document/proof`;
  const helperList = (await f.call(f.base, f.helper.token)).data;
  expect(helperList.records).toEqual([expect.objectContaining({ owned: false, documents: [{ id: "proof", filename: "receipt.txt" }] })]);
  expect((await f.call(f.base, f.other.token)).data.records).toEqual([]);
  expect((await f.request(file, f.other.token)).status).toBe(404);
  const allowed = await f.request(file, f.helper.token);
  expect(allowed.headers.get("cache-control")).toBe("no-store");
  expect(await allowed.text()).toBe(f.evidence.toString());
  expect((await f.request(`${f.root}/physical-assets/documents/proof`, f.helper.token)).status).toBe(404);
  expect((await f.call(f.base, f.helper.token, { id: saved.data.id, version: 1, title: "Attempted edit", payload: { ...payload, recipientId: "", expires: "", documentIds: [] } })).status).toBe(409);
  await db.query("UPDATE planning_workspaces SET expires_on=$1 WHERE id=$2", [addDays(f.today, -1), saved.data.id]);
  expect((await f.request(file, f.helper.token)).status).toBe(404);
  await db.query("UPDATE planning_workspaces SET expires_on=$1 WHERE id=$2", [addDays(f.today, 2), saved.data.id]);
  expect((await f.request(`${f.root}/members/${f.helper.id}`, f.owner.token, undefined, "DELETE")).status).toBe(200);
  await db.query("INSERT INTO memberships(household_id,user_id,role,created_at) VALUES($1,$2,'readonly',$3)", [f.hid, f.helper.id, new Date().toISOString()]);
  expect((await f.request(file, f.helper.token)).status).toBe(404);
  expect((await f.call(f.base, f.owner.token)).data.records[0].payload.recipientId).toBe("");
});

it("keeps policies and claim evidence private, rejects stale saves and leaves the ledger untouched", async () => {
  const f = await fixture();
  const before = await db.query("SELECT * FROM transactions ORDER BY id");
  const policy = await f.call(f.base, f.owner.token, { title: "House", payload: { kind: "policy", insurer: "Fixture insurer", policyReference: "Test", contact: "", renews: "", deductibleMinor: 10000, limitMinor: 1000000, basis: "replacement", riders: "", notes: "" } });
  const claim = { kind: "claim", policyId: policy.data.id, incidentDate: f.today, reference: "Fixture claim", status: "preparing", expenseIds: [], reimbursementIds: [], notes: "Evidence only", items: [{ assetId: "fixture-asset", name: "Camera", serial: "R1", condition: "Owned", quantity: 1, resaleMinor: 50000, replacementMinor: 70000, valuationDate: f.today, documentIds: ["proof"] }] };
  const saved = await f.call(f.base, f.owner.token, { title: "Sample claim", payload: claim });
  expect(saved.status).toBe(200);
  const revised = await f.call(f.base, f.owner.token, { id: saved.data.id, version: 1, title: "Updated claim", payload: claim });
  expect(revised.data.version).toBe(2);
  expect((await f.call(f.base, f.owner.token, { id: saved.data.id, version: 1, title: "Stale copy", payload: claim })).status).toBe(409);
  const exportPath = `${f.base}/${saved.data.id}/evidence`;
  const archive = await f.request(exportPath, f.owner.token);
  const zip = Buffer.from(await archive.arrayBuffer());
  expect(archive.headers.get("content-type")).toBe("application/zip");
  expect(zip.readUInt32LE()).toBe(0x04034b50);
  expect(zip.readUInt32LE(zip.length - 22)).toBe(0x06054b50);
  expect(zip.readUInt16LE(zip.length - 12)).toBe(3);
  let central = zip.readUInt32LE(zip.length - 6);
  const names = [];
  for (let entry = 0; entry < 3; entry += 1) {
    expect(zip.readUInt32LE(central)).toBe(0x02014b50);
    const length = zip.readUInt16LE(central + 28), local = zip.readUInt32LE(central + 42);
    const filename = zip.subarray(central + 46, central + 46 + length).toString();
    expect(zip.subarray(local + 30, local + 30 + length).toString()).toBe(filename);
    names.push(filename);
    central += 46 + length;
  }
  expect(names).toEqual(["claim-summary.txt", "evidence.json", "evidence/1-receipt.txt"]);
  expect(zip.includes(f.evidence)).toBe(true);
  expect((await f.request(exportPath, f.other.token)).status).toBe(404);
  expect((await f.call(f.base, f.other.token)).data.records).toEqual([]);
  expect(await db.query("SELECT * FROM transactions ORDER BY id")).toEqual(before);
});

it("loads account-scoped cash snapshots and uses only visible statement evidence", async () => {
  const f = await fixture();
  const account = await f.call(`${f.root}/accounts`, f.owner.token, { name: "Private checking fixture", kind: "checking", visibility: "private", spaceId: f.spaceId, openingBalanceMinor: 80000, openingDate: f.today });
  expect(account.status).toBe(201);
  const visible = await f.call(`${f.base}/snapshot?accountId=${account.data.id}`, f.owner.token);
  expect(visible.data.startingMinor).toBe(80000);
  expect((await f.call(`${f.base}/snapshot?accountId=${account.data.id}`, f.other.token)).status).toBe(404);
  const verification = await f.call(`${f.base}/verification?year=${f.today.slice(0, 4)}`, f.other.token);
  expect(verification.status).toBe(200);
  expect(JSON.stringify(verification.data)).not.toContain("Private checking fixture");
});

it("persists a payment checklist and a multi-event scenario separately with no ledger writes", async () => {
  const f = await fixture();
  const cash = (await f.call(`${f.root}/accounts`, f.owner.token, { name: "Checking fixture", kind: "checking", spaceId: f.spaceId, openingBalanceMinor: 18000, openingDate: f.today })).data.id;
  const before = await db.query("SELECT * FROM transactions ORDER BY id");
  const tasks = [{ key: "water", label: "Pay water", date: f.today, owner: "Owner", done: false, amountMinor: 3500 }];
  expect((await f.call(f.base, f.owner.token, { title: "Payday", payload: { kind: "payments", accountId: cash, days: 45, bufferMinor: 5000, essentialsMinor: 2000, useExpectedPay: false, rules: [], goal: "fees", tasks } })).status).toBe(200);
  const changes = [
    { key: "repair", label: "Repair", date: f.today, amountMinor: -25000, kind: "expense" },
    { key: "pay", label: "Expected pay", date: addDays(f.today, 5), amountMinor: 40000, kind: "income" },
  ];
  expect((await f.call(f.base, f.owner.token, { title: "Scenario", payload: { kind: "scenario", accountId: cash, days: 60, includeExpectedIncome: true, changes, tasks: [] } })).status).toBe(200);
  const list = (await f.call(f.base, f.owner.token)).data.records;
  expect(list.find((record: { title: string }) => record.title === "Payday").payload.tasks).toEqual(tasks);
  expect(list.find((record: { title: string }) => record.title === "Scenario").payload.changes).toEqual(changes);
  expect(await db.query("SELECT * FROM transactions ORDER BY id")).toEqual(before);
});
