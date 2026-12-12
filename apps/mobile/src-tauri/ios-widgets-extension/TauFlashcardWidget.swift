import SwiftUI
import WidgetKit

struct TauFlashcardProvider: TimelineProvider {
    func placeholder(in context: Context) -> TauWidgetEntry {
        TauWidgetEntry(date: Date(), snapshot: .placeholder, isStale: false)
    }

    func getSnapshot(in context: Context, completion: @escaping (TauWidgetEntry) -> Void) {
        let snap = TauWidgetSnapshotStore.loadSnapshot() ?? .placeholder
        completion(TauWidgetEntry(date: Date(), snapshot: snap, isStale: false))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<TauWidgetEntry>) -> Void) {
        completion(TauWidgetSnapshotStore.buildTimeline())
    }
}

struct TauFlashcardWidgetView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var colorScheme
    let entry: TauWidgetEntry

    private var stats: (countText: String, unit: String, deck: String, sub: String, ratio: Double, done: Bool, url: URL) {
        guard let snap = entry.snapshot, !entry.isStale else {
            return (
                "—",
                "等待刷新",
                entry.isStale ? "快照来自昨天" : "轻点同步闪卡",
                "打开 Tau 更新今日排期",
                0,
                false,
                TauWidgetSnapshotStore.actionUrl("flashcard")
            )
        }
        let fc = snap.flashcards
        let url: URL = {
            if let deckId = fc.topDeckId, fc.dueCount > 0 {
                return TauWidgetSnapshotStore.actionUrl("flashcard", deckId: deckId)
            }
            return TauWidgetSnapshotStore.actionUrl("flashcard")
        }()
        if fc.dueCount == 0 && fc.reviewedToday > 0 {
            return ("0", "今日已完成", fc.topDeckName.isEmpty ? "全部牌组已清空" : fc.topDeckName, "今日已复习 \(fc.reviewedToday) 张", 1, true, url)
        }
        if fc.dueCount == 0 {
            return ("0", "待复习闪卡", "还没有到期闪卡", "去牌组新建或导入", 0, false, url)
        }
        let total = max(1, fc.dueCount + fc.reviewedToday)
        let ratio = min(1.0, Double(fc.reviewedToday) / Double(total))
        return ("\(fc.dueCount)", "待复习闪卡", fc.topDeckName.isEmpty ? "全部牌组" : fc.topDeckName, "今日已复习 \(fc.reviewedToday) 张", ratio, false, url)
    }

    var body: some View {
        switch family {
        case .accessoryCircular:
            lockScreenCircular
        default:
            smallCard
        }
    }

    private var lockScreenCircular: some View {
        let info = stats
        return ZStack {
            Circle()
                .stroke(Color.white.opacity(0.22), lineWidth: 3.5)
            Circle()
                .trim(from: 0, to: CGFloat(info.ratio))
                .stroke(Color.white, style: StrokeStyle(lineWidth: 3.5, lineCap: .round))
                .rotationEffect(.degrees(-90))
            VStack(spacing: 0) {
                Text(info.countText)
                    .font(.system(size: 17, weight: .bold).monospacedDigit())
                Text("待复习")
                    .font(.system(size: 8.5, weight: .bold))
                    .opacity(0.85)
            }
        }
        .padding(2)
        .widgetURL(info.url)
        .tauWidgetContainerBackground(.clear)
    }

    private var smallCard: some View {
        let p = TauPaperPalette(scheme: colorScheme)
        let info = stats
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 5) {
                Image(systemName: "rectangle.on.rectangle.angled")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundColor(p.ink2)
                Text("闪卡复习")
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundColor(p.ink2)
            }

            Spacer(minLength: 0)

            HStack(alignment: .center, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(info.countText)
                        .font(.system(size: 30, weight: .heavy).monospacedDigit())
                        .foregroundColor(p.ink1)
                    Text(info.unit)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundColor(p.ink3)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                ZStack {
                    Circle()
                        .stroke(p.track, lineWidth: 5)
                    Circle()
                        .trim(from: 0, to: CGFloat(info.ratio))
                        .stroke(info.done ? p.ok : p.accent, style: StrokeStyle(lineWidth: 5, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                }
                .frame(width: 48, height: 48)
            }

            Spacer(minLength: 0)

            VStack(alignment: .leading, spacing: 1) {
                Text(info.deck)
                    .font(.system(size: 12, weight: .bold))
                    .foregroundColor(p.ink1)
                    .lineLimit(1)
                Text(info.sub)
                    .font(.system(size: 10.5))
                    .foregroundColor(p.ink3)
                    .lineLimit(1)
            }
        }
        .padding(13)
        .widgetURL(info.url)
        .tauWidgetContainerBackground(p.surface)
    }
}

struct TauFlashcardWidget: Widget {
    let kind = "TauFlashcardWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: TauFlashcardProvider()) { entry in
            TauFlashcardWidgetView(entry: entry)
        }
        .configurationDisplayName("Tau · 闪卡复习")
        .description("实时展示待复习闪卡数与今日进度环，轻点直达首套到期牌组。")
        .supportedFamilies([.systemSmall, .accessoryCircular])
        .contentMarginsDisabled()
    }
}
