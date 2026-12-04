package expo.modules.otpsmsconsent

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.util.Log
import com.facebook.react.HeadlessJsTaskService
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext

/** Matches the name passed to `AppRegistry.registerHeadlessTask` in JavaScript. */
private const val TASK_NAME = "OtpSmsAutoRead"

/**
 * How long the task may run before React Native tears it down regardless.
 *
 * Must match `TASK_TIMEOUT_MS` in `otpDeadline.ts`. This is a backstop, not the
 * working bound: the task gives itself a shorter budget in JavaScript and
 * returns when it runs out, so that it ends by finishing rather than by being
 * torn down — which is what lets the wake lock be released in order. The gap
 * between the two is margin, because that budget is a JavaScript timer and a
 * JavaScript timer only fires when the thread next gets round to it.
 *
 * The timeout also covers waiting, after that budget, for a token renewal to
 * be saved, which can take just over a minute when the portal answers late. It
 * stays well inside the roughly three minutes Android gives a short foreground
 * service.
 *
 * The ordinary run is one quick request against a machine on the same network
 * and finishes in well under a second. This exists only so a task that never
 * returns at all cannot hold the device awake.
 */
private const val TASK_TIMEOUT_MS = 120_000L

/**
 * How long a cold start may wait for React to load before it gives up.
 *
 * A load takes a few seconds on a slow phone. A load that fails reports
 * nothing, so without this bound the service would hold the capture slot and
 * the wake lock for the rest of the process. Together with [TASK_TIMEOUT_MS]
 * it stays inside the roughly three minutes Android gives a short foreground
 * service.
 */
private const val REACT_LOAD_TIMEOUT_MS = 30_000L

/**
 * What one start of the service must do.
 *
 * A second start merged into a running task still has to answer a foreground
 * start, because Android records that debt on the service even when the start
 * is coalesced. The running instance may be ordinary after an earlier
 * promotion failed, and Android ends the process at the deadline if the debt is
 * never paid.
 */
internal enum class CaptureStart { RUN, COALESCE, COALESCE_PROMOTE }

/**
 * Chooses what a start must do.
 *
 * @param claimed whether this start won the one-task slot.
 * @param owesForeground whether Android accepted it as a foreground start.
 * @return the action for this start.
 */
internal fun captureStart(claimed: Boolean, owesForeground: Boolean): CaptureStart =
  when {
    claimed -> CaptureStart.RUN
    owesForeground -> CaptureStart.COALESCE_PROMOTE
    else -> CaptureStart.COALESCE
  }

/**
 * A message passed straight to a task, with the pairing it was captured under
 * and the stash's wipe mark when it was read.
 */
internal data class PassedMessage(val connectionId: String, val stashMark: String, val arrival: Arrival)

/**
 * The message a start that merges into a running task must hold.
 *
 * A message that arrives while a window is live travels in the intent rather
 * than the stash. The follow-up wake a merged start queues carries no body and
 * drains only the stash, so dropping the intent would lose that message for
 * good. A follow-up wake has nothing to keep, and a message with no pairing, or
 * one the parser would reject, is not worth a stash slot. Nor is one with no
 * stash mark: nothing could tell whether an opt-out has wiped the stash since
 * it was read.
 *
 * It keeps the sender and time of the SMS itself, as a message the receiver
 * holds does, so a late delivery is not given a fresh lifetime.
 *
 * @param body the body the start carried, if any.
 * @param connectionId the pairing it was captured under, if any.
 * @param stashMark the stash's wipe mark when it was read, if any.
 * @param sender the address the SMS came from, if known.
 * @param receivedAt when the SMS was sent, in epoch milliseconds.
 * @return the message to hold, or null when there is nothing to keep.
 */
internal fun passedMessage(
  body: String?,
  connectionId: String?,
  stashMark: String?,
  sender: String?,
  receivedAt: Long,
): PassedMessage? =
  if (
    body.isNullOrEmpty() ||
      connectionId.isNullOrEmpty() ||
      stashMark.isNullOrEmpty() ||
      !mightCarryCode(body)
  ) {
    null
  } else {
    PassedMessage(connectionId, stashMark, Arrival(sender.orEmpty(), receivedAt, body))
  }

