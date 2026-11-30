import { expect, it } from "vitest";
import { lotHoldingPeriod, realizeFifo, realizeLots } from "../src/lots.js";

it("conserves share, basis and proceeds remainders across partial FIFO sales with large integer products", () => {
  const original = [{ id: "a", acquired: "2000-01-01", quantityMicro: 6000000000000, costBasisMinor: 7000000000001 }, { id: "b", acquired: "2001-01-01", quantityMicro: 2000000, costBasisMinor: 1001 }];
  const first = realizeFifo(original, 5000000000001, 7000000000000);
  const second = realizeFifo(first.remaining, first.remaining.reduce((n, l) => n + l.quantityMicro, 0), 1002);
  expect([...first.sales, ...second.sales].reduce((n, s) => n + s.basisMinor, 0)).toBe(original.reduce((n, l) => n + l.costBasisMinor, 0));
  expect(first.sales.reduce((n, s) => n + s.proceedsMinor, 0)).toBe(7000000000000);
  expect(second.sales.reduce((n, s) => n + s.proceedsMinor, 0)).toBe(1002);
  expect(second.remaining).toEqual([]);
  expect(() => realizeFifo([...original, original[0]], 1, 1)).toThrow("unique");
});

it("ranks lots by basis per share and preserves all lots outside a specific sale", () => {
  const a = { id: "old", acquired: "2020-01-01", quantityMicro: 2_000_000, costBasisMinor: 3000 };
  const b = { id: "higher-per-share", acquired: "2026-01-03", quantityMicro: 1_000_000, costBasisMinor: 2000 };
  const c = { id: "new", acquired: "2026-02-09", quantityMicro: 1_000_000, costBasisMinor: 1750 };
  expect(realizeLots([a, b, c], 1_000_000, 4000, "highest-basis").sales[0]).toMatchObject({ lotId: b.id, gainMinor: 2000 });
  expect(realizeLots([a, b, c], 1_000_000, 4000, "lifo").sales[0].lotId).toBe(c.id);
  expect(realizeLots([a, b, c], 1_000_000, 4000, "specific", [c.id, a.id]).remaining).toEqual([b, a]);
  expect(lotHoldingPeriod("2025-11-01", "2026-11-01")).toBe("short-term");
  expect(lotHoldingPeriod("2025-11-01", "2026-11-02")).toBe("long-term");
});
