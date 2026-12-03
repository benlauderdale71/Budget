import assert from "node:assert/strict";
import { test } from "node:test";
import { addMileageFix, distanceMeters, mileageHundredths, type MileageRoute } from "../src/mileage-gps.ts";

const fix = (time: number, longitude: number, accuracy = 5) => ({ time, latitude: 0, longitude, accuracy });
const start: MileageRoute = { meters: 0, segments: 0, gaps: 0 };

test("keeps realistic movement while rejecting drift, poor fixes, and jumps", () => {
  let route = addMileageFix(start, fix(1000, 0));
  route = addMileageFix(route, fix(2000, 0.00003));
  assert.equal(route.segments, 0);
  assert.equal(addMileageFix(route, fix(4000, 1)), route);
  assert.equal(addMileageFix(route, fix(6000, 0.001, 100)), route);
  route = addMileageFix(route, fix(21000, 0.001));
  assert.equal(route.segments, 1);
  assert.equal(mileageHundredths(route.meters, "km"), 11);
  assert.equal(mileageHundredths(route.meters, "mi"), 7);
});

test("does not connect a signal gap and handles routes across the date line", () => {
  const beforeGap = addMileageFix(start, fix(1000, 0));
  const afterGap = addMileageFix(beforeGap, fix(130000, 0.1));
  assert.equal(afterGap.meters, 0);
  assert.equal(afterGap.gaps, 1);
  assert.equal(addMileageFix(afterGap, fix(140000, 0.101)).segments, 1);
  assert.ok(distanceMeters(fix(0, 179.999), fix(0, -179.999)) < 223);
});
