import { deviceDownload, endDeviceSession, sessionToken } from "./device-suite.js";
import { partitionQueue, withStableOpId, type QueuedOp } from "./queue.js";

export class ApiError extends Error {
  status: number;
  payload: unknown;
  constructor(status: number, message: string, payload?: unknown) {
    super(message);
    this.status = status;
    this.payload = payload;
    this.name = "ApiError";
  }
}

const QUEUE = "budgetcents.queue";
const OWNER = "budgetcents.userId";

function readQueue(strict = false): QueuedOp[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(QUEUE) || "[]") as QueuedOp[];
    if (!Array.isArray(parsed)) throw new Error("Invalid outbox");
    return parsed;
  } catch {
    if (strict) throw new ApiError(0, "The saved outbox could not be read. No waiting edits were overwritten.");
    return [];
  }
}

function writeQueue(queue: QueuedOp[]) {
  localStorage.setItem(QUEUE, JSON.stringify(queue));
  window.dispatchEvent(new Event("budgetcents-queue"));
}

export function setQueueOwner(userId: string | null) {
  if (userId) localStorage.setItem(OWNER, userId);
  else localStorage.removeItem(OWNER);
}

export function clearLocalSession() {
  endDeviceSession();
  localStorage.removeItem("budgetcents.token");
  localStorage.removeItem("budgetcents.household");
  localStorage.removeItem("budgetcents.profile");
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith("budgetcents.cache.")) localStorage.removeItem(key);
  }
  setQueueOwner(null);
}

function currentOwner(): string | null {
  return localStorage.getItem(OWNER);
}

async function remember(path: string, method: string, body: string | undefined, ownerId: string | null, opId?: string) {
  const plan = path.includes("/assignments") || path.endsWith("/move");
  const txn = path.includes("/transactions");
  if (!ownerId || method === "GET" || !path.startsWith("/api/households/") || (!plan && !txn)) return false;
  return withQueueLock("budgethqpro-outbox-write", () => {
    const queue = readQueue(true);
    if (opId && queue.some((item) => item.opId === opId && item.ownerId === ownerId && item.path === path)) return plan ? "plan" as const : "transaction" as const;
    queue.push({ path, method, body, at: Date.now(), ownerId, opId, queueId: crypto.randomUUID(), manualReview: needsManualReplay(method, opId) });
    try { writeQueue(queue); }
    catch { throw new ApiError(0, "Device storage is full or unavailable. This change was NOT saved. Keep the form open and retry online."); }
    return plan ? "plan" as const : "transaction" as const;
  });
}

export function queuedEdits(): QueuedOp[] {
  const ownerId = currentOwner();
  return readQueue().filter(item => ownerId && item.ownerId === ownerId);
}

export async function discardQueuedEdit(queueId: string) {
  const ownerId = currentOwner();
  await withQueueLock("budgethqpro-outbox-replay", () => withQueueLock("budgethqpro-outbox-write", () => {
    if (currentOwner() !== ownerId || !ownerId) return;
    writeQueue(readQueue(true).filter(item => !(item.queueId === queueId && item.ownerId === ownerId)));
  }));
}

export function queuedCount(): number {
  const ownerId = currentOwner();
  return readQueue().filter((item) => ownerId && item.ownerId === ownerId).length;
}

