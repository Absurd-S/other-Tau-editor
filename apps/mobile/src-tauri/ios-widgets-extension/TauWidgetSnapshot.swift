import Foundation
import SwiftUI
import WidgetKit

let tauAppGroupId = "group.com.txiong.tau-mobile"

struct WidgetAgendaItem: Codable, Identifiable {
    let id: String
    let kind: String
    let time: String
    let title: String
    let done: Bool
}

struct WidgetFlashcardsSnapshot: Codable {
    let dueCount: Int
    let reviewedToday: Int
    let dailyGoal: Int
    let topDeckId: Int?
    let topDeckName: String
}

struct WidgetTodosSnapshot: Codable {
    let todayRemaining: Int
    let overdueCount: Int
    let totalCompleted: Int
    let totalCount: Int
}

struct WidgetDiarySnapshot: Codable {
    let writtenToday: Bool
    let streak: Int
}

struct TauWidgetSnapshot: Codable {
    let version: Int
    let date: String
    let updatedAt: Int64
    let themeMode: String
    let summaryMeta: String
    let flashcards: WidgetFlashcardsSnapshot
    let todos: WidgetTodosSnapshot
    let agenda: [WidgetAgendaItem]
    let diary: WidgetDiarySnapshot

    static var placeholder: TauWidgetSnapshot {
        TauWidgetSnapshot(
            version: 1,
            date: TauWidgetSnapshotStore.todayIso(),
            updatedAt: Int64(Date().timeIntervalSince1970 * 1000),
            themeMode: "light",
            summaryMeta: "今日待办余 2 项",
            flashcards: WidgetFlashcardsSnapshot(
                dueCount: 12,
                reviewedToday: 8,
                dailyGoal: 20,
                topDeckId: nil,
                topDeckName: "系统设计与架构"
            ),
            todos: WidgetTodosSnapshot(todayRemaining: 2, overdueCount: 0, totalCompleted: 3, totalCount: 5),
            agenda: [
                WidgetAgendaItem(id: "cal:1", kind: "calendar", time: "10:00", title: "产品评审", done: false),
                WidgetAgendaItem(id: "todo:1", kind: "todo", time: "今天", title: "整理今日读书笔记", done: false),
            ],
            diary: WidgetDiarySnapshot(writtenToday: false, streak: 7)
        )
    }
}

struct TauWidgetEntry: TimelineEntry {
    let date: Date
    let snapshot: TauWidgetSnapshot?
    let isStale: Bool
}

enum TauWidgetSnapshotStore {
    static func todayIso(for date: Date = Date()) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }

    static func todayDisplay(for date: Date = Date()) -> (day: String, weekday: String) {
        let cal = Calendar.current
        let month = cal.component(.month, from: date)
        let day = cal.component(.day, from: date)
        let weekdays = ["", "周日", "周一", "周二", "周三", "周四", "周五", "周六"]
        let idx = cal.component(.weekday, from: date)
        let weekday = (idx >= 1 && idx < weekdays.count) ? weekdays[idx] : ""
        return ("\(month)月\(day)日", weekday)
    }

    static func loadSnapshot() -> TauWidgetSnapshot? {
        guard let container = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: tauAppGroupId
        ) else {
            return nil
        }
        let file = container
            .appendingPathComponent("WidgetSnapshot", isDirectory: true)
            .appendingPathComponent("widget-snapshot.json")
        guard let data = try? Data(contentsOf: file) else {
            return nil
        }
        return try? JSONDecoder().decode(TauWidgetSnapshot.self, from: data)
    }

    static func nextMidnightRefreshDate(from now: Date = Date()) -> Date {
        let cal = Calendar.current
        if let tomorrow = cal.date(byAdding: .day, value: 1, to: cal.startOfDay(for: now)) {
            return tomorrow.addingTimeInterval(60)
        }
        return now.addingTimeInterval(3600)
    }

    static func buildTimeline() -> Timeline<TauWidgetEntry> {
        let now = Date()
        let snapshot = loadSnapshot()
        let today = todayIso(for: now)
        let isStale = snapshot.map { !$0.date.isEmpty && $0.date != today } ?? false
        let current = TauWidgetEntry(date: now, snapshot: snapshot, isStale: isStale)
        let midnight = nextMidnightRefreshDate(from: now)
        let staleEntry = TauWidgetEntry(date: midnight, snapshot: snapshot, isStale: true)
        return Timeline(entries: [current, staleEntry], policy: .after(midnight))
    }

    static func actionUrl(_ path: String, target: String? = nil, deckId: Int? = nil) -> URL {
        var url = URLComponents()
        url.scheme = "tau"
        url.host = "action"
        url.path = "/\(path)"
        if let target { url.queryItems = [URLQueryItem(name: "target", value: target)] }
        if let deckId { url.queryItems = [URLQueryItem(name: "deckId", value: String(deckId))] }
        return url.url ?? URL(string: "tau://action/agenda")!
    }
}

