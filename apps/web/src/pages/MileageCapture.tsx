import { useEffect, useRef, useState } from "react";
import { addMileageFix, gpxDistance, mileageHundredths, type MileageRoute } from "../mileage-gps.js";
import { todayISO } from "../format.js";
import { Field, Notice } from "../ui.js";
import { deviceMileage, subscribeDeviceMileage, supportsBackgroundMileage, type DeviceMileage } from "../device-suite.js";

const emptyRoute: MileageRoute = { meters: 0, segments: 0, gaps: 0 };

export function MileageCapture({ unit, year, available, add }: { unit: "mi" | "km"; year: number; available: boolean; add: (date: string, distance: number) => void }) {
  const [active, setActive] = useState(false);
  const [route, setRoute] = useState(emptyRoute);
  const [date, setDate] = useState("");
  const [importing, setImporting] = useState(false);
  const [note, setNote] = useState("");
  const watch = useRef<number | null>(null);
  const tracking = useRef(false);
  const supported = typeof navigator !== "undefined" && !!navigator.geolocation && window.isSecureContext;
  const distance = mileageHundredths(route.meters, unit);
  const currentYear = Number(todayISO().slice(0, 4)) === year;

  function stop() {
    tracking.current = false;
    if (watch.current !== null) navigator.geolocation.clearWatch(watch.current);
    watch.current = null;
    setActive(false);
  }

  useEffect(() => {
    const checkVisibility = () => {
      if (!document.hidden || !tracking.current) return;
      stop();
      setNote("Recording stopped when this page went into the background. Review the captured distance before adding it.");
    };
    document.addEventListener("visibilitychange", checkVisibility);
    return () => {
      tracking.current = false;
      if (watch.current !== null) navigator.geolocation.clearWatch(watch.current);
      watch.current = null;
      document.removeEventListener("visibilitychange", checkVisibility);
    };
  }, []);

  function start() {
    if (!supported || tracking.current || !available || !currentYear) return;
    setDate(todayISO());
    setRoute(emptyRoute);
    setNote("");
    setActive(true);
    tracking.current = true;
    try {
      watch.current = navigator.geolocation.watchPosition(({ coords, timestamp }) => {
        if (!tracking.current) return;
        setRoute((current) => addMileageFix(current, { latitude: coords.latitude, longitude: coords.longitude, accuracy: coords.accuracy, time: timestamp }));
      }, (error) => {
        if (!tracking.current) return;
        if (error.code === 1) {
          stop();
          setNote("Location permission was denied. Allow precise location in your browser or device settings, or enter the trip manually.");
        } else {
          setNote("Waiting for a usable GPS signal. Review the distance after recording.");
        }
      }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
    } catch {
      stop();
      setNote("Location recording could not start. You can enter the trip manually.");
    }
  }

  async function importTrack(file: File) {
    setImporting(true); setNote("");
    try {
      if (file.size > 2_000_000) throw new Error("Choose a GPX file under 2 MB.");
      const track = gpxDistance(await file.text());
      setRoute({ ...emptyRoute, meters: track.meters });
      setDate(track.date || (currentYear ? todayISO() : `${year}-01-01`));
      setNote("Track loaded. Confirm the trip date and distance before adding it.");
    } catch (error) { setNote(error instanceof Error ? error.message : "The GPX file could not be opened."); }
    finally { setImporting(false); }
  }

  return <section className="card"><h3>Record distance with GPS</h3>
    <p>Start before the trip and keep this screen open. GPS calculates the distance on this device. Only the distance you add becomes part of the mileage log.</p>
    {!supported && <p>GPS requires a secure browser session or a supported Android app build.</p>}
    {note && <Notice>{note}</Notice>}
    {!!route.gaps && <Notice>GPS had {route.gaps} {route.gaps === 1 ? "gap" : "gaps"}. Check the distance against your odometer.</Notice>}
    {(active || date || route.meters > 0) && <p role="status">{active && !route.last ? "Waiting for a precise location" : `${(distance / 100).toFixed(2)} ${unit} ${active ? "recording" : "captured"}`}</p>}
    {!active && (date || route.meters > 0) && <Field label="Trip date"><input type="date" min={`${year}-01-01`} max={`${year}-12-31`} value={date} onChange={(event) => setDate(event.target.value)} /></Field>}
    <div className="row">
      {active ? <button className="btn-secondary" type="button" onClick={stop}>Stop recording</button>
        : <button className="btn-secondary" type="button" disabled={!available || !currentYear || !supported || !!date || route.meters > 0 || importing} onClick={start}>Start recording</button>}
      {!active && (date || route.meters > 0) && <>
        <button className="btn-secondary" type="button" disabled={!available || !date.startsWith(`${year}-`) || distance <= 0 || distance > 10_000_000} onClick={() => {
          add(date, distance); setDate(""); setRoute(emptyRoute); setNote("");
        }}>Add captured trip</button>
        <button className="btn-quiet" type="button" onClick={() => { setDate(""); setRoute(emptyRoute); setNote(""); }}>Clear capture</button>
      </>}
    </div>
    {!active && !date && !route.meters && <Field label="Import a recorded GPX track"><input type="file" accept=".gpx,application/gpx+xml,text/xml,application/xml" disabled={!available || importing} onChange={(event) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (file) void importTrack(file);
    }} /></Field>}
  </section>;
}

