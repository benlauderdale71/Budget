import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { googleSheetsFeedScript } from "../src/sheets-feed.ts";

test("the generated Google Sheets feed uses a private script property and writes spreadsheet formulas as text", () => {
  const attempts: unknown[] = [], rendered: unknown[] = [];
  const props = new Map([["BHQ_REPORT_KEY", "test-report-key"]]);
  const feed = {
    addDeveloperMetadata: () => { /* accepted managed output tab */ },
    setFrozenRows: () => { /* header */ },
    getLastRow: () => 0, getLastColumn: () => 0, getMaxRows: () => 1000, getMaxColumns: () => 26,
    getRange: () => ({ setValues: (data: unknown) => rendered.push(data), setNote: () => {} }),
  };
  const script = googleSheetsFeedScript("https://budget.example/api/v1/saved-spending");
  assert.ok(!script.includes("test-report-key"));
  vm.runInNewContext(`${script}\nrefreshBudgetReport();`, {
    PropertiesService: { getScriptProperties: () => ({ getProperty: (key: string) => props.get(key), setProperty: (key: string, data: string) => props.set(key, data) }) },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    UrlFetchApp: { fetch: (url: string, opts: unknown) => {
      attempts.push([url, opts]);
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ columns: ["Label", "NetMinor"], rows: [{ Label: "=1+1", NetMinor: -100 }] }) };
    } },
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getId: () => "test-workbook", getSheetByName: () => null, insertSheet: () => feed }) },
  });
  assert.equal(JSON.stringify(rendered), JSON.stringify([[["Label", "NetMinor"], ["'=1+1", -100]]]));
  assert.equal(JSON.stringify(attempts), JSON.stringify([["https://budget.example/api/v1/saved-spending", { headers: { Authorization: "Bearer test-report-key" }, followRedirects: false, muteHttpExceptions: true }]]));
  assert.equal(props.get("BHQ_SHEET_ID"), "test-workbook");
});
