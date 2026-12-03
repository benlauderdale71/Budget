import Foundation

struct WalletCSV {
    struct Row {
        enum Direction { case debit, credit }
        let id: UUID
        let posted: Date
        let payee: String
        let amount: Decimal
        let currency: String
        let direction: Direction
    }

    static func encode(_ rows: [Row], spreadsheet: Bool, timeZone: TimeZone = .current) -> String {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = timeZone
        formatter.dateFormat = "yyyy-MM-dd"
        let lines = rows.map { row in
            let amount = NSDecimalNumber(decimal: abs(row.amount)).stringValue
            let cells = [
                formatter.string(from: row.posted), row.payee,
                row.direction == .debit ? amount : "", row.direction == .credit ? amount : "",
                row.currency, "applewallet:" + row.id.uuidString.lowercased(),
            ]
            return cells.map { quote($0, spreadsheet: spreadsheet) }.joined(separator: ",")
        }
        return (["Date,Payee,Debit,Credit,Currency,Transaction ID"] + lines).joined(separator: "\n")
    }

    private static func quote(_ cell: String, spreadsheet: Bool) -> String {
        let trimmed = cell.trimmingCharacters(in: .whitespacesAndNewlines)
        let formula = trimmed.first.map { "=+-@".contains($0) } ?? false
        let control = cell.first.map { "\t\r\n".contains($0) } ?? false
        let safe = spreadsheet && (formula || control) ? "'" + cell : cell
        return "\"" + safe.replacingOccurrences(of: "\"", with: "\"\"") + "\""
    }
}
