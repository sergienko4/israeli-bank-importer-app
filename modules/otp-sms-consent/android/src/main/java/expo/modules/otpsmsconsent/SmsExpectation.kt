package expo.modules.otpsmsconsent

import android.content.Context

/** Where the deadline lives. Private to this app; nothing else can read it. */
private const val PREFS_NAME = "expo.modules.otpsmsconsent.autoread"

/** When the current expectation stops being valid. */
private const val KEY_EXPIRES_AT = "expiresAt"

/** The pairing the expected code belongs to. */
private const val KEY_CONNECTION_ID = "connectionId"

/**
 * The window during which an arriving message may be looked at.
 *
 * The auto-read receiver is woken for *every* message the device receives. This
 * gate is what stops that from meaning the app reads every message: unless a
 * one-time code is actually being waited for right now, the receiver returns
 * before it has touched the message at all.
 *
 * A deadline is stored rather than a plain "waiting" flag on purpose. A crash,
 * a killed process, or a scrape that ends without closing its window would all
 * leave a boolean stuck on, and the gate would then be open forever. A deadline
 * that has passed is closed, whatever happened to the code that set it.
 *
 * The deadline is paired with the connection id the window was opened for, so a
 * message handed straight to JavaScript carries the pairing it was captured
 * under. A live deadline with no id is treated as closed: a window written by
 * the previous version cannot attribute what it captures, so it must not hand
 * anything to the new one.
 *
 * This is deliberately native rather than a check on the JavaScript side. Were
 * it in JavaScript, every message on the device would have to be handed to the
 * app before it could be rejected, and the claim this gate exists to support
 * would no longer be true.
 */
internal object SmsExpectation {
  /**
   * Opens the window until [expiresAtMillis], replacing any window already open.
   *
   * @param context used to reach the app's private preferences.
   * @param expiresAtMillis wall-clock deadline, matching `System.currentTimeMillis`.
   * @param connectionId the pairing this window may answer for.
   */
  @Synchronized
  fun open(context: Context, expiresAtMillis: Long, connectionId: String) {
    if (connectionId.isEmpty()) {
      close(context)
      return
    }
    prefs(context)
      .edit()
      .putLong(KEY_EXPIRES_AT, expiresAtMillis)
      .putString(KEY_CONNECTION_ID, connectionId)
      .apply()
  }

  /**
   * Closes the window. Safe to call when none is open.
   *
   * @param context used to reach the app's private preferences.
   */
  @Synchronized
  fun close(context: Context) {
    prefs(context).edit().remove(KEY_EXPIRES_AT).remove(KEY_CONNECTION_ID).apply()
  }

  /**
   * The pairing the open window may answer for, or null when it is closed.
   *
   * A legacy window with no id is closed on the spot rather than trusted.
   *
   * @param context used to reach the app's private preferences.
   * @param nowMillis the current wall-clock time.
   * @return the pairing id while the window is live, else null.
   */
  @Synchronized
  fun current(context: Context, nowMillis: Long = System.currentTimeMillis()): String? {
    val prefs = prefs(context)
    val expiresAt = prefs.getLong(KEY_EXPIRES_AT, 0L)
    val connectionId = prefs.getString(KEY_CONNECTION_ID, "").orEmpty()
    if (expiresAt > nowMillis && connectionId.isNotEmpty()) return connectionId
    if (expiresAt > nowMillis || connectionId.isNotEmpty()) close(context)
    return null
  }

  /**
   * Whether a code is being waited for.
   *
   * @param context used to reach the app's private preferences.
   * @param nowMillis the current wall-clock time.
   * @return true only while an unexpired, attributed window is open.
   */
  @Synchronized
  fun isLive(context: Context, nowMillis: Long = System.currentTimeMillis()): Boolean =
    current(context, nowMillis) != null

  private fun prefs(context: Context) =
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
}
