import SwiftUI

#if FINANCEKIT_ENABLED
import FinanceKit
#endif

struct WalletReview: View {
    var body: some View {
        #if FINANCEKIT_ENABLED
        FinanceWallet()
        #else
        ContentUnavailableView("Apple Wallet connection unavailable",
                               systemImage: "wallet.bifold",
                               description: Text("Install the FinanceKit-enabled version after Apple approves Wallet access."))
        #endif
    }
}

#if FINANCEKIT_ENABLED
private struct FinanceWallet: View {
    @State private var accounts: [Account] = []
    @State private var activity: [FinanceKit.Transaction] = []
    @State private var selection = Set<UUID>()
    @State private var error: String?
    @State private var busy = false
    @State private var export: URL?
    @Environment(\.scenePhase) private var phase
    let store = FinanceStore.shared

    var body: some View {
        List {
            Section {
                Text("Choose an eligible account and review posted activity. Export only the rows you want to review in Budget HQ Pro Import.")
                Button("Authorize Apple Wallet") { Task { await authorize() } }.disabled(busy)
                if let error { Text(error).foregroundStyle(.red) }
            }
            Section("Available accounts") {
                ForEach(accounts, id: \.id) { account in
                    Button(account.displayName) { Task { await load(account.id) } }.disabled(busy)
                }
            }
            if !activity.isEmpty {
                Section("Posted transactions") {
                    ForEach(activity) { row in
                        Toggle(row.merchantName ?? row.transactionDescription, isOn: Binding(
                            get: { selection.contains(row.id) },
                            set: { selected in
                                discardExport()
                                if selected { selection.insert(row.id) } else { selection.remove(row.id) }
                            }))
                        Text("\(NSDecimalNumber(decimal: row.transactionAmount.amount).stringValue) \(row.transactionAmount.currencyCode)")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                Button("Prepare selected transactions") { Task { await prepareExport() } }.disabled(selection.isEmpty || busy)
                if let export { ShareLink("Share selected transactions as CSV", item: export) }
                Link("Open Budget HQ Pro Import", destination: AppModel.origin.appendingPathComponent("import"))
            }
        }
        .navigationTitle("Apple Wallet")
        .onAppear {
            let directory = FileManager.default.temporaryDirectory
            let files = (try? FileManager.default.contentsOfDirectory(at:directory,includingPropertiesForKeys:nil)) ?? []
            for file in files where file.lastPathComponent.hasPrefix("budget-wallet-") { try? FileManager.default.removeItem(at:file) }
        }
        .onChange(of:phase) { _, state in
            if state == .active { Task { await validatePermission() } }
        }
        .onDisappear { discardExport() }
    }

    @MainActor private func authorize() async {
        busy = true; error = nil
        defer { busy = false }
        do {
            guard try await store.requestAuthorization() == .authorized else { clear(); return }
            accounts = try await store.accounts(query: AccountQuery(sortDescriptors:[],predicate:nil,limit:100,offset:0))
            if accounts.isEmpty { error = "Apple Wallet did not return any eligible accounts." }
        } catch { clear(); self.error = "Apple Wallet could not connect. Check device availability and access in Settings." }
    }

    @MainActor private func load(_ account: UUID) async {
        busy = true; error = nil; discardExport(); selection.removeAll(); activity = []
        defer { busy = false }
        do {
            guard try await store.authorizationStatus() == .authorized else { clear(); return }
            let query = TransactionQuery(sortDescriptors:[SortDescriptor(\FinanceKit.Transaction.transactionDate,order:.reverse)],
                                         predicate:#Predicate<FinanceKit.Transaction> { $0.accountID == account },limit:250,offset:0)
            activity = try await store.transactions(query:query).filter { $0.postedDate != nil && $0.status == .booked }
            if activity.isEmpty { error = "Apple Wallet did not return posted transactions for this account." }
        } catch { self.error = "Apple Wallet activity could not be loaded." }
    }

    @MainActor private func prepareExport() async {
        busy = true; error = nil; discardExport()
        defer { busy = false }
        do {
            guard try await store.authorizationStatus() == .authorized else { clear(); return }
            let formatter = DateFormatter()
            formatter.calendar = Calendar(identifier:.gregorian)
            formatter.locale = Locale(identifier:"en_US_POSIX")
            formatter.dateFormat = "yyyy-MM-dd"
            var lines = ["Date,Payee,Debit,Credit,Currency,Transaction ID"]
            for row in activity where selection.contains(row.id) {
                guard let date = row.postedDate else { continue }
                let value = NSDecimalNumber(decimal:abs(row.transactionAmount.amount)).stringValue
                let credit = row.creditDebitIndicator == .credit
                let label = row.merchantName ?? row.transactionDescription
                let cells = [formatter.string(from:date),label,credit ? "" : value,credit ? value : "",
                             row.transactionAmount.currencyCode,"applewallet:"+row.id.uuidString.lowercased()]
                lines.append(cells.map(cell).joined(separator:","))
            }
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("budget-wallet-\(UUID().uuidString).csv")
            try Data(lines.joined(separator:"\n").utf8).write(to:file,options:[.atomic,.completeFileProtection])
            export = file
        } catch { self.error = "Could not prepare the Wallet CSV." }
    }

    private func cell(_ input: String) -> String {
        let safe = input.first.map { "=+-@\t\r".contains($0) } == true ? "'" + input : input
        return "\"" + safe.replacingOccurrences(of:"\"",with:"\"\"") + "\""
    }

    @MainActor private func validatePermission() async {
        if (try? await store.authorizationStatus()) != .authorized { clear() }
    }
    private func clear() {
        accounts = []; activity = []; selection.removeAll(); discardExport()
    }
    private func discardExport() {
        if let export { try? FileManager.default.removeItem(at:export) }
        export = nil
    }
}
#endif
