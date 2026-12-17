package app.tauri.replica_work

import android.os.Looper
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.work.Configuration
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import app.tauri.plugin.Invoke
import com.fasterxml.jackson.databind.ObjectMapper
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ReplicaWorkTest {
  @Test
  fun `任务结束必须先撤销原生网络且不能被迟到的领取复活`() {
    val events = mutableListOf<Pair<String, String>>()
    val request = ReplicaRequest("period", true) { action, id, _ -> events.add(action to id) }
    assertTrue(request.claim() > 0)
    request.complete("stopped")
    assertEquals(0L, request.claim())
    request.complete("done")
    assertEquals("stopped", request.await())
    assertEquals(listOf("claim" to request.id, "finish" to request.id), events)
  }

  @Test
  fun `主线程恢复时已过期的任务不再接纳成功或撤销下轮排期`() {
    val delayed = ReplicaRequest("background", false)
    val completed = ReplicaRequest("background", false)
    completed.complete("done")
    org.robolectric.shadows.ShadowSystemClock.advanceBy(java.time.Duration.ofMinutes(3))
    delayed.complete("done")
    assertEquals("timeout", delayed.await())
    assertEquals("done", completed.await())
  }

  @Test
  fun `切库后旧宿主不能撤销新任务，回到前台和关闭同步都释放调度`() {
    val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    val context = activity.get().applicationContext
    WorkManagerTestInitHelper.initializeTestWorkManager(
      context, Configuration.Builder().setExecutor(SynchronousExecutor()).build()
    )
    val work = WorkManager.getInstance(context)
    val plugin = ReplicaWorkPlugin(activity.get())
    plugin.network = { _, _, _ -> }
    plugin.load(WebView(activity.get()))
    fun configure(owner: String, enabled: Boolean) {
      val args = """{"owner":"$owner","enabled":$enabled,"pending":true}"""
      plugin.configure(Invoke(0, "configure", 1, 2, { _, _ -> }, args, ObjectMapper()))
      shadowOf(Looper.getMainLooper()).idle()
    }
    fun scheduled() = work.getWorkInfosByTag(ReplicaWorker::class.java.name)
      .get().filterNot { it.state.isFinished }.map { it.id }.toSet()

    try {
      configure("first", true)
      assertTrue(scheduled().isEmpty())
      activity.pause().stop()
      shadowOf(Looper.getMainLooper()).idle()
      val previous = scheduled()
      assertTrue(previous.isNotEmpty())
      configure("next", true)
      val next = scheduled()
      assertTrue(next.isNotEmpty())
      assertTrue(previous.intersect(next).isEmpty())
      configure("first", false)
      configure("next", true)
      assertEquals(next, scheduled())
      activity.restart().start().resume()
      assertTrue(scheduled().isEmpty())
      activity.pause().stop()
      shadowOf(Looper.getMainLooper()).idle()
      assertTrue(scheduled().isNotEmpty())
      configure("next", false)
      assertTrue(scheduled().isEmpty())
    } finally {
      activity.destroy()
      WorkManagerTestInitHelper.closeWorkDatabase()
    }
  }
}
