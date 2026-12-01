import Foundation

struct WidgetSnapshot: Codable {
    let date: Date
    let accountCount: Int
    let reviews: Int

    private static let group = "group.com.budgethqpro.ios"
    private static let key = "dashboard-summary"

    static func read() -> WidgetSnapshot? {
        guard let data = UserDefaults(suiteName: group)?.data(forKey: key),
              let snapshot = try? JSONDecoder().decode(WidgetSnapshot.self, from: data),
              Date().timeIntervalSince(snapshot.date) < 86_400 else { return nil }
        return snapshot
    }

    static func save(_ snapshot: WidgetSnapshot?) {
        let defaults = UserDefaults(suiteName: group)
        if let snapshot, let data = try? JSONEncoder().encode(snapshot) {
            defaults?.set(data, forKey: key)
        } else {
            defaults?.removeObject(forKey: key)
        }
    }
}
