package app.tauri.replica_work

import android.app.ActivityManager
import android.content.Context
import android.os.Build
import android.os.Process
import android.util.AtomicFile
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors

/** 原生进程可以比 WebView 活得久。只在冷启动时归因上次退出。 */
internal object ReplicaExit {
  private val io = Executors.newSingleThreadExecutor()
  private val session = UUID.randomUUID().toString()
  private var started = false
  private var last = ""
  private val stages = setOf("start", "transfer", "audit", "replay", "projection", "commit",
    "attachments", "idle", "waiting", "error", "stopped", "worker-error")
  private val roundId = Regex("[a-z0-9-]{1,64}")

  fun record(context: Context, stage: String, round: String) {
    if (stage !in stages || !roundId.matches(round)) return
    val app = context.applicationContext
    val time = System.currentTimeMillis()
    io.execute {
      try {
        val prefs = app.getSharedPreferences("replica-exit", Context.MODE_PRIVATE)
        if (!started) {
          started = true
          val pid = prefs.getInt("pid", 0)
          val since = prefs.getLong("time", 0)
          if (pid > 0 && since > 0) {
            val previous = prefs.getString("session", null)
            val report = previousExit(app, pid, since, time, previous)
              .put("stage", prefs.getString("stage", null)?.takeIf { it in stages })
              .put("round", prefs.getString("round", null)?.takeIf { roundId.matches(it) })
            val dir = File(app.dataDir, ".editor/logs")
            dir.mkdirs()
            val file = AtomicFile(File(dir, "replica-exit.json"))
            val stream = file.startWrite()
            try {
              stream.write(report.toString().toByteArray())
              file.finishWrite(stream)
            } catch (error: Exception) {
              file.failWrite(stream)
              throw error
            }
          }
          if (Build.VERSION.SDK_INT >= 30) {
            runCatching {
              app.getSystemService(ActivityManager::class.java).setProcessStateSummary(session.toByteArray())
            }.onFailure { Log.w("ReplicaExit", "Process summary unavailable") }
          }
        } else if (stage == "start") {
          Log.i("ReplicaExit", "WebView recreated in the same process")
          return@execute
        }
        if (last == "$round/$stage") return@execute
        if (prefs.edit().putString("session", session).putInt("pid", Process.myPid())
            .putLong("time", time).putString("stage", stage).putString("round", round).commit()) {
          last = "$round/$stage"
        } else Log.w("ReplicaExit", "Could not persist sync stage")
      } catch (error: Exception) {
        Log.w("ReplicaExit", "Could not capture process state")
      }
    }
  }

  internal fun previousExit(app: Context, pid: Int, since: Long, time: Long, previous: String?): JSONObject {
    val report = JSONObject().put("pid", pid).put("stageTime", since)
      .put("reason", 0)
    if (Build.VERSION.SDK_INT >= 30 && previous != null) {
      runCatching {
        val service = app.getSystemService(ActivityManager::class.java)
        report.put("lowMemoryReporting", ActivityManager.isLowMemoryKillReportSupported())
        val record = service.getHistoricalProcessExitReasons(null, pid, 8).firstOrNull {
          matchesExit(app.packageName, pid, since, time, previous, it.processName,
            it.pid, it.timestamp, it.processStateSummary)
        }
        if (record != null) {
          report.put("reason", record.reason).put("status", record.status)
            .put("time", record.timestamp).put("importance", record.importance)
          if (record.pss > 0) report.put("pssKiB", record.pss)
          if (record.rss > 0) report.put("rssKiB", record.rss)
        }
      }.onFailure { Log.w("ReplicaExit", "Exit history unavailable") }
    }
    return report
  }

  internal fun matchesExit(app: String, pid: Int, since: Long, now: Long, session: String,
                          processName: String?, processId: Int, time: Long, summary: ByteArray?) =
    processName == app && processId == pid && time in since..now &&
      (summary == null || session.toByteArray().contentEquals(summary))
}
