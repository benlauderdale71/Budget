import AuthenticationServices
import CryptoKit
import Security
import SwiftUI
import UIKit
import WidgetKit

@main
struct BudgetHQApp: App {
    @StateObject private var model = AppModel()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            NavigationStack {
                List {
                    if let error = model.error { Text(error).foregroundStyle(.red) }
                    if model.signedIn {
                        Picker("Household", selection: $model.household) {
                            Text("Choose").tag("")
                            ForEach(model.households) { Text($0.name).tag($0.id) }
                        }
                        if model.spaces.count > 1 {
                            Picker("Budget space", selection: $model.space) {
                                Text("Default budget space").tag("")
                                ForEach(model.spaces) { Text($0.name).tag($0.id) }
                            }
                        }
                        if let dashboard = model.dashboard {
                            Section("Overview") {
                                LabeledContent("Accounts", value: dashboard.accounts.count.formatted())
                                LabeledContent("Items to review", value: dashboard.reviewCount.formatted())
                            }
                            Section("Recent activity") {
                                ForEach(dashboard.recent) { transaction in
                                    VStack(alignment: .leading) {
                                        Text(model.privacy ? "Transaction" : transaction.payee)
                                        Text(transaction.date).font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }
                        Section("Tools") {
                            NavigationLink("Apple Wallet") { WalletReview().environmentObject(model).id(model.dashboardSelection) }
                            Link("Open the full web app", destination: AppModel.origin)
                            Toggle("Hide private details", isOn: $model.privacy)
                            Button("Sign out", role: .destructive) { Task { await model.signOut() } }
                        }
                    } else {
                        Text("Sign in with your Budget HQ Pro web account.")
                        Button("Sign in") { model.signIn() }.disabled(model.connecting)
                    }
                }
                .navigationTitle("Budget HQ Pro")
                .task { if model.signedIn { await model.refreshHouseholds() } }
                .task(id: model.dashboardSelection) { await model.refreshDashboard() }
                .refreshable { await model.refreshDashboard() }
                .onChange(of: phase) { _, current in
                    if current == .active {
                        Task { await model.refreshDashboard() }
                    }
                }
                .onChange(of: model.privacy) { _, _ in model.updateWidget() }
            }
        }
    }
}

struct Home: Decodable, Identifiable { let id: String; let name: String }
struct Dashboard: Decodable {
    struct Activity: Decodable, Identifiable { let id: String; let payee: String; let date: String }
    struct Account: Decodable, Identifiable {
        let id: String
        let name: String
        let kind: String
        let spaceId: String
        let currency: String
        let archived: Bool
    }
    let spaceId: String
    let spaces: [Home]
    let accounts: [Account]
    let recent: [Activity]
    let reviewCount: Int
}

struct WalletImportPreview: Decodable {
    struct Row: Decodable, Identifiable {
        var id: Int { rowNumber }
        let rowNumber: Int
        let payee: String?
        let date: String?
        let amountMinor: Int?
        let currency: String?
        let errors: [String]
        let duplicate: Bool
        let possibleMatch: Bool
    }
    struct Group: Decodable {
        let rowNumbers: [Int]
        let requiresTransferReview: Bool?
    }
    let batchId: String
    let rows: [Row]
    let groups: [Group]
}

private enum Keychain {
    static let query: [String:Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "com.budgethqpro.ios",
        kSecAttrAccount as String: "session",
    ]
    static func read() -> String? {
        var output: CFTypeRef?
        let search = query.merging([kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]) { _, value in value }
        guard SecItemCopyMatching(search as CFDictionary,&output) == errSecSuccess, let data = output as? Data else { return nil }
        return String(data:data,encoding:.utf8)
    }
    static func save(_ token: String) throws {
        let data = Data(token.utf8)
        let status = SecItemUpdate(query as CFDictionary, [kSecValueData as String:data] as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else { throw AppError.keychain }
        let entry = query.merging([kSecValueData as String:data,kSecAttrAccessible as String:kSecAttrAccessibleWhenUnlockedThisDeviceOnly]) { _, value in value }
        guard SecItemAdd(entry as CFDictionary,nil) == errSecSuccess else { throw AppError.keychain }
    }
    static func clear() { SecItemDelete(query as CFDictionary) }
}

private enum AppError: LocalizedError, Equatable {
    case invalid, unavailable, expired, keychain
    var errorDescription: String? {
        switch self {
        case .invalid: return "The sign-in response was invalid. Try signing in again."
        case .unavailable: return "The account service is unavailable. Try again shortly."
        case .expired: return "Your session expired. Sign in again."
        case .keychain: return "The phone could not store the session securely."
        }
    }
}

private final class FixedOrigin: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor
final class AppModel: NSObject, ObservableObject, ASWebAuthenticationPresentationContextProviding {
    static let origin = URL(string: "https://budgethqpro.com")!
    @Published var household = "" {
        didSet {
            if oldValue != household {
                spaces = []
                space = ""
                dashboard = nil
                updateWidget()
            }
        }
    }
    @Published var space = "" {
        didSet {
            if oldValue != space {
                dashboard = nil
                updateWidget()
            }
        }
    }
    @Published private(set) var spaces: [Home] = []
    var dashboardSelection: [String] { [household, space] }
    @Published var privacy = true
    @Published private(set) var households: [Home] = []
    @Published private(set) var dashboard: Dashboard?
    @Published private(set) var signedIn = false
    @Published private(set) var connecting = false
    @Published private(set) var error: String?
    private var auth: ASWebAuthenticationSession?
    private var dashboardRequest = UUID()
    private var token = Keychain.read()
    private let api = URLSession(configuration:.ephemeral,delegate:FixedOrigin(),delegateQueue:nil)

