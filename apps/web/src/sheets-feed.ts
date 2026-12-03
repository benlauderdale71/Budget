/** Generates the script for a sheet owned by the person creating the feed. The key stays in Script Properties. */
export function googleSheetsFeedScript(endpoint: string) {
  return `const BHQ_ENDPOINT = ${JSON.stringify(endpoint)};
const BHQ_TAB = 'Budget HQ Pro Report';
const BHQ_MARK = 'budget-hq-pro-feed';

function refreshBudgetReport() {
  const props = PropertiesService.getScriptProperties();
  const key = props.getProperty('BHQ_REPORT_KEY');
  if (!key) throw new Error('Set BHQ_REPORT_KEY in Script Properties.');
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const response = UrlFetchApp.fetch(BHQ_ENDPOINT, {
      headers: { Authorization: 'Bearer ' + key },
      followRedirects: false,
      muteHttpExceptions: true
    });
    if (response.getResponseCode() !== 200) {
      throw new Error('Report refresh failed (' + response.getResponseCode() + '). Check your report key.');
    }
    const report = JSON.parse(response.getContentText());
    if (!Array.isArray(report.columns) || !report.columns.length ||
        !report.columns.every(c => typeof c === 'string') || !Array.isArray(report.rows)) {
      throw new Error('The report response is incomplete.');
    }
    const textCell = value => typeof value === 'string' && /^\\s*[=+@-]/.test(value) ? "'" + value : value;
    const data = [report.columns].concat(report.rows.map(row => report.columns.map(column => textCell(row[column] ?? ''))));
    const id = props.getProperty('BHQ_SHEET_ID');
    const workbook = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
    if (!workbook) throw new Error('Run refreshBudgetReport from the script attached to your spreadsheet first.');
    let sheet = workbook.getSheetByName(BHQ_TAB);
    if (sheet && !sheet.getDeveloperMetadata().some(item => item.getKey() === BHQ_MARK)) {
      throw new Error('Rename the existing Budget HQ Pro Report tab so the feed can create its own.');
    }
    if (!sheet) {
      sheet = workbook.insertSheet(BHQ_TAB);
      sheet.addDeveloperMetadata(BHQ_MARK);
      sheet.setFrozenRows(1);
    }
    const previousRows = sheet.getLastRow();
    const previousColumns = sheet.getLastColumn();
    const rows = data.length;
    const columns = report.columns.length;
    if (rows > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), rows - sheet.getMaxRows());
    if (columns > sheet.getMaxColumns()) sheet.insertColumnsAfter(sheet.getMaxColumns(), columns - sheet.getMaxColumns());
    sheet.getRange(1, 1, rows, columns).setValues(data);
    if (previousRows > rows && previousColumns) sheet.getRange(rows + 1, 1, previousRows - rows, previousColumns).clearContent();
    if (previousColumns > columns && previousRows) sheet.getRange(1, columns + 1, Math.min(previousRows, rows), previousColumns - columns).clearContent();
    sheet.getRange('A1').setNote('Last refreshed: ' + new Date().toISOString());
    props.setProperty('BHQ_SHEET_ID', workbook.getId());
  } finally {
    lock.releaseLock();
  }
}

function enableHourlyBudgetRefresh() {
  refreshBudgetReport();
  if (!ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'refreshBudgetReport')) {
    ScriptApp.newTrigger('refreshBudgetReport').timeBased().everyHours(1).create();
  }
}

function disableHourlyBudgetRefresh() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'refreshBudgetReport')
    .forEach(t => ScriptApp.deleteTrigger(t));
}`;
}
