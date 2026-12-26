package expo.modules.gdotmesh

import java.io.Closeable
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.logging.Logger

/**
 * Shared bounded executor helpers for Android mesh transports (SEC-63).
 * Prevents unbounded thread creation under connection floods.
 */
object MeshExecutors {
  private val logger = Logger.getLogger("GdotMeshExecutors")

  const val DEFAULT_CORE_THREADS = 2
  const val DEFAULT_MAX_THREADS = 8
  const val DEFAULT_QUEUE_CAPACITY = 32

  fun newBoundedExecutor(
    namePrefix: String,
    coreThreads: Int = DEFAULT_CORE_THREADS,
    maxThreads: Int = DEFAULT_MAX_THREADS,
    queueCapacity: Int = DEFAULT_QUEUE_CAPACITY,
  ): ThreadPoolExecutor {
    require(coreThreads in 1..maxThreads) { "coreThreads must be in 1..maxThreads" }
    require(maxThreads <= 16) { "maxThreads must be <= 16" }
    require(queueCapacity >= 1) { "queueCapacity must be >= 1" }

    val counter = AtomicInteger(0)
    val factory = ThreadFactory { runnable ->
      val t = java.lang.Thread(runnable, "$namePrefix-${counter.incrementAndGet()}")
      t.isDaemon = true
      t
    }

    return ThreadPoolExecutor(
      coreThreads,
      maxThreads,
      30L,
      TimeUnit.SECONDS,
      LinkedBlockingQueue(queueCapacity),
      factory,
    ) { _, _ ->
      logger.warning("Rejected mesh task on bounded executor $namePrefix (pool/queue saturated)")
      throw RejectedExecutionException("Mesh executor $namePrefix saturated")
    }.apply {
      allowCoreThreadTimeOut(true)
    }
  }

  /**
   * Submits a socket/resource task to a bounded executor. If the pool and queue
   * are saturated, closes the resource immediately and logs instead of spawning
   * another thread.
   */
  fun executeOrClose(
    executor: ThreadPoolExecutor,
    resource: Closeable,
    task: () -> Unit,
  ): Boolean {
    return try {
      executor.execute(task)
      true
    } catch (_: RejectedExecutionException) {
      logger.warning("Closing incoming mesh connection: bounded executor saturated")
      try {
        resource.close()
      } catch (_: Throwable) {}
      false
    } catch (_: Throwable) {
      try {
        resource.close()
      } catch (_: Throwable) {}
      false
    }
  }
}
