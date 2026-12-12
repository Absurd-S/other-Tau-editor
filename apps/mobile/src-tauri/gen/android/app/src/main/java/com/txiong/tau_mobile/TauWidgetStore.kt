package com.txiong.tau_mobile

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.net.Uri
import android.service.quicksettings.TileService
import androidx.core.content.ContextCompat
import java.io.File
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import org.json.JSONObject

internal data class WidgetAgendaRow(
  val id: String,
  val kind: String,
  val time: String,
  val title: String,
  val done: Boolean,
)

internal data class WidgetSnapshotData(
  val date: String,
  val summaryMeta: String,
  val dueCount: Int,
  val reviewedToday: Int,
  val dailyGoal: Int,
  val topDeckId: Long?,
  val topDeckName: String,
  val todayRemaining: Int,
  val totalCompleted: Int,
  val totalCount: Int,
  val agenda: List<WidgetAgendaRow>,
)

internal object TauWidgetStore {
  private const val SNAPSHOT_FILE = "widget-snapshot.json"

  fun todayIso(): String = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())

  fun todayDisplay(): Pair<String, String> {
    val cal = Calendar.getInstance()
    val month = cal.get(Calendar.MONTH) + 1
    val day = cal.get(Calendar.DAY_OF_MONTH)
    val weekday = when (cal.get(Calendar.DAY_OF_WEEK)) {
      Calendar.SUNDAY -> "周日"
      Calendar.MONDAY -> "周一"
      Calendar.TUESDAY -> "周二"
      Calendar.WEDNESDAY -> "周三"
      Calendar.THURSDAY -> "周四"
      Calendar.FRIDAY -> "周五"
      Calendar.SATURDAY -> "周六"
      else -> ""
    }
    return "${month}月${day}日" to weekday
  }

  fun readSnapshot(context: Context): WidgetSnapshotData? {
    val file = File(context.filesDir, SNAPSHOT_FILE)
    if (!file.isFile) return null
    return try {
      val root = JSONObject(file.readText(Charsets.UTF_8))
      val fc = root.optJSONObject("flashcards")
      val todos = root.optJSONObject("todos")
      val agendaArr = root.optJSONArray("agenda")
      val agenda = mutableListOf<WidgetAgendaRow>()
      if (agendaArr != null) {
        for (i in 0 until minOf(agendaArr.length(), 3)) {
          val row = agendaArr.optJSONObject(i) ?: continue
          agenda.add(
            WidgetAgendaRow(
              id = row.optString("id", ""),
              kind = row.optString("kind", "calendar"),
              time = row.optString("time", ""),
              title = row.optString("title", ""),
              done = row.optBoolean("done", false),
            )
          )
        }
      }
      val deckId = if (fc != null && fc.has("topDeckId") && !fc.isNull("topDeckId")) {
        fc.optLong("topDeckId")
      } else {
        null
      }
      WidgetSnapshotData(
        date = root.optString("date", ""),
        summaryMeta = root.optString("summaryMeta", ""),
        dueCount = fc?.optInt("dueCount", 0) ?: 0,
        reviewedToday = fc?.optInt("reviewedToday", 0) ?: 0,
        dailyGoal = fc?.optInt("dailyGoal", 20) ?: 20,
        topDeckId = deckId,
        topDeckName = fc?.optString("topDeckName", "") ?: "",
        todayRemaining = todos?.optInt("todayRemaining", 0) ?: 0,
        totalCompleted = todos?.optInt("totalCompleted", 0) ?: 0,
        totalCount = todos?.optInt("totalCount", 0) ?: 0,
        agenda = agenda,
      )
    } catch (_: Throwable) {
      null
    }
  }

  fun actionIntent(context: Context, uri: String): Intent {
    return Intent(Intent.ACTION_VIEW, Uri.parse(uri), context, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
    }
  }

  fun actionPendingIntent(context: Context, uri: String, requestCode: Int): PendingIntent {
    return PendingIntent.getActivity(
      context,
      requestCode,
      actionIntent(context, uri),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  fun renderProgressRingBitmap(context: Context, ratio: Float, completed: Boolean): Bitmap {
    val sizePx = (50 * context.resources.displayMetrics.density).toInt().coerceIn(80, 220)
    val strokePx = sizePx * 0.105f
    val bitmap = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    val inset = strokePx / 2f + 2f
    val bounds = RectF(inset, inset, sizePx - inset, sizePx - inset)

    val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      style = Paint.Style.STROKE
      strokeWidth = strokePx
      color = ContextCompat.getColor(context, R.color.tau_widget_track)
    }
    canvas.drawArc(bounds, 0f, 360f, false, trackPaint)

    val clamped = ratio.coerceIn(0f, 1f)
    if (clamped > 0f) {
      val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = strokePx
        strokeCap = Paint.Cap.ROUND
        color = ContextCompat.getColor(
          context,
          if (completed) R.color.tau_widget_ok else R.color.tau_widget_accent
        )
      }
      canvas.drawArc(bounds, -90f, clamped * 360f, false, fillPaint)
    }
    return bitmap
  }
}

internal object TauWidgetUpdater {
  fun refreshAll(context: Context) {
    TauWidgetRefreshReceiver.schedule(context)
    val manager = AppWidgetManager.getInstance(context)
    val todayIds = manager.getAppWidgetIds(ComponentName(context, TauTodayWidgetProvider::class.java))
    if (todayIds.isNotEmpty()) {
      TauTodayWidgetProvider.updateWidgets(context, manager, todayIds)
    }
    val captureIds = manager.getAppWidgetIds(ComponentName(context, TauCaptureWidgetProvider::class.java))
    if (captureIds.isNotEmpty()) {
      TauCaptureWidgetProvider.updateWidgets(context, manager, captureIds)
    }
    val flashcardIds = manager.getAppWidgetIds(ComponentName(context, TauFlashcardWidgetProvider::class.java))
    if (flashcardIds.isNotEmpty()) {
      TauFlashcardWidgetProvider.updateWidgets(context, manager, flashcardIds)
    }
    try {
      TileService.requestListeningState(context, ComponentName(context, TauVoiceTileService::class.java))
      TileService.requestListeningState(context, ComponentName(context, TauTodoTileService::class.java))
    } catch (_: Throwable) {
      // 某些 ROM 在后台限制磁贴监听唤醒，忽略即可
    }
  }
}
