package app.tauri.replica_work

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

internal object ReplicaNetwork {
  external fun update(event: String, id: String, millis: Long)
}

internal class ReplicaRequest(
  val period: String,
  val upload: Boolean,
  private val network: (String, String, Long) -> Unit = ReplicaNetwork::update
) {
  val id = UUID.randomUUID().toString()
  val deadline = SystemClock.elapsedRealtime() + 120_000
  @Volatile var claimed = false
    private set

  @Synchronized
  fun claim(): Long {
    val remaining = deadline - SystemClock.elapsedRealtime()
    if (claimed || done.count == 0L || remaining <= 0) return 0L
    network("claim", id, remaining)
    claimed = true
    return System.currentTimeMillis() + remaining
  }
  private val done = CountDownLatch(1)
  private var outcome = "stopped"

  fun live() = done.count != 0L && SystemClock.elapsedRealtime() < deadline

  @Synchronized
  fun complete(value: String) {
    if (done.count == 0L) return
    outcome = if (live()) value else "timeout"
    if (claimed) network("finish", id, 0L)
    done.countDown()
  }

  fun await(): String {
    val remaining = (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0)
    if (!done.await(remaining, TimeUnit.MILLISECONDS)) complete("timeout")
    return outcome
  }
}

/** 系统任务只唤醒原宿主，不能脱离它打开资料库或读取插件凭据。 */
class ReplicaWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
  private val main = Handler(Looper.getMainLooper())
  private val request = ReplicaRequest(inputData.getString("period").orEmpty(), inputData.getBoolean("upload", false))

  override fun doWork(): Result {
    main.post {
      val plugin = ReplicaWorkPlugin.current.get()
      when {
        isStopped -> request.complete("stopped")
        plugin == null -> request.complete("orphan")
        else -> plugin.begin(request)
      }
    }
    val outcome = try {
      request.await()
    } catch (_: InterruptedException) {
      request.complete("stopped")
      Thread.currentThread().interrupt()
      "stopped"
    } finally {
      main.post { ReplicaWorkPlugin.current.get()?.stop(request) }
    }
    return when (outcome) {
      "done", "idle" -> Result.success()
      "orphan" -> {
        // 冷启动没有插件注册表，保留主库待办，停止旧进程留下的周期任务。
        if (!request.upload) WorkManager.getInstance(applicationContext).cancelWorkById(id)
        Result.failure()
      }
      "retry", "busy" -> if (request.upload && runAttemptCount < 2) Result.retry() else Result.failure()
      else -> Result.failure()
    }
  }

  override fun onStopped() {
    request.complete("stopped")
    main.post { ReplicaWorkPlugin.current.get()?.stop(request) }
  }
}
