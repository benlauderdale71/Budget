import { isAppearanceMode, type AppearanceMode } from "./appearance.js";

let port:MessagePort|null=null;
let deviceToken="";
let owner="";
let appearance: { mode: AppearanceMode; dark: boolean } | null = null;
const appearanceListeners = new Set<() => void>();
export type DeviceMileage = { running: boolean; error: string; trips: { id: string; date: string; meters: number; gaps: number }[] };
const mileageListeners = new Set<(event: DeviceMileage) => void>();
let backgroundMileage = false;
export const isDeviceSuite=()=>typeof document!=="undefined" && document.documentElement.dataset.budgetDevice==="1";
export const sessionToken=()=>isDeviceSuite()?deviceToken:localStorage.getItem("budgetcents.token");
export const deviceOwner=()=>owner;
export const deviceAppearance = () => appearance;
export const supportsBackgroundMileage = () => backgroundMileage;

export function subscribeDeviceMileage(listener: (event: DeviceMileage) => void) {
  mileageListeners.add(listener);
  return () => { mileageListeners.delete(listener); };
}

export function deviceMileage(action: "mileageStatus" | "mileageStart" | "mileageStop" | "mileageDiscard", id?: string) {
  if (backgroundMileage) port?.postMessage(JSON.stringify({ action, id, consent: action === "mileageStart" }));
}

export function subscribeDeviceAppearance(listener: () => void) {
  appearanceListeners.add(listener);
  return () => { appearanceListeners.delete(listener); };
}

function updateAppearance(data: { mode?: unknown; dark?: unknown } | null) {
  if (!data || !isAppearanceMode(data.mode) || typeof data.dark !== "boolean") return;
  if (appearance?.mode === data.mode && appearance.dark === data.dark) return;
  appearance = { mode: data.mode, dark: data.dark };
  appearanceListeners.forEach(listener => listener());
}

export function setDeviceAppearance(mode: AppearanceMode) {
  port?.postMessage(JSON.stringify({ action: "appearance", mode }));
}

export function connectDevice():Promise<void> {
  if (!isDeviceSuite()) return Promise.resolve();
  return new Promise(resolve=>{
    function receive(e:MessageEvent) {
      if (typeof e.data!=="string" || e.ports.length!==1) return;
      let data;
      try { data=JSON.parse(e.data); } catch { return; }
      if (data.kind!=="budget-device-session" || typeof data.token!=="string" || !data.token || typeof data.user!=="string" || !data.user) return;
      window.removeEventListener("message",receive);
      port=e.ports[0];deviceToken=data.token;owner=data.user;
      backgroundMileage = data.backgroundMileage === true;
      updateAppearance(data.appearance);
      port.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        try {
          const message = JSON.parse(event.data);
          if (message?.kind === "budget-device-appearance") updateAppearance(message);
          if (message?.kind === "budget-device-mileage" && typeof message.running === "boolean" && typeof message.error === "string" && Array.isArray(message.trips)) {
            const trips = message.trips.filter((trip: DeviceMileage["trips"][number]) => trip && /^[a-f0-9-]{36}$/.test(trip.id) &&
              /^\d{4}-\d{2}-\d{2}$/.test(trip.date) && Number.isFinite(trip.meters) && trip.meters > 0 && Number.isInteger(trip.gaps));
            mileageListeners.forEach((listener) => listener({ running: message.running, error: message.error, trips }));
          }
        } catch { /* Ignore malformed device messages. */ }
      };
      if(localStorage.getItem("budgetcents.userId")!==owner) {
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith("budgetcents.") && key!=="budgetcents.queue") localStorage.removeItem(key);
        }
      }
      if(data.household) localStorage.setItem("budgetcents.household",data.household);
      resolve();
    }
    window.addEventListener("message",receive);
  });
}
export function endDeviceSession() {
  if(!deviceToken)return;
  deviceToken="";owner="";backgroundMileage=false;port?.postMessage(JSON.stringify({action:"signOut"}));
}
export function deviceHousehold(id:string) { if(id) port?.postMessage(JSON.stringify({action:"household",id})); }
export function openDeviceMarkets(path:string) { port?.postMessage(JSON.stringify({action:"markets",path})); }
export function openDeviceTools() { port?.postMessage(JSON.stringify({action:"deviceTools"})); }
export function openDeviceReceipt(path: string) { port?.postMessage(JSON.stringify({action:"receiptPdf",path})); }
export function printPage() { if(port)port.postMessage(JSON.stringify({action:"print"}));else window.print(); }
export function deviceDownload(path:string,name:string) {
  if(!port)return false;
  port.postMessage(JSON.stringify({action:"download",path,name}));return true;
}
export function saveTextFile(text:string,name:string,mime:string) {
  if(port) { port.postMessage(JSON.stringify({action:"saveText",text,name,mime}));return; }
  const url=URL.createObjectURL(new Blob([text],{type:mime})),a=document.createElement("a");
  a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
