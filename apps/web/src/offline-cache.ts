export interface CacheStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

const PREFIX = "budgetcents.cache.";
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface CachedDashboard {
  savedAt: string;
  dashboard: unknown;
}

function keyFor(userId: string, householdId: string, spaceId?: string) {
  return PREFIX + JSON.stringify([userId, householdId, spaceId ?? null]);
}

export function writeDashboardCache(store: CacheStorage, userId: string, householdId: string, dashboard: unknown, now = Date.now(), spaceId?: string) {
  if (!userId || !householdId) return;
  store.setItem(keyFor(userId, householdId, spaceId), JSON.stringify({ savedAt: new Date(now).toISOString(), dashboard }));
}

export function readDashboardCache(store: CacheStorage, userId: string, householdId: string, now = Date.now(), spaceId?: string): CachedDashboard | null {
  if (!userId || !householdId) return null;
  const key = keyFor(userId, householdId, spaceId);
  const raw = store.getItem(key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as CachedDashboard;
    if (!parsed.savedAt || !Number.isFinite(Date.parse(parsed.savedAt)) || Date.parse(parsed.savedAt) > now || Date.parse(parsed.savedAt) + MAX_AGE_MS < now || !parsed.dashboard) {
      store.removeItem(key);
      return null;
    }
    return parsed;
  } catch {
    store.removeItem(key);
    return null;
  }
}

export function forgetHouseholdCache(store: CacheStorage, userId: string, householdId: string, spaceId?: string) {
  store.removeItem(keyFor(userId, householdId, spaceId));
}

export function clearDashboardCaches(store: CacheStorage) {
  const keys: string[] = [];
  for (let index = 0; index < store.length; index += 1) {
    const key = store.key(index);
    if (key?.startsWith(PREFIX)) keys.push(key);
  }
  for (const key of keys) store.removeItem(key);
}

// A non-exportable, browser-local key keeps plaintext out of localStorage.
// Same-origin scripts can use the key, so normal session protections still apply.
let keyPromise: Promise<CryptoKey> | undefined;
async function deviceCacheKey() {
  const candidate = await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  return new Promise<CryptoKey>((resolve,reject)=>{
    const open = indexedDB.open("budgethq-dashboard",1);
    open.onupgradeneeded = () => open.result.createObjectStore("keys");
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error("Cache unavailable"));
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("keys","readwrite");
      const keys = tx.objectStore("keys"), saved = keys.get("v1");
      saved.onsuccess = () => { if (!saved.result) keys.put(candidate,"v1"); };
      tx.oncomplete = () => { db.close(); resolve(saved.result ?? candidate); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}
const currentKey = () => keyPromise ??= deviceCacheKey().catch(error=>{keyPromise=undefined;throw error;});
function encode(bytes: Uint8Array) {
  let out="";
  for(let i=0;i<bytes.length;i+=8192) out+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(out);
}
const decode=(value:string)=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));
const aad=(user:string,home:string,space:string,savedAt:string)=>new TextEncoder().encode(JSON.stringify([user,home,space,savedAt]));

export async function savePrivateDashboard(store: CacheStorage,user:string,home:string,space:string,value:unknown,
  valid:()=>boolean,key=currentKey(),now=Date.now()) {
  if(!user||!home||!space) return;
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const data=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:aad(user,home,space,new Date(now).toISOString())},
    await key,new TextEncoder().encode(JSON.stringify(value)));
  if(valid())writeDashboardCache(store,user,home,{version:1,iv:encode(iv),data:encode(new Uint8Array(data))},now,space);
}

export async function loadPrivateDashboard(store: CacheStorage,user:string,home:string,space:string,key=currentKey(),now=Date.now()) {
  try {
    const secret=await key;
    const row=readDashboardCache(store,user,home,now,space);
    if(!row)return null;
    const box=row.dashboard as {version:number;iv:string;data:string};
    if(box.version!==1)return null;
    const bytes=await crypto.subtle.decrypt({name:"AES-GCM",iv:decode(box.iv),additionalData:aad(user,home,space,row.savedAt)},secret,decode(box.data));
    return {savedAt:row.savedAt,dashboard:JSON.parse(new TextDecoder().decode(bytes))};
  } catch { return null; }
}

export function pruneDashboardCaches(store: CacheStorage,now=Date.now()) {
  for(let i=store.length-1;i>=0;i--){
    const key=store.key(i);
    if(!key?.startsWith(PREFIX))continue;
    try {
      const row=JSON.parse(store.getItem(key)??"null");
      const age=now-Date.parse(row.savedAt);
      if(row.dashboard?.version===1 && typeof row.dashboard.data==="string" && typeof row.dashboard.iv==="string" &&
         age>=0 && age<=MAX_AGE_MS)continue;
    } catch { /* Remove malformed or legacy plaintext dashboards only. */ }
    store.removeItem(key);
  }
}
