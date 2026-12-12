package com.txiong.tau_mobile

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.widget.RemoteViews

class TauFlashcardWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
    updateWidgets(context, appWidgetManager, appWidgetIds)
    TauWidgetRefreshReceiver.schedule(context)
  }

  override fun onDisabled(context: Context) {
    TauWidgetRefreshReceiver.schedule(context)
  }

  companion object {
    fun updateWidgets(context: Context, manager: AppWidgetManager, widgetIds: IntArray) {
      val snapshot = TauWidgetStore.readSnapshot(context)
      val todayIso = TauWidgetStore.todayIso()
      val isStale = snapshot != null && snapshot.date.isNotEmpty() && snapshot.date != todayIso

      for (widgetId in widgetIds) {
        val views = RemoteViews(context.packageName, R.layout.widget_tau_flashcard)

        val countText: String
        val unitText: String
        val deckText: String
        val subText: String
        val ratio: Float
        val isDone: Boolean

        if (snapshot == null || isStale) {
          countText = "—"
          unitText = "等待刷新"
          deckText = if (isStale) "快照来自昨天" else "轻点同步闪卡"
          subText = "打开 Tau 更新今日排期"
          ratio = 0f
          isDone = false
        } else if (snapshot.dueCount == 0 && snapshot.reviewedToday > 0) {
          countText = "0"
          unitText = "今日已完成"
          deckText = snapshot.topDeckName.ifBlank { "全部牌组已清空" }
          subText = "今日已复习 ${snapshot.reviewedToday} 张"
          ratio = 1f
          isDone = true
        } else if (snapshot.dueCount == 0) {
          countText = "0"
          unitText = "待复习闪卡"
          deckText = "还没有到期闪卡"
          subText = "去牌组新建或导入"
          ratio = 0f
          isDone = false
        } else {
          val total = (snapshot.dueCount + snapshot.reviewedToday).coerceAtLeast(1)
          countText = snapshot.dueCount.toString()
          unitText = "待复习闪卡"
          deckText = snapshot.topDeckName.ifBlank { "全部牌组" }
          subText = "今日已复习 ${snapshot.reviewedToday} 张"
          ratio = snapshot.reviewedToday.toFloat() / total.toFloat()
          isDone = false
        }

        views.setTextViewText(R.id.widget_fc_count, countText)
        views.setTextViewText(R.id.widget_fc_unit, unitText)
        views.setTextViewText(R.id.widget_fc_deck, deckText)
        views.setTextViewText(R.id.widget_fc_sub, subText)
        views.setImageViewBitmap(
          R.id.widget_fc_ring,
          TauWidgetStore.renderProgressRingBitmap(context, ratio, isDone)
        )

        val uri = if (snapshot?.topDeckId != null && !isStale && snapshot.dueCount > 0) {
          "tau://action/flashcard?deckId=${snapshot.topDeckId}"
        } else {
          "tau://action/flashcard"
        }
        views.setOnClickPendingIntent(
          R.id.widget_flashcard_root,
          TauWidgetStore.actionPendingIntent(context, uri, 2201)
        )
        manager.updateAppWidget(widgetId, views)
      }
    }
  }
}
