import SwiftUI
import WidgetKit

struct TauCaptureProvider: TimelineProvider {
    func placeholder(in context: Context) -> TauWidgetEntry {
        TauWidgetEntry(date: Date(), snapshot: .placeholder, isStale: false)
    }

    func getSnapshot(in context: Context, completion: @escaping (TauWidgetEntry) -> Void) {
        completion(TauWidgetEntry(date: Date(), snapshot: nil, isStale: false))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<TauWidgetEntry>) -> Void) {
        let entry = TauWidgetEntry(date: Date(), snapshot: nil, isStale: false)
        completion(Timeline(entries: [entry], policy: .never))
    }
}

struct TauCaptureWidgetView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var colorScheme
    let entry: TauWidgetEntry

    var body: some View {
        switch family {
        case .accessoryCircular:
            lockScreenVoiceButton
        default:
            if #available(iOSApplicationExtension 17.0, *) {
                smallCaptureCard
            } else {
                legacyCaptureCard
            }
        }
    }

    private var lockScreenVoiceButton: some View {
        ZStack {
            Circle().fill(Color.white.opacity(0.16))
            VStack(spacing: 2) {
                Image(systemName: "mic.fill")
                    .font(.system(size: 18, weight: .semibold))
                Text("说一段")
                    .font(.system(size: 9, weight: .bold))
            }
        }
        .widgetURL(TauWidgetSnapshotStore.actionUrl("voice"))
        .tauWidgetContainerBackground(.clear)
    }

    private var legacyCaptureCard: some View {
        let p = TauPaperPalette(scheme: colorScheme)
        return VStack(alignment: .leading, spacing: 12) {
            Text("Tau · 语音速记")
                .font(.system(size: 12, weight: .bold))
                .foregroundColor(p.ink2)
            Spacer(minLength: 0)
            Image(systemName: "mic.fill")
                .font(.system(size: 30, weight: .semibold))
                .foregroundColor(p.accent)
            Text("说一段")
                .font(.system(size: 18, weight: .bold))
                .foregroundColor(p.ink1)
            Text("轻点开始语音速记")
                .font(.system(size: 11))
                .foregroundColor(p.ink2)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .widgetURL(TauWidgetSnapshotStore.actionUrl("voice"))
        .tauWidgetContainerBackground(p.surface)
    }

    private var smallCaptureCard: some View {
        let p = TauPaperPalette(scheme: colorScheme)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 5) {
                Text("τ")
                    .font(.system(size: 10, weight: .heavy))
                    .foregroundColor(p.inkInverse)
                    .frame(width: 16, height: 16)
                    .background(p.accent)
                    .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                Text("极速收集")
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundColor(p.ink2)
            }

            Link(destination: TauWidgetSnapshotStore.actionUrl("voice")) {
                HStack(spacing: 8) {
                    Image(systemName: "mic.fill")
                        .font(.system(size: 16, weight: .bold))
                    VStack(alignment: .leading, spacing: 1) {
                        Text("语音速记")
                            .font(.system(size: 13, weight: .bold))
                            .lineLimit(1)
                        Text("打开即开麦")
                            .font(.system(size: 10.5))
                            .opacity(0.85)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                }
                .foregroundColor(p.inkInverse)
                .padding(.horizontal, 11)
                .padding(.vertical, 9)
                .background(p.accent)
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            }

            HStack(spacing: 7) {
                Link(destination: TauWidgetSnapshotStore.actionUrl("capture")) {
                    VStack(spacing: 3) {
                        Image(systemName: "square.and.pencil")
                            .font(.system(size: 13, weight: .semibold))
                        Text("写卡片")
                            .font(.system(size: 11, weight: .bold))
                            .lineLimit(1)
                    }
                    .foregroundColor(p.ink1)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(.vertical, 6)
                    .background(p.hover)
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(p.line2, lineWidth: 1)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                }

                Link(destination: TauWidgetSnapshotStore.actionUrl("todo/new")) {
                    VStack(spacing: 3) {
                        Image(systemName: "checkmark.square")
                            .font(.system(size: 13, weight: .semibold))
                        Text("新待办")
                            .font(.system(size: 11, weight: .bold))
                            .lineLimit(1)
                    }
                    .foregroundColor(p.ink1)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(.vertical, 6)
                    .background(p.hover)
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(p.line2, lineWidth: 1)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
            }
        }
        .padding(12)
        .tauWidgetContainerBackground(p.surface)
    }
}

struct TauCaptureWidget: Widget {
    let kind = "TauCaptureWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: TauCaptureProvider()) { entry in
            TauCaptureWidgetView(entry: entry)
        }
        .configurationDisplayName("Tau · 极速收集")
        .description("主屏一键语音速记、写卡片与新建待办；支持锁屏圆形速记。")
        .supportedFamilies([.systemSmall, .accessoryCircular])
        .contentMarginsDisabled()
    }
}