    override init() {
        super.init()
        signedIn = token != nil
    }
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
            .first(where: \.isKeyWindow) ?? ASPresentationAnchor()
    }
    func signIn() {
        guard !connecting else { return }
        error = nil
        do {
            let verifier = try nonce(), state = try nonce()
            let challenge = urlSafe(Data(SHA256.hash(data: Data(verifier.utf8))))
            var target = URLComponents(url: Self.origin.appendingPathComponent("apple/sign-in"), resolvingAgainstBaseURL:false)!
            target.queryItems = [URLQueryItem(name:"state",value:state),URLQueryItem(name:"challenge",value:challenge)]
            let session = ASWebAuthenticationSession(url:target.url!,callbackURLScheme:"com.budgethqpro.ios") { [weak self] url, failure in
                Task { @MainActor in
                    guard let self else { return }
                    defer { self.connecting = false; self.auth = nil }
                    if let failure = failure as? ASWebAuthenticationSessionError, failure.code == .canceledLogin { return }
                    do {
                        guard let url, url.host == "auth", url.path == "/return", url.scheme == "com.budgethqpro.ios",
                              let items = URLComponents(url:url,resolvingAgainstBaseURL:false)?.queryItems,
                              items.filter({ $0.name == "state" }).map(\.value) == [state],
                              let code = items.first(where:{ $0.name == "code" })?.value else { throw AppError.invalid }
                        struct Session: Decodable { let token: String }
                        let reply: Session = try await self.request("api/auth/apple/exchange", json:["code":code,"verifier":verifier,"state":state])
                        try Keychain.save(reply.token)
                        self.token = reply.token
                        self.signedIn = true
                        await self.refreshHouseholds()
                    } catch { self.error = error.localizedDescription }
                }
            }
            session.presentationContextProvider = self
            connecting = true
            auth = session
            if !session.start() { connecting = false; auth = nil; error = "Could not open website sign-in." }
        } catch { self.error = error.localizedDescription }
    }
    func refreshHouseholds() async {
        guard let active = token else { return }
        struct Homes: Decodable { let households: [Home] }
        do {
            let response: Homes = try await request("api/households", token:active)
            guard token == active else { return }
            households = response.households
            if !households.contains(where:{ $0.id == household }) { household = households.first?.id ?? "" }
        } catch { report(error) }
    }
    func refreshDashboard() async {
        guard let active = token, let home = UUID(uuidString:household) else { dashboard = nil; updateWidget(); return }
        let selected = dashboardSelection
        let query = space.isEmpty ? [] : [URLQueryItem(name: "spaceId", value: space)]
        let requestId = UUID()
        dashboardRequest = requestId
        do {
            let response: Dashboard = try await request("api/households/\(home.uuidString.lowercased())/dashboard",
                                                        token:active, query:query)
            guard token == active && dashboardSelection == selected && dashboardRequest == requestId && !Task.isCancelled else { return }
            error = nil
            spaces = response.spaces
            dashboard = response
            updateWidget()
        } catch {
            if token == active && dashboardSelection == selected && dashboardRequest == requestId && !Task.isCancelled { report(error) }
        }
    }
    func updateWidget() {
        let value = privacy ? nil : dashboard.map { WidgetSnapshot(date:.now,accountCount:$0.accounts.count,reviews:$0.reviewCount) }
        WidgetSnapshot.save(value)
        WidgetCenter.shared.reloadTimelines(ofKind:"BudgetOverview")
    }
    func previewWallet(_ csv: String, accountId: String, householdId: String, spaceId: String,
                       appleCardStatement: Bool = false) async throws -> WalletImportPreview {
        guard let active = token, let uuid = UUID(uuidString: householdId), household == householdId,
              let dashboard, dashboard.spaceId == spaceId,
              dashboard.accounts.contains(where: { $0.id == accountId && $0.spaceId == spaceId && !$0.archived })
        else { throw AppError.unavailable }
        var fields = ["spaceId": spaceId, "accountId": accountId, "format": "csv", "text": csv]
        if appleCardStatement { fields["profile"] = "apple-card" }
        return try await request("api/households/\(uuid.uuidString.lowercased())/import/preview", json: fields, token: active)
    }
    func confirmWallet(_ batchId: String, accountId: String, householdId: String, spaceId: String, rowNumbers: [Int]) async throws -> String {
        guard let active = token, household == householdId, let home = UUID(uuidString: householdId),
              let batch = UUID(uuidString: batchId), let dashboard, dashboard.spaceId == spaceId,
              dashboard.accounts.contains(where: { $0.id == accountId && $0.spaceId == spaceId && !$0.archived })
        else { throw AppError.unavailable }
        struct Selection: Encodable { let accountId: String; let rowNumbers: [Int] }
        struct Result: Decodable { let note: String }
        let result: Result = try await request("api/households/\(home.uuidString.lowercased())/import/\(batch.uuidString.lowercased())/commit",
            json: Selection(accountId: accountId, rowNumbers: rowNumbers), token: active)
        if token == active && household == householdId { await refreshDashboard() }
        return result.note
    }
    func signOut() async {
        let active = token
        clear()
        if let active {
            struct Reply: Decodable { let ok: Bool }
            let _: Reply? = try? await request("api/auth/logout",json:[String:String](),token:active)
        }
    }
    private func clear() {
        Keychain.clear()
        token = nil; signedIn = false; dashboard = nil; households = []; household = ""; privacy = true
        updateWidget()
    }
    private func report(_ failure: Error) {
        if (failure as? AppError) == .expired { clear() }
        error = failure.localizedDescription
    }
    private func request<T: Decodable>(_ path: String, json: (any Encodable)? = nil, token: String? = nil,
                                       query: [URLQueryItem] = []) async throws -> T {
        var url = Self.origin.appendingPathComponent(path)
        if !query.isEmpty {
            guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { throw AppError.invalid }
            components.queryItems = query
            guard let target = components.url else { throw AppError.invalid }
            url = target
        }
        var request = URLRequest(url:url)
        request.timeoutInterval = 20
        request.setValue("application/json",forHTTPHeaderField:"Accept")
        if let token { request.setValue("Bearer \(token)",forHTTPHeaderField:"Authorization") }
        if let json {
            request.httpMethod = "POST"
            request.httpBody = try JSONEncoder().encode(json)
            request.setValue("application/json",forHTTPHeaderField:"Content-Type")
        }
        let (data,response) = try await api.data(for:request)
        guard let http = response as? HTTPURLResponse else { throw AppError.unavailable }
        if http.statusCode == 401 { throw AppError.expired }
        guard (200..<300).contains(http.statusCode) else { throw AppError.unavailable }
        return try JSONDecoder().decode(T.self,from:data)
    }
    private func nonce() throws -> String {
        var bytes = Data(count:32)
        let result = bytes.withUnsafeMutableBytes { buffer in
            SecRandomCopyBytes(kSecRandomDefault,32,buffer.baseAddress!)
        }
        guard result == errSecSuccess else { throw AppError.unavailable }
        return urlSafe(bytes)
    }
    private func urlSafe(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of:"+",with:"-").replacingOccurrences(of:"/",with:"_").replacingOccurrences(of:"=",with:"")
    }
}
