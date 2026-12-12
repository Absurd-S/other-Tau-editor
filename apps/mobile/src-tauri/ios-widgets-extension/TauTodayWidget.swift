import SwiftUI
import WidgetKit

struct TauTodayProvider: TimelineProvider {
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

struct TauTodayWidgetView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var colorScheme
    let entry: TauWidgetEntry

    var body: some View {
        switch family {
        case .accessoryRectangular:
            lockScreenRectangular
        default:
            mediumCard
        }
    }

    private var lockScreenRectangular: some View {
        let snap = entry.snapshot
        let nextItem = snap?.agenda.first
        let title: String = {
            if entry.isStale || snap == nil { return "新的一天 · 轻点同步" }
            if let nextItem { return "\(nextItem.time) \(nextItem.title)" }
            if (snap?.todos.totalCompleted ?? 0) > 0 || (snap?.flashcards.reviewedToday ?? 0) > 0 {
                return "今日安排已全部完成"
            }
            return "暂无今日安排"
        }()
        let sub: String = {
            guard let snap, !entry.isStale else { return "打开 Tau 更新今日议程" }
            return "余 \(snap.todos.todayRemaining) 项待办 · 闪卡 \(snap.flashcards.dueCount) 张"
        }()

        return VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                Image(systemName: "calendar")
                    .font(.system(size: 10, weight: .bold))
                Text("TAU 今日")
                    .font(.system(size: 10, weight: .bold))
            }
            .opacity(0.8)
            Text(title)
                .font(.system(size: 13, weight: .semibold))
                .lineLimit(1)
            Text(sub)
                .font(.system(size: 11))
                .opacity(0.8)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .widgetURL(TauWidgetSnapshotStore.actionUrl("agenda"))
        .tauWidgetContainerBackground(.clear)
    }

    private var mediumCard: some View {
        let p = TauPaperPalette(scheme: colorScheme)
        let snap = entry.snapshot
        let display = TauWidgetSnapshotStore.todayDisplay(for: entry.date)
        let dueCount = snap?.flashcards.dueCount ?? 0
        let fcDone = !entry.isStale && snap != nil && dueCount == 0
        let fcLabel: String = {
            if entry.isStale || snap == nil { return "待刷新" }
            if dueCount > 0 { return "\(dueCount) 张待复习" }
            return (snap?.flashcards.reviewedToday ?? 0) > 0 ? "复习已清空" : "闪卡 0"
        }()
        let fcUrl: URL = {
            if let deckId = snap?.flashcards.topDeckId, !entry.isStale, dueCount > 0 {
                return TauWidgetSnapshotStore.actionUrl("flashcard", deckId: deckId)
            }
            return TauWidgetSnapshotStore.actionUrl("flashcard")
        }()

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Link(destination: TauWidgetSnapshotStore.actionUrl("agenda")) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(display.day)
                            .font(.system(size: 15, weight: .bold))
                            .foregroundColor(p.ink1)
                        Text(display.weekday)
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundColor(p.ink3)
                    }
                }
                Spacer(minLength: 4)
                Link(destination: fcUrl) {
                    Text(fcLabel)
                        .font(.system(size: 11, weight: .bold))
                        .foregroundColor(fcDone ? p.ok : p.tag4)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(fcDone ? p.okSoft : p.tag4Soft)
                        .clipShape(Capsule())
                }
            }

            if let snap, !entry.isStale, !snap.agenda.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(Array(snap.agenda.prefix(3))) { row in
                        let rowUrl = row.id.isEmpty
                            ? TauWidgetSnapshotStore.actionUrl("agenda")
                            : TauWidgetSnapshotStore.actionUrl("agenda", target: row.id)
                        Link(destination: rowUrl) {
                            HStack(spacing: 7) {
                                Capsule()
                                    .fill(row.kind == "todo" ? p.accent : p.tag2)
                                    .frame(width: 3, height: 14)
                                Text(row.time)
                                    .font(.system(size: 11, weight: .semibold).monospacedDigit())
                                    .foregroundColor(p.ink3)
                                    .frame(width: 36, alignment: .leading)
                                Text(row.title)
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .foregroundColor(p.ink1)
                                    .lineLimit(1)
                                Spacer(minLength: 0)
                            }
                        }
                    }
                }
                .frame(maxHeight: .infinity, alignment: .center)
            } else {
                Link(destination: TauWidgetSnapshotStore.actionUrl("agenda")) {
                    VStack(alignment: .leading, spacing: 3) {
                        if entry.isStale {
                            Text("新的一天 · 轻点同步今日议程")
                                .font(.system(size: 13, weight: .bold))
                                .foregroundColor(p.ink1)
                            Text("已自动隐藏昨日缓存，避免误看过期日程与待办")
                                .font(.system(size: 11.5))
                                .foregroundColor(p.ink3)
                                .lineLimit(2)
                        } else if let snap, snap.todos.totalCompleted > 0 || snap.flashcards.reviewedToday > 0 {
                            Text("今天安排已全部清空")
                                .font(.system(size: 13, weight: .bold))
                                .foregroundColor(p.ok)
                            Text("已完成 \(snap.todos.totalCompleted) 项待办与 \(snap.flashcards.reviewedToday) 张闪卡")
                                .font(.system(size: 11.5))
                                .foregroundColor(p.ink3)
                                .lineLimit(1)
                        } else {
                            Text("今天还没有日程或待办")
                                .font(.system(size: 13, weight: .bold))
                                .foregroundColor(p.ink1)
                            Text("点右下角「说一段」或「待办」，3 秒记下想法")
                                .font(.system(size: 11.5))
                                .foregroundColor(p.ink3)
                                .lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                }
            }

            HStack(spacing: 6) {
                Text(entry.isStale ? "跨午夜待刷新" : (snap?.summaryMeta ?? "打开 Tau 后自动同步"))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(p.ink3)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Link(destination: TauWidgetSnapshotStore.actionUrl("voice")) {
                    HStack(spacing: 4) {
                        Image(systemName: "mic.fill")
                            .font(.system(size: 10.5, weight: .bold))
                        Text("说一段")
                            .font(.system(size: 11.5, weight: .bold))
                    }
                    .foregroundColor(p.inkInverse)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(p.accent)
                    .clipShape(Capsule())
                }
                Link(destination: TauWidgetSnapshotStore.actionUrl("todo/new")) {
                    Text("+ 待办")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundColor(p.ink1)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(p.hover)
                        .overlay(Capsule().stroke(p.line2, lineWidth: 1))
                        .clipShape(Capsule())
                }
            }
        }
        .padding(14)
        .tauWidgetContainerBackground(p.surface)
    }
}

struct TauTodayWidget: Widget {
    let kind = "TauTodayWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: TauTodayProvider()) { entry in
            TauTodayWidgetView(entry: entry)
        }
        .configurationDisplayName("Tau · 今日速览")
        .description("展示今日议程与待复习闪卡数，配一键语音速记与新待办。")
        .supportedFamilies([.systemMedium, .accessoryRectangular])
        .contentMarginsDisabled()
    }
}
