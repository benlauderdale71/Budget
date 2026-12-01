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
    @EnvironmentObject private var model: AppModel
    @State private var accounts: [Account] = []
    @State private var activity: [FinanceKit.Transaction] = []
    @State private var selection = Set<UUID>()
    @State private var error: String?
    @State private var busy = false
    @State private var export: URL?
    @State private var destination = ""
    @State private var preview: WalletImportPreview?
    @State private var chosen = Set<Int>()
    @State private var result: String?
    @Environment(\.scenePhase) private var phase
    let store = FinanceStore.shared

    private var destinations: [Dashboard.Account] {
        guard let dashboard = model.dashboard else { return [] }
        return dashboard.accounts.filter { !$0.archived && $0.spaceId == dashboard.spaceId }
    }

    var body: some View {
        List {
            Section {
                Text("Choose a Wallet account and select the posted transactions you want to review.")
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
                                resetReview()
                                if selected { selection.insert(row.id) } else { selection.remove(row.id) }
                            }))
                        Text("\(NSDecimalNumber(decimal: row.transactionAmount.amount).stringValue) \(row.transactionAmount.currencyCode)")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                .disabled(busy)
                Section("Import into Budget HQ Pro") {
                    Picker("Ledger account", selection: $destination) {
                        Text("Choose an account").tag("")
                        ForEach(destinations) { Text("\($0.name) (\($0.currency))").tag($0.id) }
                    }
                    .onChange(of: destination) { _, _ in resetReview() }
                    .disabled(busy)
                    Button("Preview selected transactions") { Task { await prepareReview() } }
                        .disabled(selection.isEmpty || busy || !destinations.contains { $0.id == destination })
                    if let result { Text(result) }
                }
                if let preview {
                    Section("Review import") {
                        ForEach(preview.rows) { row in
                            let reason = holdReason(row, in: preview)
                            Toggle(isOn: Binding(get: { chosen.contains(row.id) }, set: { included in
                                if included { chosen.insert(row.id) } else { chosen.remove(row.id) }
                            })) {
                                Text(row.payee ?? "Wallet transaction")
                                if let amount = formattedAmount(row) { Text(amount).font(.caption) }
                                if let detail = reason ?? row.date { Text(detail).font(.caption).foregroundStyle(.secondary) }
                            }.disabled(reason != nil || busy)
                        }
                        Button("Import \(chosen.count) transactions") { Task { await confirm(preview) } }
                            .disabled(chosen.isEmpty || busy)
                    }
                }
                Button("Prepare CSV export") { Task { await prepareExport() } }.disabled(selection.isEmpty || busy)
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
        .onDisappear { clear() }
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
        busy = true; error = nil; resetReview(); selection.removeAll(); activity = []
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
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("budget-wallet-\(UUID().uuidString).csv")
            try Data(csv(spreadsheet: true).utf8).write(to:file,options:[.atomic,.completeFileProtection])
            export = file
        } catch { self.error = "Could not prepare the Wallet CSV." }
    }

    @MainActor private func prepareReview() async {
        busy = true; error = nil; resetReview()
        let account = destination, home = model.household, selected = selection
        defer { busy = false }
        do {
            guard try await store.authorizationStatus() == .authorized else { clear(); return }
            let review = try await model.previewWallet(csv(spreadsheet: false), accountId: account, householdId: home)
            guard model.household == home, destination == account, selected == selection else { return }
            preview = review
            chosen = Set(review.rows.filter { holdReason($0, in: review) == nil }.map(\.id))
        } catch { self.error = error.localizedDescription }
    }

    @MainActor private func confirm(_ review: WalletImportPreview) async {
        busy = true; error = nil
        let account = destination, home = model.household, rows = chosen.sorted()
        defer { busy = false }
        do {
            guard try await store.authorizationStatus() == .authorized else { clear(); return }
            guard preview?.batchId == review.batchId else { return }
            let note = try await model.confirmWallet(review.batchId, accountId: account, householdId: home, rowNumbers: rows)
            guard model.household == home, preview?.batchId == review.batchId else { return }
            resetReview(); selection.removeAll(); result = note
        } catch { self.error = error.localizedDescription }
    }

    private func holdReason(_ row: WalletImportPreview.Row, in review: WalletImportPreview) -> String? {
        if let first = row.errors.first { return first }
        if row.duplicate { return "Already imported" }
        if row.possibleMatch { return "Possible ledger match. Review using web Import." }
        if let currency = row.currency, currency != destinations.first(where: { $0.id == destination })?.currency {
            return "Currency differs from the ledger account."
        }
        if review.groups.first(where: { $0.rowNumbers.contains(row.id) })?.requiresTransferReview == true {
            return "Resolve this transfer in web Import."
        }
        return nil
    }

    private func formattedAmount(_ row: WalletImportPreview.Row) -> String? {
        guard let minor = row.amountMinor, let currency = row.currency else { return nil }
        let formatter = NumberFormatter()
        formatter.numberStyle = .currency
        formatter.currencyCode = currency
        let amount = Decimal(minor) / pow(Decimal(10), formatter.maximumFractionDigits)
        return formatter.string(from: NSDecimalNumber(decimal: amount))
    }

    private func csv(spreadsheet: Bool) -> String {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        var lines = ["Date,Payee,Debit,Credit,Currency,Transaction ID"]
        for row in activity where selection.contains(row.id) {
            guard let date = row.postedDate else { continue }
            let value = NSDecimalNumber(decimal: abs(row.transactionAmount.amount)).stringValue
            let credit = row.creditDebitIndicator == .credit
            let label = row.merchantName ?? row.transactionDescription
            let cells = [formatter.string(from: date), label, credit ? "" : value, credit ? value : "",
                         row.transactionAmount.currencyCode, "applewallet:" + row.id.uuidString.lowercased()]
            lines.append(cells.map { input in
                let safe = spreadsheet && input.first.map { "=+-@\t\r".contains($0) } == true ? "'" + input : input
                return "\"" + safe.replacingOccurrences(of: "\"", with: "\"\"") + "\""
            }.joined(separator: ","))
        }
        return lines.joined(separator: "\n")
    }

    @MainActor private func validatePermission() async {
        if (try? await store.authorizationStatus()) != .authorized { clear() }
    }
    private func clear() {
        accounts = []; activity = []; destination = ""; selection.removeAll(); resetReview()
    }
    private func resetReview() {
        preview = nil; chosen.removeAll(); result = nil; discardExport()
    }
    private func discardExport() {
        if let export { try? FileManager.default.removeItem(at:export) }
        export = nil
    }
}
#endif
