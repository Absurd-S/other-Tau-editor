package com.txiong.tau_mobile

import android.app.AlarmManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import java.util.Calendar

class TauWidgetRefreshReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    TauWidgetUpdater.refreshAll(context)
  }

  companion object {
    fun schedule(context: Context) {
      val manager = AppWidgetManager.getInstance(context)
      val hasWidgets = listOf(TauTodayWidgetProvider::class.java, TauFlashcardWidgetProvider::class.java)
        .any { manager.getAppWidgetIds(ComponentName(context, it)).isNotEmpty() }
      val alarm = context.getSystemService(AlarmManager::class.java)
      val pending = PendingIntent.getBroadcast(
        context, 2401, Intent(context, TauWidgetRefreshReceiver::class.java),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
      if (!hasWidgets) {
        alarm.cancel(pending)
        return
      }
      val midnight = Calendar.getInstance().apply {
        add(Calendar.DAY_OF_MONTH, 1)
        set(Calendar.HOUR_OF_DAY, 0)
        set(Calendar.MINUTE, 0)
        set(Calendar.SECOND, 0)
        set(Calendar.MILLISECOND, 0)
      }
      // 不申请精确闹钟权限；省电策略可能延迟投递，读取快照时仍须校验日期。
      alarm.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, midnight.timeInMillis, pending)
    }
  }
}