export function AutoMileage({ unit, year, available, added, saved, add }: { unit: "mi" | "km"; year: number; available: boolean;
  added: string[]; saved: string[]; add: (date: string, distance: number, id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<DeviceMileage>();
  const [confirmed, confirm] = useState(false);
  const supported = supportsBackgroundMileage();
  useEffect(() => {
    if (!supported || !open) return;
    const unsubscribe = subscribeDeviceMileage(setStatus);
    deviceMileage("mileageStatus");
    const timer = window.setInterval(() => { if (!document.hidden) deviceMileage("mileageStatus"); }, 4000);
    return () => { unsubscribe(); window.clearInterval(timer); };
  }, [supported, open]);
  if (!supported) return null;
  return <details className="card" onToggle={(event) => setOpen(event.currentTarget.open)}><summary>Detect trips in the background</summary>
    <p>Turn on a trip-detection session before driving. It can continue when the phone locks. End the session from the app or its notification. Only local trip dates, distances and missing-fix counts are retained for review.</p>
    {status?.error && <Notice kind="bad">{status.error}</Notice>}
    {status?.running ? <button type="button" className="btn-secondary" onClick={() => deviceMileage("mileageStop")}>Stop trip detection</button> :
      <><label><input type="checkbox" checked={confirmed} onChange={(event) => confirm(event.target.checked)} /> Allow precise location during this session</label>
        <p><button type="button" className="btn-secondary" disabled={!confirmed || !status} onClick={() => {
          confirm(false); deviceMileage("mileageStart");
        }}>Start trip detection</button></p></>}
    {status?.running && <p role="status">Trip detection is on. Detected trips appear after you stop moving.</p>}
    {status?.trips.length ? <ul className="workspace-list">{status.trips.map((trip) => {
      const amount = mileageHundredths(trip.meters, unit);
      const inForm = added.includes(trip.id), persisted = saved.includes(trip.id);
      return <li key={trip.id}>
        <span>{trip.date} · {(amount / 100).toFixed(2)} {unit}{trip.gaps ? ` · ${trip.gaps} GPS gaps to review` : ""}</span>
        <button type="button" className="btn-secondary" disabled={!available || inForm || !trip.date.startsWith(`${year}-`) || amount <= 0 || amount > 10_000_000}
          onClick={() => add(trip.date, amount, trip.id)}>{persisted ? "Saved in this log" : inForm ? "Added to the draft" : "Add to this mileage log"}</button>
        <button type="button" className="btn-quiet" disabled={inForm && !persisted} onClick={() => {
          if (persisted || window.confirm("Remove this detected trip from this phone?")) deviceMileage("mileageDiscard", trip.id);
        }}>{persisted ? "Clear from phone" : "Discard"}</button>
      </li>;
    })}</ul> : null}
  </details>;
}