// Web Locks serialize writes across tabs. The fallback is safe for synchronous
// same-tab mutations and the in-flight guard prevents overlapping replays.
function needsManualReplay(method: string, opId?: string) {
  return !opId && method !== "PUT" && method !== "DELETE";
}
function withQueueLock<T>(name: string, action: () => T | Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks) return navigator.locks.request(name, () => Promise.resolve(action()));
  return Promise.resolve(action());
}
type FlushResult = { sent: number; rejected: string };
let flushing: Promise<FlushResult> | null = null;
export function flushQueue(confirmedQueueId?: string): Promise<FlushResult> {
  if (flushing) return flushing;
  flushing = withQueueLock("budgethqpro-outbox-replay", () => flushPending(confirmedQueueId)).catch(() => ({ sent: 0, rejected: "Waiting edits could not be safely processed. They remain on this device; check local storage and retry." })).finally(() => { flushing = null; });
  return flushing;
}
async function flushPending(confirmedQueueId?: string): Promise<FlushResult> {
  const token = sessionToken(), ownerId = currentOwner();
  if (!token || !ownerId) return { sent: 0, rejected: "" };
  const queue = await withQueueLock("budgethqpro-outbox-write", () => {
    const current = readQueue(true);
    if (current.some(item => !item.queueId)) {
      for (const item of current) item.queueId ??= crypto.randomUUID();
      writeQueue(current);
    }
    return current;
  });
  const { send } = partitionQueue(queue, ownerId);
  let sent = 0;
  let rejected = "";
  for (const item of send) {
    if (sessionToken() !== token || currentOwner() !== ownerId) break;
    if ((item.manualReview || needsManualReplay(item.method,item.opId)) && item.queueId !== confirmedQueueId) {
      rejected = item.lastError || "A waiting edit needs review before replay, because the original server response was not confirmed.";
      break;
    }
    try {
      await api(item.path, { method: item.method, body: item.body }, { queue: false });
      // Remove only the acknowledged item, never write back the old snapshot.
      await withQueueLock("budgethqpro-outbox-write", () => writeQueue(readQueue(true).filter(entry => entry.queueId !== item.queueId)));
      sent += 1;
    } catch (error) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 401 && error.status !== 429) {
        rejected = error.message;
        await withQueueLock("budgethqpro-outbox-write", () => writeQueue(readQueue(true).map(entry =>
          entry.queueId === item.queueId ? { ...entry, lastError: rejected, manualReview: true } : entry)));
      }
      // Preserve every failed or unattempted item, including conflicts. Stop
      // at the first failure so dependent edits are not sent out of order.
      break;
    }
  }
  return { sent, rejected };
}

export async function api<T>(path: string, init: RequestInit = {}, options: { queue?: boolean } = {}): Promise<T> {
  const token = sessionToken();
  const ownerId = currentOwner();
  const method = (init.method ?? "GET").toUpperCase();
  const stamped = typeof init.body === "string" ? withStableOpId(path, method, init.body, () => crypto.randomUUID()) : { body: undefined as string | undefined };
  const body = typeof init.body === "string" ? stamped.body : init.body;
  const headers = new Headers(init.headers);
  if (body && typeof body === "string" && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (token) headers.set("authorization", `Bearer ${token}`);
  let response: Response;
  try {
    response = await fetch(path, { ...init, method, body, headers });
  } catch {
    const kept = options.queue !== false && await remember(path, method, typeof body === "string" ? body : undefined, ownerId, stamped.opId);
    throw new ApiError(0, kept === "plan"
      ? "You are offline. This assignment is waiting on this device. It is not on the plan until the server accepts it."
      : kept === "transaction"
        ? "You are offline. This transaction stays on this device and will send when the connection returns. It is not saved until the server accepts it."
        : "You are offline. This change was not saved.");
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    const kept = options.queue !== false && await remember(path, method, typeof body === "string" ? body : undefined, ownerId, stamped.opId);
    throw new ApiError(0, kept
      ? "The server did not finish answering. This change is waiting on this device. It is not saved until the server accepts it."
      : "The server did not finish answering. This change was not saved.");
  }
  let data: { error?: string } | null = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
    if (response.ok) {
      const kept = options.queue !== false && await remember(path, method, typeof body === "string" ? body : undefined, ownerId, stamped.opId);
      throw new ApiError(0, kept ? "The server response could not be verified. This edit remains waiting." : "The server response could not be verified.");
    }
  }
  if (response.status === 401) {
    if (sessionToken() === token && currentOwner() === ownerId) {
      clearLocalSession();
      window.dispatchEvent(new Event("budgetcents-unauthorized"));
    }
    throw new ApiError(401, data?.error ?? "Sign in again.");
  }
  if (!response.ok) {
    if ((response.status === 403 || response.status === 404) && path.startsWith("/api/households/")) {
      window.dispatchEvent(new Event("budgetcents-access"));
    }
    throw new ApiError(response.status, data?.error ?? "The request failed.", data);
  }
  return data as T;
}

export async function downloadFile(path: string, filename: string) {
  if(deviceDownload(path, filename)) return;
  const token = sessionToken();
  const response = await fetch(path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!response.ok) throw new ApiError(response.status, "The file could not be downloaded.");
  downloadBlob(await response.blob(),filename);
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
