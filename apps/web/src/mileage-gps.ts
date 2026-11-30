export type MileageFix = { latitude: number; longitude: number; accuracy: number; time: number };
export type MileageRoute = { last?: MileageFix; lastSeen?: number; meters: number; segments: number; gaps: number };

export function addMileageFix(route: MileageRoute, point: MileageFix): MileageRoute {
  if (!Number.isFinite(point.latitude) || Math.abs(point.latitude) > 90
    || !Number.isFinite(point.longitude) || Math.abs(point.longitude) > 180
    || !Number.isFinite(point.accuracy) || point.accuracy <= 0 || point.accuracy > 50 || !Number.isFinite(point.time)) return route;
  const from = route.last;
  if (!from) return { ...route, last: point, lastSeen: point.time };
  if (point.time <= (route.lastSeen ?? from.time)) return route;
  if (point.time - (route.lastSeen ?? from.time) > 120_000) return { ...route, last: point, lastSeen: point.time, gaps: route.gaps + 1 };
  const seconds = (point.time - from.time) / 1000;
  const meters = distanceMeters(from, point);
  if (meters / seconds > 90) return route;
  if (meters < Math.max(12, from.accuracy, point.accuracy)) return { ...route, lastSeen: point.time };
  return { ...route, last: point, lastSeen: point.time, meters: route.meters + meters, segments: route.segments + 1 };
}

export function distanceMeters(from: Pick<MileageFix, "latitude" | "longitude">, to: Pick<MileageFix, "latitude" | "longitude">) {
  const radians = Math.PI / 180;
  const a = Math.sin((to.latitude - from.latitude) * radians / 2) ** 2
    + Math.cos(from.latitude * radians) * Math.cos(to.latitude * radians) * Math.sin((to.longitude - from.longitude) * radians / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(Math.max(0, Math.min(1, a))));
}

export function gpxDistance(xml: string) {
  if (/<!DOCTYPE/i.test(xml)) throw new Error("Use a standard GPX export without a document type.");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.documentElement.localName !== "gpx" || doc.getElementsByTagNameNS("*", "parsererror").length) throw new Error("The file could not be read as GPX.");
  const segments = [...doc.getElementsByTagNameNS("*", "trkseg")].filter((node) => node.parentElement?.localName === "trk");
  let meters = 0, date = "";
  for (const segment of segments) {
    let previous: { latitude: number; longitude: number } | undefined;
    for (const element of [...segment.children].filter((node) => node.localName === "trkpt")) {
      const lat = element.getAttribute("lat"), lon = element.getAttribute("lon");
      const point = { latitude: Number(lat), longitude: Number(lon) };
      if (!lat?.trim() || !lon?.trim() || !Number.isFinite(point.latitude) || Math.abs(point.latitude) > 90
        || !Number.isFinite(point.longitude) || Math.abs(point.longitude) > 180) throw new Error("A GPX track point has invalid coordinates.");
      if (previous) meters += distanceMeters(previous, point);
      previous = point;
      const timestamp = [...element.children].find((child) => child.localName === "time")?.textContent ?? "";
      if (!date && /^\d{4}-\d{2}-\d{2}T/.test(timestamp) && Number.isFinite(Date.parse(timestamp))) date = timestamp.slice(0, 10);
    }
  }
  if (!meters) throw new Error("The GPX file needs a recorded track containing movement.");
  return { meters, date };
}

export function mileageHundredths(meters: number, unit: "mi" | "km") {
  return Math.round(meters * 100 / (unit === "mi" ? 1609.344 : 1000));
}