/**
 * Tracks this service's own task, so a finish is told apart by its id.
 *
 * expo-task-manager runs other headless tasks on the same JavaScript context,
 * and every finish there is reported to this service too. Only its own task's
 * finish may stop it. Once the service has ended, it starts nothing, so a React
 * load that completes late cannot start a task outside the one-task slot.
 */
internal class OwnTask {
  private var id: Int? = null

  private var ended = false

  /**
   * Starts the task, unless the service has ended.
   *
   * @param begin starts the task and returns its id.
   */
  fun start(begin: () -> Int) {
    if (ended) return
    id = begin()
  }

  /**
   * Reports whether a finished task is this service's own, once.
   *
   * @param taskId the task that finished.
   * @return true when this service's own task has finished.
   */
  fun finishes(taskId: Int): Boolean {
    if (ended || taskId != id) return false
    id = null
    return true
  }

  /** Marks the service ended; a later start starts nothing. */
  fun end() {
    ended = true
    id = null
  }
}

/** Identifies this service's notification; any stable non-zero value works. */
private const val NOTIFICATION_ID = 0x07B5

/** The channel the notification posts on, created on first use. */
private const val CHANNEL_ID = "otp_sms_capture"

/** Tags outcome-only log lines; never a message, a code, or an address. */
internal const val LOG_TAG = "OtpSmsAutoRead"

/**
 * Runs the JavaScript that submits a captured code, with no screen involved.
 *
 * Started by [OtpSmsAutoReadReceiver]. React Native spins up a JavaScript
 * context if one is not already running, runs the registered task, and then
 * lets the process go back to sleep.
 *
 * It runs as a short foreground service. A plain started service in a process
 * that has ever shown a screen still counts as cached, and Android freezes a
 * cached process within seconds, network and all, so the code never reached
 * the importer on a real phone. `shortService` needs no permission beyond
 * `FOREGROUND_SERVICE` and allows about three minutes, far longer than the task
 * may run. Android 12 and later hold back the notification of a service that
 * finishes within ten seconds, which an ordinary capture does.
 */
class OtpSmsAutoReadService : HeadlessJsTaskService() {
  /** Whether this instance holds the one capture wake. */
  private var ownsWake = false

  /** This instance's own task, told apart from others on the shared context. */
  private val ownTask = OwnTask()

  /** The task context this instance listens on, once its task has started. */
  private var taskContext: HeadlessJsTaskContext? = null

