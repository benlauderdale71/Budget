import SwiftUI
import UniformTypeIdentifiers

struct AppleCardStatement: View {
    @EnvironmentObject private var model: AppModel
    @State private var account = ""
    @State private var picking = false
    @State private var busy = false
    @State private var preview: WalletImportPreview?
    @State private var selected = Set<Int>()
    @State private var submitted: [Int]?
    @State private var result = ""
    @State private var error = ""

    private var destinations: [Dashboard.Account] {
        guard let dashboard = model.dashboard else { return [] }
        return dashboard.accounts.filter {
            $0.spaceId == dashboard.spaceId && $0.kind == "credit_card" && $0.currency == "USD" && !$0.archived
        }
    }

    var body: some View {
        List {
            Section("Statement") {
                Text("Export a CSV from Apple Card in Wallet and save it to Files. Budget HQ Pro will preview it before posting anything.")
                Link("Apple Card export instructions", destination: URL(string: "https://support.apple.com/en-us/102284")!)
                if destinations.isEmpty {
                    Text("Add an active USD credit-card account to this budget space in the web app.")
                }
                Picker("Credit-card account", selection: $account) {
                    Text("Choose an account").tag("")
                    ForEach(destinations) { Text($0.name).tag($0.id) }
                }
                .disabled(busy || submitted != nil)
                .onChange(of: account) { _, _ in resetPreview() }
                Button("Choose CSV from Files") { picking = true }
                    .disabled(busy || submitted != nil || !destinations.contains { $0.id == account })
                if !error.isEmpty { Text(error).foregroundStyle(.red) }
                if !result.isEmpty { Text(result) }
            }
            if let preview {
                Section("Review transactions") {
                    ForEach(preview.rows) { row in
                        let hold = holdReason(row, in: preview)
                        Toggle(isOn: Binding(get: { selected.contains(row.id) }, set: { include in
                            if include { selected.insert(row.id) } else { selected.remove(row.id) }
                        })) {
                            Text(row.payee ?? "Transaction")
                            if let date = row.date { Text(date).font(.caption) }
                            if let amount = row.amountMinor {
                                Text((Decimal(amount) / 100).formatted(.currency(code: "USD")))
                            }
                            if let hold { Text(hold).font(.caption).foregroundStyle(.secondary) }
                        }.disabled(busy || submitted != nil || hold != nil)
                    }
                    Button(submitted == nil ? "Import \(selected.count) selected" : "Retry import") {
                        Task { await commit(preview) }
                    }.disabled(busy || selected.isEmpty)
                    if submitted != nil { Button("Clear preview") { resetPreview() }.disabled(busy) }
                    Link("Review payments and possible matches on the web", destination: AppModel.origin.appendingPathComponent("import"))
                }
            }
        }
        .navigationTitle("Apple Card CSV")
        .fileImporter(isPresented: $picking, allowedContentTypes: [.commaSeparatedText, .plainText]) { choice in
            if case .success(let url) = choice { Task { await load(url) } }
        }
    }

    private func holdReason(_ row: WalletImportPreview.Row, in preview: WalletImportPreview) -> String? {
        if let message = row.errors.first { return message }
        if row.duplicate { return "Already imported" }
        if row.possibleMatch { return "Possible match. Review on the web." }
        if preview.groups.contains(where: { $0.requiresTransferReview == true && $0.rowNumbers.contains(row.id) }) {
            return "Card payment. Review its funding account on the web."
        }
        return nil
    }

    @MainActor private func load(_ url: URL) async {
        resetPreview()
        guard let space = model.dashboard?.spaceId else { return }
        let home = model.household, destination = account
        busy = true
        defer { busy = false }
        do {
            let csv = try readStatement(url)
            let next = try await model.previewWallet(csv, accountId: destination, householdId: home,
                                                     spaceId: space, appleCardStatement: true)
            guard model.household == home, model.dashboard?.spaceId == space, account == destination else { return }
            preview = next
            selected = Set(next.rows.filter { holdReason($0, in: next) == nil }.map(\.id))
        } catch {
            self.error = error.localizedDescription
        }
    }

    @MainActor private func commit(_ preview: WalletImportPreview) async {
        guard let space = model.dashboard?.spaceId else { return }
        let home = model.household, destination = account, rows = submitted ?? selected.sorted()
        submitted = rows
        busy = true
        error = ""
        defer { busy = false }
        do {
            let note = try await model.confirmWallet(preview.batchId, accountId: destination, householdId: home,
                                                     spaceId: space, rowNumbers: rows)
            guard model.household == home, account == destination else { return }
            resetPreview()
            result = note
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func readStatement(_ url: URL) throws -> String {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        guard let data = try file.read(upToCount: 2_000_001), data.count <= 2_000_000,
              let text = String(data: data, encoding: .utf8), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw StatementError.invalidFile
        }
        return text
    }

    private func resetPreview() {
        preview = nil
        selected = []
        submitted = nil
        result = ""
        error = ""
    }

    private enum StatementError: LocalizedError {
        case invalidFile
        var errorDescription: String? { "Choose a nonempty UTF-8 Apple Card CSV under 2 MB." }
    }
}
