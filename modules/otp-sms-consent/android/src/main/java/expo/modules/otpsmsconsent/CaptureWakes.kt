package expo.modules.otpsmsconsent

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
 * claim for the same request. One task at a time is enough: every message is
 * held before its wake is merged — the receiver holds one that arrived with no
 * window open, and a merged start holds the one it was passed — so the running
 * task's final drain, or the follow-up, sees anything that arrived while it
 * worked.
 *
 * A wake that arrives while a task is running is remembered instead of being
 * dropped. When the task finishes, the same service starts one follow-up, and a
 * burst collapses into at most two runs: the one in flight and one more for
 * everything that arrived behind it.
 *
 * Both flags change under one lock, so a wake that loses the slot cannot queue
 * its follow-up after the running task has already finished.
 */
internal object CaptureWakes {
  private var running = false
  private var pending = false

  /**
   * Claims the right to start a capture task.
   *
   * @return true for the caller that may start one; false when a task is
   *   already running, in which case a follow-up is queued.
   */
  @Synchronized
  fun tryStart(): Boolean {
    if (!running) {
      running = true
      return true
    }
    pending = true
    return false
  }

  /**
   * Marks the running task finished.
   *
   * @return true when a wake arrived during the task and one follow-up is due.
   */
  @Synchronized
  fun finish(): Boolean {
    running = false
    val due = pending
    pending = false
    return due
  }

  /** Forgets all state. Only for tests, so one case cannot leak into the next. */
  @Synchronized
  fun reset() {
    running = false
    pending = false
  }
}
