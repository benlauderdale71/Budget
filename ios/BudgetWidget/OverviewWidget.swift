import SwiftUI
import WidgetKit

struct OverviewEntry: TimelineEntry {
    let date: Date
    let snapshot: WidgetSnapshot?
}

struct OverviewProvider: TimelineProvider {
    func placeholder(in context: Context) -> OverviewEntry {
        OverviewEntry(date: .now, snapshot: WidgetSnapshot(date: .now, accountCount: 3, reviews: 2))
    }
    func getSnapshot(in context: Context, completion: @escaping (OverviewEntry) -> Void) {
        completion(OverviewEntry(date: .now, snapshot: WidgetSnapshot.read()))
    }
    func getTimeline(in context: Context, completion: @escaping (Timeline<OverviewEntry>) -> Void) {
        let now = Date()
        let snapshot = WidgetSnapshot.read()
        var entries = [OverviewEntry(date: now, snapshot: snapshot)]
        if let snapshot { entries.append(OverviewEntry(date: snapshot.date.addingTimeInterval(86_400), snapshot: nil)) }
        completion(Timeline(entries: entries, policy: .after(now.addingTimeInterval(3_600))))
    }
}

@main
struct OverviewWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "BudgetOverview", provider: OverviewProvider()) { entry in
            VStack(alignment: .leading, spacing: 8) {
                Text("Budget HQ Pro").font(.headline)
                if let snapshot = entry.snapshot {
                    Text("\(snapshot.accountCount) accounts")
                    Text("\(snapshot.reviews) items to review")
                    Text(snapshot.date, style: .relative).font(.caption).foregroundStyle(.secondary)
                } else {
                    Text("Open the app to refresh your overview.").font(.subheadline)
                }
            }
            .privacySensitive()
            .containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("Budget overview")
        .description("Account and review counts from your latest refresh.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}
