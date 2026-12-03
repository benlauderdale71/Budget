import Foundation

@main
struct WalletCSVChecks {
    static func main() {
        let date = Date(timeIntervalSince1970: 0)
        let id = UUID(uuidString: "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE")!
        let rows = [
            WalletCSV.Row(id: id, posted: date, payee: "Café, \"South\"", amount: Decimal(string: "-2.45")!,
                          currency: "USD", direction: .debit),
            WalletCSV.Row(id: id, posted: date, payee: "  =1+1", amount: 105, currency: "JPY", direction: .credit),
        ]
        let utc = TimeZone(secondsFromGMT: 0)!
        let encoded = WalletCSV.encode(rows, spreadsheet: false, timeZone: utc)
        let lines = encoded.split(separator: "\n")
        precondition(lines.count == 3)
        precondition(lines[0] == "Date,Payee,Debit,Credit,Currency,Transaction ID")
        precondition(lines[1] == "\"1970-01-01\",\"Café, \"\"South\"\"\",\"2.45\",\"\",\"USD\",\"applewallet:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee\"")
        precondition(lines[2].contains("\"  =1+1\",\"\",\"105\",\"JPY\""))
        let exported = WalletCSV.encode(rows, spreadsheet: true, timeZone: utc)
        precondition(exported.contains("\"'  =1+1\",\"\",\"105\",\"JPY\""))
    }
}
