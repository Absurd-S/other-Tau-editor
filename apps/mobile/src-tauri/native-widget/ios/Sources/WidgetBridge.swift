import Dispatch
import WidgetKit

@_cdecl("tau_widget_reload_timelines")
public func reloadWidgetTimelines() {
    if #available(iOS 14.0, *) {
        DispatchQueue.main.async {
            WidgetCenter.shared.reloadAllTimelines()
        }
    }
}
