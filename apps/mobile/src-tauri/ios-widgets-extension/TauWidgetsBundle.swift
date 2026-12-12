import SwiftUI
import WidgetKit

@main
struct TauWidgetsBundle: WidgetBundle {
    var body: some Widget {
        TauTodayWidget()
        TauCaptureWidget()
        TauFlashcardWidget()
    }
}
