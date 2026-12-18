package app.tauri.replica_work

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkManager
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.lang.ref.WeakReference
import java.util.UUID
import java.util.concurrent.TimeUnit

private const val PERIODIC = "tau.replica.periodic"
private const val UPLOAD = "tau.replica.upload"

@TauriPlugin
class ReplicaWorkPlugin(private val activity: Activity) : Plugin(activity), DefaultLifecycleObserver {
  companion object {
    internal var current = WeakReference<ReplicaWorkPlugin>(null)
  }

  internal var network: (String, String, Long) -> Unit = ReplicaNetwork::update
  private val main = Handler(Looper.getMainLooper())
  private val work by lazy { WorkManager.getInstance(activity.applicationContext) }
  private var stopped = false
  private var owner: String? = null
  private var pending = false
  private var period: String? = null
  private var uploadScheduled = false
  private var active: ReplicaRequest? = null

  override fun load(webView: WebView) {
    current.get()?.cancel()
    current = WeakReference(this)
    ReplicaExit.record(activity, "start", "local")
    (activity as LifecycleOwner).lifecycle.addObserver(this)
  }

  override fun onStop(owner: LifecycleOwner) {
    if (current.get() !== this) return
    network("background", "", 0L)
    stopped = true
    schedule()
  }

  override fun onStart(owner: LifecycleOwner) {
    if (current.get() !== this) return
    network("foreground", "", 0L)
    stopped = false
    cancel()
  }

  override fun onDestroy(owner: LifecycleOwner) {
    owner.lifecycle.removeObserver(this)
    if (current.get() === this) {
      cancel()
      current.clear()
    }
  }

  @Command
  fun diagnose(invoke: Invoke) {
    val args = invoke.getArgs()
    if (current.get() === this) ReplicaExit.record(activity, args.optString("stage"), args.optString("round"))
    invoke.resolve()
  }

  @Command
  fun configure(invoke: Invoke) {
    val args = invoke.getArgs()
    val key = args.getString("owner")
    main.post {
      if (current.get() !== this) return@post invoke.resolve()
      if (args.optBoolean("enabled")) {
        if (owner != key) cancel()
        owner = key
        pending = args.optBoolean("pending")
        schedule()
      } else if (owner == key) {
        owner = null
        cancel()
      }
      invoke.resolve()
    }
  }

  private fun schedule() {
    if (!stopped || owner == null || current.get() !== this) return
    val tag = period ?: UUID.randomUUID().toString()
    val data = Data.Builder().putString("period", tag)
    val constraints = Constraints.Builder()
      .setRequiredNetworkType(NetworkType.UNMETERED)
      .setRequiresBatteryNotLow(true)
      .build()
    if (period == null) {
      period = tag
      val check = PeriodicWorkRequest.Builder(ReplicaWorker::class.java, 15, TimeUnit.MINUTES)
        .setInitialDelay(15, TimeUnit.MINUTES)
        .setConstraints(constraints).setInputData(data.build()).build()
      work.enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.CANCEL_AND_REENQUEUE, check)
    }
    if (pending && active == null && !uploadScheduled) {
      uploadScheduled = true
      // 先让前台宿主完成离开时的一分钟收尾。
      val upload = OneTimeWorkRequest.Builder(ReplicaWorker::class.java)
        .setInitialDelay(90, TimeUnit.SECONDS)
        .setConstraints(constraints).setInputData(data.putBoolean("upload", true).build()).build()
      work.enqueueUniqueWork(UPLOAD, ExistingWorkPolicy.REPLACE, upload)
    }
  }

  private fun cancel() {
    if (period == null) return
    period = null
    uploadScheduled = false
    active?.let { stop(it) }
    work.cancelUniqueWork(UPLOAD)
    work.cancelUniqueWork(PERIODIC)
  }

  internal fun begin(request: ReplicaRequest) {
    val key = owner
    if (!request.live()) {
      request.complete("timeout")
      return
    }
    if (!stopped || key == null || request.period != period) {
      request.complete("orphan")
      return
    }
    if (active != null) {
      request.complete("busy")
      return
    }
    active = request
    trigger("run", JSObject().put("owner", key).put("id", request.id).put("upload", request.upload))
  }

  internal fun stop(request: ReplicaRequest) {
    if (active !== request) return
    active = null
    request.complete("stopped")
    trigger("cancel", JSObject().put("id", request.id))
  }

  @Command
  fun claim(invoke: Invoke) {
    val id = invoke.getArgs().getString("id")
    main.post {
      val request = active
      invoke.resolveObject(if (request?.id == id) request.claim() else 0L)
    }
  }

  @Command
  fun finish(invoke: Invoke) {
    val args = invoke.getArgs()
    main.post {
      val request = active
      if (request != null && request.id == args.getString("id") && request.claimed) {
        if (request.live()) {
          active = null
          request.complete(args.getString("outcome"))
        } else stop(request)
      }
      invoke.resolve()
    }
  }
}
