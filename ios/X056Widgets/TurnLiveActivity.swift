import ActivityKit
import SwiftUI
import WidgetKit

@main
struct X056Widgets: WidgetBundle {
    var body: some Widget {
        TurnLiveActivity()
    }
}

/// A conversation's work on the Lock Screen and in the Dynamic Island: the task
/// it is on, a question to answer there, and what the reply said. The views are
/// in Shared/TurnViews.swift, where the unit tests can draw them too.
struct TurnLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: TurnActivityAttributes.self) { context in
            LockScreenTurn(attributes: context.attributes, state: context.state, stale: context.isStale)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .activitySystemActionForegroundColor(Turn.clay)
                .widgetURL(context.attributes.link)
        } dynamicIsland: { context in
            let s = context.state
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Turn.symbol(s)
                        .font(.title2)
                        .foregroundStyle(Turn.color(s))
                        .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Turn.clock(s)
                        .font(.headline.monospacedDigit())
                        .multilineTextAlignment(.trailing)
                        .frame(maxWidth: 70, alignment: .trailing)
                        .padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.center) {
                    VStack(spacing: 1) {
                        Text(context.attributes.title).font(.headline).lineLimit(1)
                        Text(context.attributes.project).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    TurnDetail(attributes: context.attributes, state: s, stale: context.isStale)
                        .padding(.horizontal, 4)
                        .dynamicTypeSize(...DynamicTypeSize.xLarge)
                }
            } compactLeading: {
                Turn.symbol(s).foregroundStyle(Turn.color(s))
            } compactTrailing: {
                Turn.short(s)
                    .font(.caption.monospacedDigit().weight(.semibold))
                    .foregroundStyle(s.isWaiting ? Turn.color(s) : .primary)
                    .lineLimit(1)
                    .frame(maxWidth: 52)
            } minimal: {
                Turn.symbol(s).foregroundStyle(Turn.color(s))
            }
            .keylineTint(Turn.color(s))
            .widgetURL(context.attributes.link)
        }
    }
}