  /** Stops waiting for React to load, while this instance's task still waits. */
  private var cancelWait: (() -> Unit)? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val owesForeground = intent?.getBooleanExtra(EXTRA_FOREGROUND_START, false) == true
    // One task at a time. A message arriving mid-run is held, by the receiver
    // or by this merged start, and the running task drains the stash before it
    // returns; the pending marker gives it one follow-up for anything that
    // landed after that drain.
    if (!CaptureWakes.tryStart()) {
      Log.i(LOG_TAG, "coalesced")
      holdPassed(intent)
      // The running instance may be ordinary after an earlier promotion failed,
      // while Android still records this start's foreground debt. Pay it here;
      // the running task releases the wake when it finishes.
      if (captureStart(false, owesForeground) == CaptureStart.COALESCE_PROMOTE) {
        promote()
      }
      return START_NOT_STICKY
    }
    ownsWake = true
    intent?.removeExtra(EXTRA_FOREGROUND_START)
    // These are only for a merged start; the task has no use for them.
    intent?.removeExtra(EXTRA_STASH_MARK)
    intent?.removeExtra(EXTRA_SENDER)
    intent?.removeExtra(EXTRA_RECEIVED_AT)
    if (!promote() && owesForeground) {
      // Android accepted a foreground start, so it ends this process once the
      // service stops without having promoted itself, or once its deadline
      // passes. Nothing here can avert that. Starting the task would only race
      // it, and a task cut short between spending a refresh token and saving
      // the next one would end the user's session. Stopping now costs only this
      // attempt, which the user covers by typing the code.
      releaseWake()
      stopSelf(startId)
      return START_NOT_STICKY
    }
    val config = getTaskConfig(intent)
    if (config == null) {
      // No task can start, so nothing would ever stop this service.
      releaseWake()
      stopSelf(startId)
      return START_NOT_STICKY
    }
    startOnceReactLoads(config)
    return START_REDELIVER_INTENT
  }

  /**
   * Starts the task now if React has loaded, or as soon as it has.
   *
   * The base class would queue the task's start as a separate step, and once
   * it waits for React, nothing can call that wait off. Either way a service
   * stopped in between would still start a task, outside the one-task slot
   * and with no wake lock. Starting it here, in the same step that checks the
   * service is still running, rules that out, and the task's id is known at
   * once. React publishes its context before it can run JavaScript, so a
   * context with no running instance yet is waited for too.
   *
   * @param config the task to start.
   */
  private fun startOnceReactLoads(config: HeadlessJsTaskConfig) {
    val host = reactHost
    if (host == null) {
      Log.w(LOG_TAG, "no-react-host")
      stopSelf()
      return
    }
    acquireWakeLockNow(this)
    val context = host.currentReactContext
    if (context != null && context.hasActiveReactInstance()) {
      startOn(context, config)
      return
    }
    val giveUp = Runnable {
      Log.w(LOG_TAG, "react-load-timeout")
      endTask()
      stopSelf()
    }
    // React reports a load on the main thread, as starting a task requires.
    val listener =
      object : ReactInstanceEventListener {
        override fun onReactContextInitialized(context: ReactContext) {
          stopWaiting()
          startOn(context, config)
        }
      }
    cancelWait = {
      host.removeReactInstanceEventListener(listener)
      UiThreadUtil.removeOnUiThread(giveUp)
    }
    host.addReactInstanceEventListener(listener)
    UiThreadUtil.runOnUiThread(giveUp, REACT_LOAD_TIMEOUT_MS)
    host.start()
  }

  /**
   * Starts the task on a loaded context, unless this service has ended.
   *
   * @param context the loaded React context.
   * @param config the task to start.
   */
  private fun startOn(context: ReactContext, config: HeadlessJsTaskConfig) {
    ownTask.start {
      val tasks = HeadlessJsTaskContext.getInstance(context)
      tasks.addTaskEventListener(this)
      taskContext = tasks
      tasks.startTask(config)
    }
  }

  /** Calls off the wait for React to load, if there is one. */
  private fun stopWaiting() {
    cancelWait?.invoke()
    cancelWait = null
  }

  /** Ends this service's task: nothing starts from here on. */
  private fun endTask() {
    ownTask.end()
    stopWaiting()
  }

  /**
   * Holds the message this start was passed, which merging would otherwise drop.
   *
   * It is held under the pairing it was captured under, and only while that
   * pairing still owns the stash and no opt-out has wiped it since the message
   * was read. This runs on the main thread, as the running task's release does,
   * so the message is held before the follow-up queued for it can start.
   */
  private fun holdPassed(intent: Intent?) {
    val passed =
      passedMessage(
        intent?.getStringExtra(EXTRA_MESSAGE_BODY),
        intent?.getStringExtra(EXTRA_CONNECTION_ID),
        intent?.getStringExtra(EXTRA_STASH_MARK),
        intent?.getStringExtra(EXTRA_SENDER),
        intent?.getLongExtra(EXTRA_RECEIVED_AT, 0L) ?: 0L,
      ) ?: return
    val held = SmsStash.putFor(this, passed.connectionId, passed.stashMark, passed.arrival)
    Log.i(LOG_TAG, if (held) "coalesced-held" else "coalesced-dropped")
  }

  /**
   * Stops the service once its own task has finished, and for no other.
   *
   * expo-task-manager runs a keep-alive task in the same JavaScript context,
   * and its finish is reported here too. The base class would stop this
   * service for it whenever its own task was not counted yet.
   */
  override fun onHeadlessJsTaskFinish(taskId: Int) {
    if (ownTask.finishes(taskId)) stopSelf()
  }

  override fun onDestroy() {
    // A task not started yet must never start: the slot is handed on below.
    endTask()
    taskContext?.removeTaskEventListener(this)
    taskContext = null
    // The base class stops the service only once this service's own tasks
    // have finished, so the wake is not handed on while one still works. It
    // also releases the wake lock, so it runs first and the follow-up below
    // can take the lock again.
    super.onDestroy()
    releaseWake()
  }

  /**
   * Releases this instance's wake and starts the one follow-up it queued.
   *
   * The follow-up carries an empty body, which both tells the task to drain the
   * stash and keeps the intent's extras non-empty so the base class builds a
   * task config. It is best effort: if Android refuses the start, the message
   * is still held and the next message or poll picks it up. Losing the wake
   * costs latency, not the code.
   */
  private fun releaseWake() {
    if (!ownsWake) return
    ownsWake = false
    if (!CaptureWakes.finish()) return
    val next = Intent(this, OtpSmsAutoReadService::class.java)
    followUpExtras().forEach { (key, value) -> next.putExtra(key, value) }
    // Start it as the receiver does: a foreground start must be answered, or
    // Android ends the process for never calling startForeground. If that start
    // is refused, an ordinary service can still finish before a freeze.
    if (startCaptureService(this, next) == "refused") {
      Log.i(LOG_TAG, "follow-up-refused")
      return
    }
    // As the receiver does, keep the CPU awake until the follow-up's task takes
    // the lock itself; a sleeping phone would otherwise hold the code back.
    HeadlessJsTaskService.acquireWakeLockNow(applicationContext)
  }

  override fun getTaskConfig(intent: Intent?): HeadlessJsTaskConfig? {
    val extras = intent?.extras ?: return null
    return HeadlessJsTaskConfig(
      TASK_NAME,
      Arguments.fromBundle(extras),
      TASK_TIMEOUT_MS,
      // A bank sends the code seconds after the app asked for it, so it usually
      // arrives while the user is still looking at the app. React Native throws
      // rather than run a task in the foreground unless this is set, so leaving
      // it at its default would crash the app in the commonest case there is.
      true,
    )
  }

  /**
   * Android 14 asks a short service to stop once its time is up.
   *
   * The stop lands later, so React may finish loading first; ending the task
   * here keeps that load from starting one.
   */
  override fun onTimeout(startId: Int) {
    endTask()
    stopSelf()
  }

  /** Android 15 and later also ask through this form. */
  override fun onTimeout(startId: Int, fgsType: Int) {
    endTask()
    stopSelf()
  }

  /**
   * Makes this a foreground service for as long as the task runs.
   *
   * For a service the receiver could only start as an ordinary one, a refusal
   * is expected and leaves it ordinary: it still runs until Android freezes
   * it, as it did before. For one Android accepted as a foreground start, the
   * caller has to act on a refusal instead.
   *
   * @return whether the service is now in the foreground.
   */
  private fun promote(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
    return try {
      val notification = captureNotification()
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        startForeground(
          NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE,
        )
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
      true
    } catch (error: RuntimeException) {
      Log.w(LOG_TAG, "foreground-refused:${error.javaClass.simpleName}")
      false
    }
  }

  /** Builds the quiet notification a foreground service must carry. */
  private fun captureNotification(): Notification {
    val manager = getSystemService(NotificationManager::class.java)
    manager?.createNotificationChannel(
      NotificationChannel(CHANNEL_ID, "Bank code capture", NotificationManager.IMPORTANCE_LOW),
    )
    return Notification.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.stat_notify_sync)
      .setContentTitle("Checking for a bank code")
      .setOngoing(true)
      .build()
  }
}