struct TauPaperPalette {
    let scheme: ColorScheme

    var surface: Color {
        scheme == .dark
            ? Color(red: 0.176, green: 0.153, blue: 0.122)
            : Color(red: 1.0, green: 0.992, blue: 0.976)
    }

    var ink1: Color {
        scheme == .dark
            ? Color(red: 0.925, green: 0.894, blue: 0.835)
            : Color(red: 0.263, green: 0.224, blue: 0.173)
    }

    var ink2: Color {
        scheme == .dark
            ? Color(red: 0.725, green: 0.678, blue: 0.600)
            : Color(red: 0.416, green: 0.361, blue: 0.286)
    }

    var ink3: Color {
        scheme == .dark
            ? Color(red: 0.541, green: 0.486, blue: 0.412)
            : Color(red: 0.612, green: 0.557, blue: 0.478)
    }

    var inkInverse: Color {
        scheme == .dark
            ? Color(red: 0.137, green: 0.114, blue: 0.086)
            : Color(red: 1.0, green: 0.973, blue: 0.937)
    }

    var accent: Color {
        scheme == .dark
            ? Color(red: 0.839, green: 0.506, blue: 0.325)
            : Color(red: 0.663, green: 0.329, blue: 0.176)
    }

    var hover: Color {
        scheme == .dark ? Color.white.opacity(0.075) : Color(red: 0.263, green: 0.224, blue: 0.173).opacity(0.055)
    }

    var line2: Color {
        scheme == .dark ? Color.white.opacity(0.12) : Color(red: 0.263, green: 0.224, blue: 0.173).opacity(0.09)
    }

    var track: Color {
        scheme == .dark
            ? Color(red: 0.275, green: 0.239, blue: 0.192)
            : Color(red: 0.894, green: 0.859, blue: 0.788)
    }

    var ok: Color {
        scheme == .dark
            ? Color(red: 0.553, green: 0.690, blue: 0.537)
            : Color(red: 0.333, green: 0.439, blue: 0.325)
    }

    var okSoft: Color {
        scheme == .dark ? ok.opacity(0.18) : Color(red: 0.898, green: 0.929, blue: 0.886)
    }

    var tag2: Color {
        scheme == .dark
            ? Color(red: 0.537, green: 0.682, blue: 0.812)
            : Color(red: 0.314, green: 0.443, blue: 0.553)
    }

    var tag4: Color {
        scheme == .dark
            ? Color(red: 0.831, green: 0.729, blue: 0.451)
            : Color(red: 0.604, green: 0.510, blue: 0.247)
    }

    var tag4Soft: Color {
        scheme == .dark ? tag4.opacity(0.18) : Color(red: 0.965, green: 0.937, blue: 0.839)
    }
}

extension View {
    @ViewBuilder
    func tauWidgetContainerBackground(_ color: Color) -> some View {
        if #available(iOSApplicationExtension 17.0, *) {
            containerBackground(for: .widget) { color }
        } else {
            background(color)
        }
    }
}
