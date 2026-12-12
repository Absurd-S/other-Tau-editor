package com.txiong.tau_mobile

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.net.Uri
import android.view.View
import android.widget.RemoteViews
import androidx.core.content.ContextCompat

class TauTodayWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
    updateWidgets(context, appWidgetManager, appWidgetIds)
    TauWidgetRefreshReceiver.schedule(context)
  }

  override fun onDisabled(context: Context) {
    TauWidgetRefreshReceiver.schedule(context)
  }

  companion object {
    private val ROW_IDS = intArrayOf(
      R.id.widget_agenda_row_0,
      R.id.widget_agenda_row_1,
      R.id.widget_agenda_row_2,
    )
    private val BAR_IDS = intArrayOf(
      R.id.widget_agenda_bar_0,
      R.id.widget_agenda_bar_1,
      R.id.widget_agenda_bar_2,
    )
    private val TIME_IDS = intArrayOf(
      R.id.widget_agenda_time_0,
      R.id.widget_agenda_time_1,
      R.id.widget_agenda_time_2,
    )
    private val TITLE_IDS = intArrayOf(
      R.id.widget_agenda_title_0,
      R.id.widget_agenda_title_1,
      R.id.widget_agenda_title_2,
    )

    fun updateWidgets(context: Context, manager: AppWidgetManager, widgetIds: IntArray) {
      val snapshot = TauWidgetStore.readSnapshot(context)
      val todayIso = TauWidgetStore.todayIso()
      val (dateLabel, weekday) = TauWidgetStore.todayDisplay()
      val isStale = snapshot != null && snapshot.date.isNotEmpty() && snapshot.date != todayIso

      for (widgetId in widgetIds) {
        val views = RemoteViews(context.packageName, R.layout.widget_tau_today)
        views.setTextViewText(R.id.widget_today_date, dateLabel)
        views.setTextViewText(R.id.widget_today_weekday, weekday)

        views.setOnClickPendingIntent(
          R.id.widget_today_header_btn,
          TauWidgetStore.actionPendingIntent(context, "tau://action/agenda", 2001)
        )
        views.setOnClickPendingIntent(
          R.id.widget_today_state_box,
          TauWidgetStore.actionPendingIntent(context, "tau://action/agenda", 2002)
        )
        views.setOnClickPendingIntent(
          R.id.widget_today_btn_voice,
          TauWidgetStore.actionPendingIntent(context, "tau://action/voice", 2003)
        )
        views.setOnClickPendingIntent(
          R.id.widget_today_btn_todo,
          TauWidgetStore.actionPendingIntent(context, "tau://action/todo/new", 2004)
        )

        val fcUri = if (snapshot?.topDeckId != null && !isStale && snapshot.dueCount > 0) {
          "tau://action/flashcard?deckId=${snapshot.topDeckId}"
        } else {
          "tau://action/flashcard"
        }
        views.setOnClickPendingIntent(
          R.id.widget_today_fc_pill,
          TauWidgetStore.actionPendingIntent(context, fcUri, 2005)
        )

        val fcText: String
        val fcDone: Boolean
        if (snapshot == null || isStale) {
          fcText = "待刷新"
          fcDone = false
        } else if (snapshot.dueCount > 0) {
          fcText = "${snapshot.dueCount} 张待复习"
          fcDone = false
        } else if (snapshot.reviewedToday > 0) {
          fcText = "复习已清空"
          fcDone = true
        } else {
          fcText = "闪卡 0"
          fcDone = true
        }
        views.setTextViewText(R.id.widget_today_fc_pill, fcText)
        views.setInt(
          R.id.widget_today_fc_pill,
          "setBackgroundResource",
          if (fcDone) R.drawable.bg_tau_fc_pill_done else R.drawable.bg_tau_fc_pill
        )
        views.setTextColor(
          R.id.widget_today_fc_pill,
          ContextCompat.getColor(context, if (fcDone) R.color.tau_widget_ok else R.color.tau_widget_tag4)
        )

        for (i in ROW_IDS.indices) {
          views.setViewVisibility(ROW_IDS[i], View.GONE)
        }

        if (snapshot == null) {
          views.setViewVisibility(R.id.widget_today_state_box, View.VISIBLE)
          views.setTextViewText(R.id.widget_today_state_title, "轻点打开 Tau 同步今日议程")
          views.setTextColor(R.id.widget_today_state_title, ContextCompat.getColor(context, R.color.tau_widget_ink_1))
          views.setTextViewText(R.id.widget_today_state_sub, "随时点右下角说一段或快速建待办")
          views.setTextViewText(R.id.widget_today_summary, "打开 Tau 后自动更新")
        } else if (isStale) {
          views.setViewVisibility(R.id.widget_today_state_box, View.VISIBLE)
          views.setTextViewText(R.id.widget_today_state_title, "新的一天 · 轻点同步今日议程")
          views.setTextColor(R.id.widget_today_state_title, ContextCompat.getColor(context, R.color.tau_widget_ink_1))
          views.setTextViewText(R.id.widget_today_state_sub, "已自动隐藏昨日缓存，避免误看过期日程与待办")
          views.setTextViewText(R.id.widget_today_summary, "跨午夜待刷新")
        } else if (snapshot.agenda.isNotEmpty()) {
          views.setViewVisibility(R.id.widget_today_state_box, View.GONE)
          for (i in 0 until minOf(snapshot.agenda.size, ROW_IDS.size)) {
            val row = snapshot.agenda[i]
            views.setViewVisibility(ROW_IDS[i], View.VISIBLE)
            views.setImageViewResource(
              BAR_IDS[i],
              if (row.kind == "todo") R.drawable.bg_tau_bar_todo else R.drawable.bg_tau_bar_calendar
            )
            views.setTextViewText(TIME_IDS[i], row.time)
            views.setTextViewText(TITLE_IDS[i], row.title)
            val targetUri = if (row.id.isNotBlank()) {
              "tau://action/agenda?target=${Uri.encode(row.id)}"
            } else {
              "tau://action/agenda"
            }
            views.setOnClickPendingIntent(
              ROW_IDS[i],
              TauWidgetStore.actionPendingIntent(context, targetUri, 2010 + i)
            )
          }
          views.setTextViewText(
            R.id.widget_today_summary,
            snapshot.summaryMeta.ifBlank { "今日待办余 ${snapshot.todayRemaining} 项" }
          )
        } else if (snapshot.totalCompleted > 0 || snapshot.reviewedToday > 0) {
          views.setViewVisibility(R.id.widget_today_state_box, View.VISIBLE)
          views.setTextViewText(R.id.widget_today_state_title, "今天安排已全部清空")
          views.setTextColor(R.id.widget_today_state_title, ContextCompat.getColor(context, R.color.tau_widget_ok))
          views.setTextViewText(
            R.id.widget_today_state_sub,
            "已完成 ${snapshot.totalCompleted} 项待办与 ${snapshot.reviewedToday} 张闪卡复习"
          )
          views.setTextViewText(
            R.id.widget_today_summary,
            snapshot.summaryMeta.ifBlank { "今天很棒，保持节奏" }
          )
        } else {
          views.setViewVisibility(R.id.widget_today_state_box, View.VISIBLE)
          views.setTextViewText(R.id.widget_today_state_title, "今天还没有日程或待办")
          views.setTextColor(R.id.widget_today_state_title, ContextCompat.getColor(context, R.color.tau_widget_ink_1))
          views.setTextViewText(R.id.widget_today_state_sub, "点下方「说一段」或「+ 待办」，3 秒记下想法")
          views.setTextViewText(
            R.id.widget_today_summary,
            snapshot.summaryMeta.ifBlank { "随时记录第一条想法" }
          )
        }

        manager.updateAppWidget(widgetId, views)
      }
    }
  }
}
