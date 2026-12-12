package com.txiong.tau_mobile

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.widget.RemoteViews

class TauCaptureWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
    updateWidgets(context, appWidgetManager, appWidgetIds)
  }

  companion object {
    fun updateWidgets(context: Context, manager: AppWidgetManager, widgetIds: IntArray) {
      for (widgetId in widgetIds) {
        val views = RemoteViews(context.packageName, R.layout.widget_tau_capture)
        views.setOnClickPendingIntent(
          R.id.widget_capture_btn_voice,
          TauWidgetStore.actionPendingIntent(context, "tau://action/voice", 2101)
        )
        views.setOnClickPendingIntent(
          R.id.widget_capture_btn_card,
          TauWidgetStore.actionPendingIntent(context, "tau://action/capture", 2102)
        )
        views.setOnClickPendingIntent(
          R.id.widget_capture_btn_todo,
          TauWidgetStore.actionPendingIntent(context, "tau://action/todo/new", 2103)
        )
        manager.updateAppWidget(widgetId, views)
      }
    }
  }
}
