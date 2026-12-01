import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http.js";
import { openMemoryDatabase, type Database } from "../src/db.js";
import { textPdf } from "../src/pdf.js";
import sharp from "sharp";

let db: Database;

afterEach(async () => {
  await db?.close();
});

async function app() {
  db = await openMemoryDatabase();
  return createApp(db);
}

async function json(res: Response) {
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function auth(token: string) {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function household(api: Awaited<ReturnType<typeof app>>, email: string) {
  const registered = await json(await api.request("/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "correct-horse", displayName: email, householdName: email }),
  }));
  const token = registered.body.token as string;
  const hid = (await json(await api.request("/api/households", { headers: auth(token) }))).body.households[0].id as string;
  const dash = await json(await api.request(`/api/households/${hid}/dashboard?asOf=2026-11-20`, { headers: auth(token) }));
  return { token, hid, spaceId: dash.body.spaceId as string, dash: dash.body };
}

const csv = [
  "Date,Payee,Amount,Splits,Notes,Tags,Balance,Original Description,Check Number",
  "2026-11-02,Market,-8.80,Groceries:5.50|Household:3.30,weekly shop,food|home,91.20,MARKET 123,1002",
  "2026-11-03,Payroll,12.00,Paychecks:12.00,salary,,,ACME PAY,",
].join("\n");

describe("guided import", () => {
  it("imports selected posted Apple Wallet rows and identifies the same rows on the next review",async()=>{
    const api=await app(), home=await household(api,"apple-wallet-import@example.com");
    const post=async (path:string,body:object)=>json(await api.request(`/api/households/${home.hid}${path}`,{
      method:"POST",headers:auth(home.token),body:JSON.stringify(body),
    }));
    const accountId=(await post("/accounts",{spaceId:home.spaceId,name:"Wallet ledger",kind:"checking",onBudget:true})).body.id;
    const text=["Date,Payee,Debit,Credit,Currency,Transaction ID",
      '"2026-11-12","Market, Inc.","15.00","","USD","applewallet:8903d31a-f1b4-405e-88b1-607f47435c00"',
      '"2026-11-13","Refund","","2.00","USD","applewallet:8903d31a-f1b4-405e-88b1-607f47435c01"',
    ].join("\n");
    const review=()=>post("/import/preview",{spaceId:home.spaceId,accountId,format:"csv",text});
    const preview=await review();
    expect(preview.status).toBe(200);
    expect(preview.body.rows).toMatchObject([{rowNumber:2,amountMinor:-1500,duplicate:false},{rowNumber:3,amountMinor:200,duplicate:false}]);
    const path=`/import/${preview.body.batchId}/commit`;
    expect((await post(path,{accountId,rowNumbers:[2]})).body).toMatchObject({created:1});
    expect((await post(path,{accountId,rowNumbers:[2]})).body).toMatchObject({duplicate:true});
    expect((await review()).body.rows).toMatchObject([{rowNumber:2,duplicate:true},{rowNumber:3,duplicate:false}]);
  });
  it("reads an overlapping screenshot and PDF into one account with the original row identities", async () => {
    const api = await app(), home = await household(api, "statement-images@example.com");
    const post = async (path: string, body: object) => json(await api.request("/api/households/" + home.hid + path, {method:"POST", headers:auth(home.token), body:JSON.stringify(body)}));
    const accountId = (await post("/accounts", {spaceId:home.spaceId, name:"Joint", kind:"checking", onBudget:true})).body.id;
    const photo = await sharp(Buffer.from('<svg width="1100" height="240" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="white"/><g font-family="Arial, sans-serif" font-size="32" fill="black"><text x="40" y="70">11/12/2026 Market -15.00</text><text x="40" y="145">11/13/2026 Library -20.00</text></g></svg>')).png().toBuffer();
    const pdf = textPdf("Account statement November 2026",["11/13/2026 Library -20.00","11/14/2026 Payroll +47.00"]);
    type DraftRow = {date:string;payee:string;amount:string;sourceRowId:string};
    async function read(bytes:Buffer):Promise<DraftRow[]> {
      const reply = await post("/import/statement-pdf", {accountId,year:2026,data:bytes.toString("base64")});
      expect(reply.status,reply.body.error).toBe(200);
      return reply.body.rows;
    }
    const imageRows = await read(photo), pdfRows = await read(pdf);
    expect(imageRows.map(r=>[r.date,r.amount])).toEqual([["2026-11-12","-15.00"],["2026-11-13","-20.00"]]);
    const joined = [...imageRows, ...pdfRows, ...imageRows];
    const text = ["Date,Payee,Amount,Statement row ID", ...joined.map(r=>[r.date,r.payee,r.amount,r.sourceRowId].join(","))].join("\n");
    const preview = (await post("/import/preview", {spaceId:home.spaceId,accountId,format:"csv",text})).body;
    expect(preview.groups.map((g:{duplicate:boolean,possibleMatch:boolean})=>[g.duplicate,g.possibleMatch])).toEqual([
      [false,false],[false,false],[false,true],[false,false],[true,false],[true,false],
    ]);
    expect((await post("/import/"+preview.batchId+"/commit",{accountId,rowNumbers:[2,3,4,5,6,7]})).body).toMatchObject({created:3,skipped:3,heldForReview:1});
    expect(Number((await db.query("SELECT SUM(amount_minor) AS total FROM transactions WHERE account_id=$1 AND deleted=0",[accountId]))[0].total)).toBe(1200);
  });
  it("rechecks overlaps across uploaders, retains new rows, and requires an individual decision for identical purchases", async () => {
    const api = await app();
    const owner = await household(api, "overlap-owner@example.com");
    const editor = await household(api, "overlap-editor@example.com");
    const [user] = await db.query("SELECT id FROM users WHERE email=$1", ["overlap-editor@example.com"]);
    await db.query("INSERT INTO memberships(household_id,user_id,role,created_at) VALUES($1,$2,'editor',$3)", [owner.hid, user.id, new Date().toISOString()]);
    const post = async (token: string, url: string, data: object) => json(await api.request("/api/households/" + owner.hid + url, {
      method: "POST", headers: auth(token), body: JSON.stringify(data),
    }));
    const account = (await post(owner.token, "/accounts", { spaceId: owner.spaceId, name: "Joint checking", kind: "checking", visibility: "shared", onBudget: true })).body.id;
    const preview = async (token: string, text: string, accountId = account) =>
      (await post(token, "/import/preview", { spaceId: owner.spaceId, format: "csv", accountId, text })).body;
    const save = (token: string, batch: {batchId: string}, rowNumbers: number[], keepMatches = {}) =>
      post(token, "/import/" + batch.batchId + "/commit", { accountId: account, rowNumbers, keepMatches });
    const doc = (source: string, n: number, payee: string, amount: string) =>
      ["2026-11-12", payee, amount, source.repeat(64) + ":" + n].join(",");
    const header = "Date,Payee,Amount,Statement row ID";
    const screenshot = [header, doc("a", 1, "Foodland", "-15.00"), doc("a", 2, "Library", "-2.00")].join("\n");
    const statement = [header, doc("b", 1, "POS DEBIT F00dland", "-15.00"), doc("b", 2, "Fuel", "-28.00")].join("\n");
    const first = await preview(owner.token, screenshot);
    const stale = await preview(editor.token, statement);
    expect(stale.rows.every((r: {possibleMatch: boolean}) => !r.possibleMatch)).toBe(true);
    expect((await save(owner.token, first, [2,3])).body.created).toBe(2);
    const checked = await save(editor.token, stale, [2,3]);
    expect(checked.body).toMatchObject({created: 1, skipped: 1, heldForReview: 1});
    expect((await save(editor.token, stale, [2,3])).body).toMatchObject({created: 1, duplicate: true});
    const again = await preview(editor.token, screenshot);
    expect(again.groups.every((g: {duplicate:boolean}) => g.duplicate)).toBe(true);
    expect((await save(editor.token, again, [2,3])).body.created).toBe(0);

    const identical = [header, doc("c", 1, "Food-land", "-15.00"), doc("c", 2, "Food-land", "-15.00"), doc("c", 2, "Food-land", "-15.00"), doc("c", 3, "Foodland", "+15.00")].join("\n");
    const review = await preview(editor.token, identical);
    expect(review.groups.map((g: {duplicate:boolean;possibleMatch:boolean}) => [g.duplicate,g.possibleMatch])).toEqual([[false,true],[false,true],[true,false],[false,false]]);
    const genuine = review.groups[1];
    expect((await save(editor.token, review, [2,3,4,5], {[genuine.groupKey]: genuine.matchToken})).body).toMatchObject({created: 2, skipped: 2, heldForReview: 1});
    const balances = await db.query("SELECT amount_minor AS amount FROM transactions WHERE account_id=$1 AND deleted=0 ORDER BY amount_minor", [account]);
    expect(balances.map(r => Number(r.amount))).toEqual([-2800,-1500,-1500,-200,1500]);

    const ids = "Date,Payee,Amount,Transaction ID\n2026-11-13,Cafe,-5.00,a01\n2026-11-13,Cafe,-5.00,a02";
    const sameDay = await preview(owner.token, ids);
    expect(sameDay.groups.every((g: {possibleMatch:boolean}) => !g.possibleMatch)).toBe(true);
    const secondCopy = await preview(editor.token, ids);
    const concurrent = await Promise.all([save(owner.token, sameDay, [2,3]), save(editor.token, secondCopy, [2,3])]);
    expect(concurrent.map(s => s.body.created).sort()).toEqual([0,2]);
    const other = (await post(owner.token, "/accounts", { spaceId: owner.spaceId, name: "Second checking", kind:"checking", visibility:"shared", onBudget:true })).body.id;
    expect((await preview(editor.token, screenshot, other)).groups.every((g: {possibleMatch:boolean;duplicate:boolean}) => !g.duplicate && !g.possibleMatch)).toBe(true);
    const bank = (await post(owner.token, "/transactions", {accountId:account,spaceId:owner.spaceId,date:"2026-11-12",type:"expense",amountMinor:-200,payee:"Library",providerTransactionId:"bank-library-1"})).body;
    const [fileTxn] = await db.query("SELECT id,provider_transaction_id FROM transactions WHERE account_id=$1 AND payee='Library' AND provider_transaction_id IS NULL", [account]);
    const matched = await post(owner.token, "/transactions/"+bank.id+"/match", {otherId:fileTxn.id});
    expect(matched.status).toBe(200);
    expect((await preview(editor.token, screenshot)).groups[1].duplicate).toBe(true);
    const backup = await json(await api.request("/api/households/"+owner.hid+"/backup", {headers:auth(owner.token)}));
    expect(backup.body.transaction_import_sources).toContainEqual({transaction_id:bank.id,source_row_id:"a".repeat(64)+":2"});
  });
  it("retains every bank column, scopes CSV ids to an account, and protects private source details", async () => {
    const api = await app();
    const home = await household(api, "bank-import@example.com");
    const path = `/api/households/${home.hid}`;
    const post = async (url: string, body: unknown) => json(await api.request(path + url, { method: "POST", headers: auth(home.token), body: JSON.stringify(body) }));
    const account = await post("/accounts", { spaceId: home.spaceId, name: "Bank", kind: "checking", onBudget: true, openingBalanceMinor: 10000, openingDate: "2026-11-01", visibility: "private" });
    const otherAccount = await post("/accounts", { spaceId: home.spaceId, name: "Second bank", kind: "checking", onBudget: true, openingBalanceMinor: 0, openingDate: "2026-11-01", visibility: "private" });
    const columns = ["Transaction ID", "Posting Date", "Effective Date", "Transaction Type", "Posting Status", "Amount", "Check Number", "Reference Number", "Description", "Transaction Category", "Type", "Balance", "Memo", "Extended Description"];
    const values = ["001,002", "11/14/2026", "", "Check", "Posted", "-12.34000", "0007", "000009", "Sample shop", "Shopping", "", "987.66000", "keep this", "Sample extended description"];
    const text = [columns, values].map((row) => row.map((cell) => `"${cell}"`).join(",")).join("\n");
    const before = await db.query(`SELECT count(*) AS n FROM transactions WHERE household_id = $1`, [home.hid]);
    const preview = await post("/import/preview", { spaceId: home.spaceId, accountId: account.body.id, format: "csv", text });
    expect(preview.status).toBe(200);
    expect(preview.body.rows[0].errors).toEqual([]);
    expect(preview.body.columnCoverage).toHaveLength(14);
    expect(await db.query(`SELECT count(*) AS n FROM transactions WHERE household_id = $1`, [home.hid])).toEqual(before);
    const commit = await post(`/import/${preview.body.batchId}/commit`, { accountId: account.body.id, rowNumbers: [2] });
    expect(commit.status).toBe(200);
    expect(commit.body.created).toBe(1);
    const txnId = commit.body.transactionIds[0];
    const source = await json(await api.request(`${path}/transactions/${txnId}/import-source`, { headers: auth(home.token) }));
    expect(source.body.rows[0].cells).toEqual(columns.map((column, i) => ({ column, value: values[i] })));
    const ledger = await db.query(`SELECT amount_minor, bank_status, check_number, original_description FROM transactions WHERE id = $1`, [txnId]);
    expect(ledger[0]).toMatchObject({ amount_minor: -1234, bank_status: "posted", check_number: "0007", original_description: values[13] });
    const repreview = await post("/import/preview", { spaceId: home.spaceId, accountId: account.body.id, format: "csv", text });
    expect(repreview.body.rows[0].duplicate).toBe(true);
    const again = await post(`/import/${repreview.body.batchId}/commit`, { accountId: account.body.id, rowNumbers: [2] });
    expect(again.body.created).toBe(0);
    const different = await post("/import/preview", { spaceId: home.spaceId, accountId: otherAccount.body.id, format: "csv", text });
    expect(different.body.rows[0].duplicate).toBe(false);
    expect((await post(`/import/${different.body.batchId}/commit`, { accountId: otherAccount.body.id, rowNumbers: [2] })).body.created).toBe(1);
    // Give another person membership without access to the private source account.
    const outsider = await household(api, "bank-viewer@example.com");
    const users = await db.query(`SELECT id FROM users WHERE email = $1`, ["bank-viewer@example.com"]);
    await db.query(`INSERT INTO memberships (household_id, user_id, role, created_at) VALUES ($1,$2,'editor',$3)`, [home.hid, users[0].id, new Date().toISOString()]);
    expect((await json(await api.request(`${path}/transactions/${txnId}/import-source`, { headers: auth(outsider.token) }))).status).toBe(404);
    const hiddenPreview = await json(await api.request(`${path}/import/preview`, { method: "POST", headers: auth(outsider.token), body: JSON.stringify({ spaceId: home.spaceId, format: "csv", text }) }));
    // Neither private bank record is revealed by a duplicate or similarity hint.
    expect(hiddenPreview.body.rows[0].duplicate).toBe(false);
    expect(hiddenPreview.body.rows[0].possibleMatch).toBe(false);
  });

  it("estimates new and historical imports without changing the posted spending or review state", async () => {
    const api = await app();
    const home = await household(api, "category-estimate@example.com");
    const path = `/api/households/${home.hid}`;
    const post = async (url: string, body: unknown) =>
      json(await api.request(path + url, { method: "POST", headers: auth(home.token), body: JSON.stringify(body) }));
    const account = await post("/accounts", { spaceId: home.spaceId, name: "Bank", kind: "checking", onBudget: true, openingBalanceMinor: 10000, openingDate: "2026-01-01" });
    const fallBack = home.dash.buckets.find((bucket: { name: string }) => bucket.name === "Groceries").id;
    const text = [
      "Date Posted,Description,Transaction Amount,Transaction Category",
      "2026-01-10,POS FOODLAND 4321,−12.00,Groceries",
      "2026-12-18,Mystery merchant,7.00-,",
      "2026-06-10,Zelle Example,-3.00,",
      "2025-12-01,Older purchase,-2.00,",
    ].join("\n");
    const preview = await post("/import/preview", { spaceId: home.spaceId, accountId: account.body.id, format: "csv", text });
    const done = await post(`/import/${preview.body.batchId}/commit`, { accountId: account.body.id, rowNumbers: [2, 3, 4, 5] });
    expect(done.body.created).toBe(4);
    const [recent, unknown, ambiguous, older] = done.body.transactionIds;
    expect((await db.query("SELECT bucket_id FROM splits WHERE transaction_id = $1", [recent]))[0].bucket_id).toBe(fallBack);
    const reassess = "/transactions/categorization";
    const options = { year: 2026, expenseFallback: fallBack };
    const plan = await post(reassess, options);
    expect(plan.body).toMatchObject({ imported: 3, unreviewed: 3, eligible: 2, remaining: 1, proposed: 1 });
    expect(await db.query("SELECT * FROM splits WHERE transaction_id = $1", [unknown])).toEqual([]);
    const reportPath = `${path}/reports/spending-detail?from=2026-01-01&to=2026-12-31`;
    const before = await json(await api.request(reportPath, { headers: auth(home.token) }));
    expect(before.body.summary).toMatchObject({ netMinor: 2200, count: 3, needsReviewCount: 3, uncategorizedCount: 2 });
    expect((await post(reassess, { ...options, confirm: plan.body.token })).body.applied).toBe(1);
    expect((await post(reassess, { ...options, confirm: plan.body.token })).status).toBe(409);
    expect((await db.query("SELECT bucket_id FROM splits WHERE transaction_id = $1", [unknown]))[0].bucket_id).toBe(fallBack);
    expect(await db.query("SELECT * FROM splits WHERE transaction_id IN ($1, $2)", [ambiguous, older])).toEqual([]);
    const after = await json(await api.request(reportPath, { headers: auth(home.token) }));
    expect(after.body.summary).toMatchObject({ netMinor: 2200, count: 3, needsReviewCount: 3, uncategorizedCount: 1 });
    const fuel=await post("/buckets",{spaceId:home.spaceId,name:"Auto fuel",group:"Transport",kind:"expense"});
    expect(fuel.status).toBe(201);
    await db.query("UPDATE transactions SET payee='SAMS CLUB #6789 FUEL' WHERE id=$1",[unknown]);
    const improved=await post(reassess,options);
    expect(improved.body.impacts).toContainEqual({currency:"USD",from:fallBack,to:fuel.body.id,totalMinor:700,count:1});
    expect((await post(reassess,{...options,confirm:improved.body.token})).body.applied).toBe(1);
    await db.query("UPDATE transactions SET category_locked=1 WHERE id=$1",[unknown]);
    expect((await post(reassess,options)).body.proposed).toBe(0);
    expect((await json(await api.request(reportPath,{headers:auth(home.token)}))).body.summary.netMinor).toBe(2200);
  });

  it("requires an explicit transfer decision and does not count transfers as spending", async () => {
    const api = await app();
    const home = await household(api, "bank-transfers@example.com");
    const path = `/api/households/${home.hid}`;
    const post = async (url: string, body: unknown) => json(await api.request(path + url, { method: "POST", headers: auth(home.token), body: JSON.stringify(body) }));
    const a = await post("/accounts", { spaceId: home.spaceId, name: "Checking", kind: "checking", onBudget: true, openingBalanceMinor: 10000, openingDate: "2026-11-01" });
    const b = await post("/accounts", { spaceId: home.spaceId, name: "Savings", kind: "savings", onBudget: true, openingBalanceMinor: 0, openingDate: "2026-11-01" });
    const preview = await post("/import/preview", { spaceId: home.spaceId, accountId: a.body.id, format: "csv", text: "Transaction ID,Posting Date,Amount,Transaction Category,Description\nmove-1,11/14/2026,-10.00000,Transfers,Savings transfer" });
    const commitPath = `/import/${preview.body.batchId}/commit`;
    expect((await post(commitPath, { accountId: a.body.id, rowNumbers: [2] })).status).toBe(400);
    expect((await post(commitPath, { accountId: a.body.id, rowNumbers: [2], transferChoices: { "row:2": a.body.id } })).status).toBe(400);
    const done = await post(commitPath, { accountId: a.body.id, rowNumbers: [2], transferChoices: { "row:2": b.body.id } });
    expect(done.status).toBe(200);
    expect((await db.query(`SELECT type, counter_account_id FROM transactions WHERE id = $1`, [done.body.transactionIds[0]]))[0]).toMatchObject({ type: "transfer", counter_account_id: b.body.id });
    const dashboard = await json(await api.request(`${path}/dashboard?asOf=2026-11-20`, { headers: auth(home.token) }));
    expect(dashboard.body.budget.cashPoolMinor).toBe(10000);
    expect(dashboard.body.budget.spendingMinor).toBe(0);
  });

  it("previews without posting, confirms one split expense, and a retry does not duplicate it", async () => {
    const api = await app();
    const home = await household(api, "import@example.com");
    const account = await json(await api.request(`/api/households/${home.hid}/accounts`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ spaceId: home.spaceId, name: "Checking", kind: "checking", onBudget: true, openingBalanceMinor: 10000, openingDate: "2026-11-01" }),
    }));
    const before = await json(await api.request(`/api/households/${home.hid}/dashboard?asOf=2026-11-20`, { headers: auth(home.token) }));
    const preview = await json(await api.request(`/api/households/${home.hid}/import/preview`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ spaceId: home.spaceId, format: "csv", text: csv }),
    }));
    expect(preview.status).toBe(200);
    expect(preview.body.note).toContain("Nothing was posted");
    expect(preview.body.note).toContain("not a lossless");
    expect(preview.body.balances[0].balanceMinor).toBe(9120);
    expect(preview.body.groups[0].splits).toHaveLength(2);
    expect(preview.body.categories.find((item: { name: string }) => item.name === "Groceries").match.name).toBe("Groceries");
    const during = await json(await api.request(`/api/households/${home.hid}/dashboard?asOf=2026-11-20`, { headers: auth(home.token) }));
    expect(during.body.budget.cashPoolMinor).toBe(before.body.budget.cashPoolMinor);
    expect(during.body.budget.spendingMinor).toBe(before.body.budget.spendingMinor);
    const rowNumbers = preview.body.groups.filter((group: { errors: string[] }) => !group.errors.length).flatMap((group: { rowNumbers: number[] }) => group.rowNumbers);
    const committed = await json(await api.request(`/api/households/${home.hid}/import/${preview.body.batchId}/commit`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ accountId: account.body.id, rowNumbers }),
    }));
    expect(committed.status).toBe(200);
    expect(committed.body.created).toBe(2);
    expect(committed.body.duplicate).toBe(false);
    const again = await json(await api.request(`/api/households/${home.hid}/import/${preview.body.batchId}/commit`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ accountId: account.body.id, rowNumbers }),
    }));
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    expect(again.body.created).toBe(2);
    const recent = await json(await api.request(`/api/households/${home.hid}/import/recent?spaceId=${home.spaceId}`, { headers: auth(home.token) }));
    expect(recent.body.batch.id).toBe(preview.body.batchId);
    expect(recent.body.batch.status).toBe("committed");
    expect(recent.body.batch.commit.rowNumbers).toEqual(rowNumbers);
    const changed = await json(await api.request(`/api/households/${home.hid}/import/${preview.body.batchId}/commit`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ accountId: account.body.id, rowNumbers: [rowNumbers[0]] }),
    }));
    expect(changed.status).toBe(409);
    const list = await json(await api.request(`/api/households/${home.hid}/transactions?limit=20`, { headers: auth(home.token) }));
    const market = list.body.transactions.find((txn: { payee: string }) => txn.payee === "Market");
    expect(market.amountMinor).toBe(-880);
    expect(market.notes).toBe("weekly shop");
    expect([...market.tags].sort()).toEqual(["food", "home"]);
    expect(market.checkNumber).toBe("1002");
    expect(market.originalDescription).toBe("MARKET 123");
    expect(market.splits.map((split: { amountMinor: number }) => split.amountMinor).sort()).toEqual([330, 550]);
    expect(list.body.transactions.filter((txn: { payee: string }) => txn.payee === "Market")).toHaveLength(1);
    const spending = await json(await api.request(`/api/households/${home.hid}/reports/spending?asOf=2026-11-20&from=2026-11-01&to=2026-11-30`, { headers: auth(home.token) }));
    expect(spending.body.totalMinor).toBe(880);
    const byName = Object.fromEntries(spending.body.rows.map((row: { label: string; amountMinor: number }) => [row.label, row.amountMinor]));
    expect(byName.Groceries).toBe(550);
    expect(byName.Household).toBe(330);
    const after = await json(await api.request(`/api/households/${home.hid}/dashboard?asOf=2026-11-20`, { headers: auth(home.token) }));
    expect(after.body.budget.cashPoolMinor).toBe(before.body.budget.cashPoolMinor + 1200 - 880);
    expect(after.body.budget.readyToAssignMinor).toBe(before.body.budget.readyToAssignMinor + 1200);
    expect(after.body.budget.spendingMinor).toBe(880);
    const undone = await json(await api.request(`/api/households/${home.hid}/import/${preview.body.batchId}/revert`, { method: "POST", headers: auth(home.token) }));
    expect(undone.body.reverted).toBe(2);
    const restored = await json(await api.request(`/api/households/${home.hid}/dashboard?asOf=2026-11-20`, { headers: auth(home.token) }));
    expect(restored.body.budget.cashPoolMinor).toBe(before.body.budget.cashPoolMinor);
    expect(restored.body.budget.spendingMinor).toBe(0);
    const twice = await json(await api.request(`/api/households/${home.hid}/import/${preview.body.batchId}/revert`, { method: "POST", headers: auth(home.token) }));
    expect(twice.body.already).toBe(true);
    const blocked = await json(await api.request(`/api/households/${home.hid}/import/${preview.body.batchId}/commit`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ accountId: account.body.id, rowNumbers }),
    }));
    expect(blocked.status).toBe(409);
  });

  it("refuses an unmapped category, creates a missing one, and keeps an edited or reconciled row", async () => {
    const api = await app();
    const home = await household(api, "import-map@example.com");
    const account = await json(await api.request(`/api/households/${home.hid}/accounts`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ spaceId: home.spaceId, name: "Checking", kind: "checking", onBudget: true, openingBalanceMinor: 5000, openingDate: "2026-11-01" }),
    }));
    const other = await household(api, "import-other@example.com");
    const foreign = await json(await api.request(`/api/households/${other.hid}/dashboard?asOf=2026-11-20`, { headers: auth(other.token) }));
    const foreignBucket = foreign.body.buckets.find((bucket: { name: string }) => bucket.name === "Groceries").id;
    const pets = "Date,Description,Amount,Category\n2026-11-04,Vet,-6.00,Pets\n";
    const preview = await json(await api.request(`/api/households/${home.hid}/import/preview`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ spaceId: home.spaceId, format: "csv", profile: "mint", text: pets }),
    }));
    const rows = preview.body.rows.map((row: { rowNumber: number }) => row.rowNumber);
    const unmapped = await json(await api.request(`/api/households/${home.hid}/import/${preview.body.batchId}/commit`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ accountId: account.body.id, rowNumbers: rows }),
    }));
    expect(unmapped.status).toBe(400);
    expect(unmapped.body.error).toContain("Pets");
    const wrong = await json(await api.request(`/api/households/${home.hid}/import/${preview.body.batchId}/commit`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ accountId: account.body.id, rowNumbers: rows, categoryMap: { Pets: foreignBucket } }),
    }));
    expect(wrong.status).toBe(400);
    const created = await json(await api.request(`/api/households/${home.hid}/import/${preview.body.batchId}/commit`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ accountId: account.body.id, rowNumbers: rows, createMissingCategories: true }),
    }));
    expect(created.status).toBe(200);
    expect(created.body.createdCategories[0].name).toBe("Pets");
    const listed = await json(await api.request(`/api/households/${home.hid}/transactions?limit=20`, { headers: auth(home.token) }));
    const vet = listed.body.transactions.find((txn: { payee: string }) => txn.payee === "Vet");
    await json(await api.request(`/api/households/${home.hid}/transactions/${vet.id}`, {
      method: "PATCH", headers: auth(home.token),
      body: JSON.stringify({ version: vet.version, notes: "edited after import" }),
    }));
    const kept = await json(await api.request(`/api/households/${home.hid}/import/${preview.body.batchId}/revert`, { method: "POST", headers: auth(home.token) }));
    expect(kept.body.reverted).toBe(0);
    expect(kept.body.kept[0].reason).toContain("edited");
    const still = await json(await api.request(`/api/households/${home.hid}/transactions?limit=20`, { headers: auth(home.token) }));
    expect(still.body.transactions.some((txn: { payee: string }) => txn.payee === "Vet")).toBe(true);

    const second = await json(await api.request(`/api/households/${home.hid}/import/preview`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ spaceId: home.spaceId, format: "csv", text: "Date,Payee,Amount,Category\n2026-11-05,Lock,-2.00,Groceries\n" }),
    }));
    const lockedRows = second.body.rows.map((row: { rowNumber: number }) => row.rowNumber);
    const posted = await json(await api.request(`/api/households/${home.hid}/import/${second.body.batchId}/commit`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ accountId: account.body.id, rowNumbers: lockedRows }),
    }));
    expect(posted.body.created).toBe(1);
    const txns = await json(await api.request(`/api/households/${home.hid}/transactions?limit=20`, { headers: auth(home.token) }));
    const lock = txns.body.transactions.find((txn: { payee: string }) => txn.payee === "Lock");
    await db.query(`UPDATE transactions SET reconciled = 1, locked = 1 WHERE id = $1`, [lock.id]);
    const protectedRow = await json(await api.request(`/api/households/${home.hid}/import/${second.body.batchId}/revert`, { method: "POST", headers: auth(home.token) }));
    expect(protectedRow.body.reverted).toBe(0);
    expect(protectedRow.body.kept[0].reason).toContain("reconciled");
    const currency = await json(await api.request(`/api/households/${home.hid}/import/preview`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ spaceId: home.spaceId, format: "csv", text: "Date,Payee,Amount,Currency\n2026-11-06,Euro,-1.00,EUR\n" }),
    }));
    const rejected = await json(await api.request(`/api/households/${home.hid}/import/${currency.body.batchId}/commit`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ accountId: account.body.id, rowNumbers: [currency.body.rows[0].rowNumber] }),
    }));
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toContain("does not convert");
    const partial = [
      "Date,Payee,Amount,Category,Split Group",
      "2026-11-07,Store,-5.00,Groceries,g1",
      "2026-11-07,Store,-3.00,Household,g1",
    ].join("\n");
    const grouped = await json(await api.request(`/api/households/${home.hid}/import/preview`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ spaceId: home.spaceId, format: "csv", text: partial }),
    }));
    expect(grouped.body.groups).toHaveLength(1);
    const half = await json(await api.request(`/api/households/${home.hid}/import/${grouped.body.batchId}/commit`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ accountId: account.body.id, rowNumbers: [grouped.body.rows[0].rowNumber] }),
    }));
    expect(half.status).toBe(400);
    expect(half.body.error).toContain("every line");
  });

  it("does not import a provider id twice and explains a QIF split", async () => {
    const api = await app();
    const home = await household(api, "import-ofx@example.com");
    const account = await json(await api.request(`/api/households/${home.hid}/accounts`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ spaceId: home.spaceId, name: "Checking", kind: "checking", onBudget: true, openingBalanceMinor: 8000, openingDate: "2026-11-01" }),
    }));
    const ofx = "<OFX><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261102<TRNAMT>-8.00<FITID>bank-1<NAME>Cafe<MEMO>note</STMTTRN></OFX>";
    const preview = await json(await api.request(`/api/households/${home.hid}/import/preview`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ spaceId: home.spaceId, format: "ofx", text: ofx }),
    }));
    expect(preview.body.explanations.join(" ")).toContain("no categories");
    const first = await json(await api.request(`/api/households/${home.hid}/import/${preview.body.batchId}/commit`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ accountId: account.body.id, rowNumbers: [preview.body.rows[0].rowNumber] }),
    }));
    expect(first.body.created).toBe(1);
    const secondPreview = await json(await api.request(`/api/households/${home.hid}/import/preview`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ spaceId: home.spaceId, format: "ofx", text: ofx }),
    }));
    expect(secondPreview.body.rows[0].duplicate).toBe(true);
    const second = await json(await api.request(`/api/households/${home.hid}/import/${secondPreview.body.batchId}/commit`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ accountId: account.body.id, rowNumbers: [secondPreview.body.rows[0].rowNumber] }),
    }));
    expect(second.body.created).toBe(0);
    const list = await json(await api.request(`/api/households/${home.hid}/transactions?limit=20`, { headers: auth(home.token) }));
    const cafes = list.body.transactions.filter((txn: { providerTransactionId?: string }) => txn.providerTransactionId === "bank-1");
    expect(cafes).toHaveLength(1);
    expect(cafes[0].notes).toBe("note");
    const qif = "D11/02/2026\nPMarket\nT-8.80\nMweekly\nLSplit\nSGroceries\n$-5.50\nSHousehold\n$-3.30\n^\n";
    const qifPreview = await json(await api.request(`/api/households/${home.hid}/import/preview`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ spaceId: home.spaceId, format: "qif", text: qif }),
    }));
    const qifCommit = await json(await api.request(`/api/households/${home.hid}/import/${qifPreview.body.batchId}/commit`, {
      method: "POST", headers: auth(home.token),
      body: JSON.stringify({ accountId: account.body.id, rowNumbers: qifPreview.body.rows.map((row: { rowNumber: number }) => row.rowNumber) }),
    }));
    expect(qifCommit.body.created).toBe(1);
    const spending = await json(await api.request(`/api/households/${home.hid}/reports/spending?asOf=2026-11-20&from=2026-11-01&to=2026-11-30`, { headers: auth(home.token) }));
    const groceries = spending.body.rows.find((row: { label: string }) => row.label === "Groceries");
    const householdRow = spending.body.rows.find((row: { label: string }) => row.label === "Household");
    expect(groceries.amountMinor).toBe(550);
    expect(householdRow.amountMinor).toBe(330);
  });
});
