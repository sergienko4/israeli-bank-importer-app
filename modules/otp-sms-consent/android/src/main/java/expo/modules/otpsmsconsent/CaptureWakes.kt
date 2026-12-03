package expo.modules.otpsmsconsent

import java.util.concurrent.atomic.AtomicBoolean

/** The key the message body travels under. The JavaScript task reads the same one. */
internal const val EXTRA_MESSAGE_BODY = "body"

/** The body that sends the task to the stash instead of a message. */
internal const val HELD_RATHER_THAN_PASSED = ""

/**
 * The extras a follow-up wake must carry.
 *
 * An empty body is meaningful: it tells the task to look at what is held. It
 * also keeps the intent's extras non-empty, which is what lets the base class
 * build a task config at all.
 *
 * @return a single body entry, empty on purpose.
 */
internal fun followUpExtras(): Map<String, String> = mapOf(EXTRA_MESSAGE_BODY to HELD_RATHER_THAN_PASSED)

/**
 * Caps the capture work at one running JavaScript task.
 *
 * Every arriving message used to start its own service, so a burst of ten texts
 * could fan out into ten JavaScript tasks, each loading a session and racing a
 * claim for the same request. One task at a time is enough: the receiver holds
 * every message before it asks for a wake, so the running task's final drain
 * already sees anything that arrived while it worked.
 *
 * A wake that arrives while a task is running is remembered instead of being
 * dropped. When the task finishes, the same service starts one follow-up, and a
 * burst collapses into at most two runs: the one in flight and one more for
 * everything that arrived behind it.
 */
internal object CaptureWakes {
  private val running = AtomicBoolean(false)
  private val pending = AtomicBoolean(false)

  /**
   * Claims the right to start a capture task.
   *
   * @return true for the caller that may start one; false when a task is
   *   already running, in which case a follow-up is queued.
   */
  fun tryStart(): Boolean {
    if (running.compareAndSet(false, true)) return true
    pending.set(true)
    return false
  }

  /**
   * Marks the running task finished.
   *
   * @return true when a wake arrived during the task and one follow-up is due.
   */
  fun finish(): Boolean {
    running.set(false)
    return pending.compareAndSet(true, false)
  }

  /** Forgets all state. Only for tests, so one case cannot leak into the next. */
  fun reset() {
    running.set(false)
    pending.set(false)
  }
}
