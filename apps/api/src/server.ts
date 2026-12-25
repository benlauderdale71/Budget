import { serve } from "@hono/node-server";
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { recordFillPoll, runDueFills } from "./fills.js";
import { createApp, demoLoginAllowed } from "./http.js";
import { openDatabase } from "./db.js";
import { ensureDemo } from "./seed.js";
import { contentType, resolveStaticFile, resolveWebRoot } from "./paths.js";
import { shouldServeAppShell } from "./static-fallback.js";
import { flushAccountMail, mailConfigured } from "./providers/mail.js";
import { fcmConfigured } from "./providers/fcm.js";
import { runRemoteAlerts } from "./alerts.js";
import { mountMarketPulse } from "./market-session.js";
import { captureDuePortfolios } from "./portfolio-capture.js";
import { revalueDueAssets } from "./scheduled-asset-values.js";
import { queueDueCreditReviewReminders } from "./credit-reviews.js";
import { walletReaders } from "./providers/coinbase-wallet.js";
import { pollWalletProviders } from "./providers/wallet-sync.js";

const db = await openDatabase();
if (process.env.SEED_DEMO !== "false") await ensureDemo(db);
const app = createApp(db);
mountMarketPulse(app, db);
const port = Number(process.env.PORT ?? 8787);
const webRoot = resolveWebRoot({
  moduleDir: dirname(fileURLToPath(import.meta.url)),
  configured: process.env.BUDGETCENTS_WEB,
});

app.use("*", async (c, next) => {
  if (c.req.path.startsWith("/api")) return next();
  const url = new URL(c.req.url);
  const resolved = resolveStaticFile(webRoot, url.pathname);
  if (!resolved.allowed) return c.text("Not found", 404);
  const send = async (filePath: string) => {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("missing");
    const bytes = await readFile(filePath);
    return new Response(bytes, {
      headers: { "content-type": contentType(filePath), "cache-control": filePath.endsWith(".html") ? "no-cache" : "public, max-age=3600" },
    });
  };
  try {
    return await send(resolved.file);
  } catch {
    const shell = shouldServeAppShell({
      pathname: url.pathname,
      fetchDest: c.req.header("sec-fetch-dest"),
      fetchMode: c.req.header("sec-fetch-mode"),
    });
    if (!shell) return c.text("Not found", 404);
    try {
      return await send(join(webRoot, "index.html"));
    } catch {
      return c.text("Budget HQ PRO API is running. Build the web app to serve the interface.", 200);
    }
  }
});

const fillPollMs = Number(process.env.BUDGETCENTS_FILL_POLL_MS ?? 0);

serve({ fetch: app.fetch, port, hostname: process.env.HOST }, () => {
  console.log(`Budget HQ PRO API listening on http://127.0.0.1:${port}`);
  console.log(`Serving the web build from ${webRoot}`);
  if (demoLoginAllowed()) console.log("Sample household login is enabled for this environment.");
  let portfolioPollRunning = false;
  const pollPortfolios = async () => {
    if (portfolioPollRunning) return;
    portfolioPollRunning = true;
    try { await captureDuePortfolios(db); }
    catch { console.error("The scheduled portfolio capture could not finish."); }
    finally { portfolioPollRunning = false; }
  };
  void pollPortfolios();
  setInterval(pollPortfolios, 60_000).unref();
  let assetPollRunning = false;
  const pollAssetValues = async () => {
    if (assetPollRunning) return;
    assetPollRunning = true;
    try { await revalueDueAssets(db); }
    catch { console.error("The scheduled asset valuation could not finish."); }
    finally { assetPollRunning = false; }
  };
  void pollAssetValues();
  setInterval(pollAssetValues, 60_000).unref();
  if (!/^[0-9a-f]{64}$/i.test(process.env.BUDGETCENTS_PROVIDER_KEY ?? "")) console.error("Linked account background sync unavailable: provider encryption configuration missing or invalid.");
  if (/^[0-9a-f]{64}$/i.test(process.env.BUDGETCENTS_PROVIDER_KEY ?? "")) {
    console.log("Linked account background sync started (bank 6h, wallet 15min).");
    let walletPollRunning = false;
    let walletHeartbeat = 0;
    const pollWallets = async () => {
      if (walletPollRunning) return;
      walletPollRunning = true;
      try { const r=await pollWalletProviders(db, walletReaders);if(r.due||Date.now()-walletHeartbeat>=3600000){console.log("Wallet sync",JSON.stringify(r));walletHeartbeat=Date.now();} }
      catch { console.error("The background wallet sync poll could not finish."); }
      finally { walletPollRunning = false; }
    };
    void pollWallets();
    setInterval(pollWallets, 60_000).unref();
    let plaidHeartbeat=0, bankHeartbeat=0;
    let plaidPollRunning=false;
    const pollPlaid=async()=>{if(plaidPollRunning)return;plaidPollRunning=true;try{const result=await app.pollPlaid();if(result&&(result.due||result.discovery||Date.now()-plaidHeartbeat>=3600000)){console.log("Plaid sync",JSON.stringify(result));plaidHeartbeat=Date.now();}}catch{console.error("Plaid background sync poll could not finish.");}finally{plaidPollRunning=false;}};
    void pollPlaid();setInterval(pollPlaid,60000).unref();
    let bankPollRunning = false;
    const pollBanks = async () => {
      if (bankPollRunning) return;
      bankPollRunning = true;
      try { const r=await app.pollBanks();if(r.updated||r.failures||Date.now()-bankHeartbeat>=3600000){console.log("SimpleFIN sync",JSON.stringify(r));bankHeartbeat=Date.now();} }
      catch { console.error("The background bank sync poll could not finish."); }
      finally { bankPollRunning = false; }
    };
    void pollBanks();
    setInterval(pollBanks, 60_000).unref();
  }
  if (mailConfigured()) {
    const pollMail = () => flushAccountMail(db).catch(() => console.error("Account email queue could not be processed. Check mail configuration."));
    void pollMail();
    setInterval(pollMail, 30000).unref();
  }
  if (mailConfigured() || fcmConfigured()) {
    let alertPollRunning = false;
    const pollAlerts = async () => {
      if (alertPollRunning) return;
      alertPollRunning = true;
      try {
        const checks=await Promise.allSettled([runRemoteAlerts(db),queueDueCreditReviewReminders(db)]);
        if(checks.some((result)=>result.status==="rejected")) console.error("A scheduled alert check could not finish.");
      }
      finally { alertPollRunning = false; }
    };
    void pollAlerts(); setInterval(pollAlerts, 60000).unref();
  }
  if (Number.isFinite(fillPollMs) && fillPollMs >= 1000) {
    setInterval(() => {
      runDueFills(db)
        .then((result) => recordFillPoll(result))
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : "Scheduled fill failed";
          recordFillPoll(null, message);
          console.error("Scheduled fill failed", error);
        });
    }, fillPollMs);
    console.log(`Scheduled envelope fills poll every ${fillPollMs} ms. Unset BUDGETCENTS_FILL_POLL_MS to leave fills for Run now or an operator call.`);
  } else if (process.env.BUDGETCENTS_FILL_POLL_MS && Number(process.env.BUDGETCENTS_FILL_POLL_MS) !== 0) {
    console.error("BUDGETCENTS_FILL_POLL_MS must be at least 1000. Automatic fills were not started.");
  }
});

