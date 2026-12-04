package expo.modules.otpsmsconsent

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Telephony
import android.telephony.SmsMessage
import android.util.Log
import com.facebook.react.HeadlessJsTaskService

/** The pairing the message was captured under; JavaScript refuses a mismatch. */
internal const val EXTRA_CONNECTION_ID = "connectionId"

/** The stash's wipe mark when the message was read, so a merged start can hold it. */
internal const val EXTRA_STASH_MARK = "stashMark"

/** The address the message came from, so a merged start holds it as it arrived. */
internal const val EXTRA_SENDER = "sender"

/** When the message was sent, so a merged start holds it for its own lifetime. */
internal const val EXTRA_RECEIVED_AT = "receivedAt"

/**
 * Set when Android accepted a foreground start, which the service then owes it.
 *
 * Read and removed by the service before the task starts, so it never reaches
 * JavaScript.
 */
internal const val EXTRA_FOREGROUND_START = "foregroundStart"

/**
 * The longest message worth holding, matching the parser's own limit.
 *
 * A message longer than this is rejected by the parser anyway, so holding it
 * would only spend a stash slot that a real code might need.
 */
private const val MAX_HELD_LENGTH = 640

/**
 * A deliberately loose test for "might contain a code".
 *
 * The real rule — exactly one distinct standalone run of 4-8 digits in the
 * whole message — lives in TypeScript, where it is tested. This must stay
 * *looser* than that rule in every direction: it matches digits inside a longer
 * run too, so anything the parser would accept is certainly held. Tightening it
 * here would silently drop messages the parser would have used, and no test on
 * this side would notice.
 */
private val DIGIT_RUN = Regex("\\d{4,8}")

/**
 * Whether a message is worth holding at all.
 *
 * @param body the raw text.
 * @return false for a message the parser would certainly reject.
 */
internal fun mightCarryCode(body: String): Boolean =
  body.length <= MAX_HELD_LENGTH && DIGIT_RUN.containsMatchIn(body)

/**
 * Hands an arriving one-time code to JavaScript with the user doing nothing.
 *
 * This receiver is present only in a build made with `OTP_SMS_AUTOREAD=1`; the
 * config plugin adds it to the manifest alongside the `RECEIVE_SMS` permission
 * the system requires before it will deliver the broadcast, so in a released
 * build the class is compiled but unreachable. Declaring the permission is not
 * holding it either: nothing arrives here until the user turns auto-read on and
 * grants it.
 *
 * `SMS_RECEIVED_ACTION` is on Android's exemption list for implicit broadcasts,
 * so a manifest entry still wakes the app even when its process is not running.
 * That is what makes a genuinely hands-off capture possible, and it is why this
 * starts JavaScript for a message nothing asked for yet: no other component can
 * run at that moment to notice it.
 *
 * The message is not parsed here. Deciding whether it contains a code is pure
 * logic that is tested off-device, so this class does the one thing it must be
 * on the device to do and forwards the body untouched.
 */
class OtpSmsAutoReadReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) {
      return
    }
    // The containment gate. A code is being waited for right now, so the
    // message goes straight to JavaScript, exactly as it always has, carrying
    // the pairing the window was opened for. The stash mark is taken first: an
    // opt-out wipes the stash before it shuts the window, so a window still
    // open after this mark was taken was open before any later wipe.
    val stashMark = SmsStash.wipeMark()
    val connectionId = SmsExpectation.current(context)
    if (connectionId != null) {
      val arrival = readArrival(intent) ?: return
      deliver(context, arrival, connectionId, stashMark)
      return
    }
    // Nothing is waiting yet. Hold the message, then start JavaScript anyway so
    // it can ask the importer whether a request has appeared since.
    //
    // Only this broadcast can do that. The window is opened by a screen or by a
    // push, so with the app closed and no push configured it is never open, and
    // a receiver that only held the message would leave the code on disk until
    // the user next opened the app.
    if (hold(context, intent)) {
      deliver(context, null, null, null)
    } else {
      Log.i(LOG_TAG, "not-held")
    }
  }

  /**
   * Keeps a message that arrived before anyone asked for a code.
   *
   * Banks frequently send the code first. This broadcast is delivered once and
   * the app cannot read the inbox, so dropping the message here used to lose it
   * for good. Holding it costs one small private write and no JavaScript.
   *
   * @param context used to reach the stash.
   * @param intent the broadcast carrying the message.
   * @return whether a message was actually held, so the caller only starts
   *   JavaScript when there is something for it to find.
   */
  private fun hold(context: Context, intent: Intent): Boolean =
    SmsStash.hold(context) { readArrival(intent)?.takeIf { mightCarryCode(it.body) } }

  /**
   * Starts the headless task, and keeps the device awake long enough to run it.
   *
   * Receiving a message puts the app on Android's temporary allowlist, which
   * lets it start a foreground service from the background. It has to be one:
   * Android freezes a cached process within seconds of this broadcast, and an
   * ordinary service does not stop that. If the start is refused anyway, an
   * ordinary service is still worth trying, since it can finish before a
   * freeze.
   *
   * @param context used to start the service.
   * @param arrival the message to submit, or null to send the task to the
   *   stash instead.
   * @param connectionId the pairing the message was captured under, or null
   *   when the task is being sent to the stash.
   * @param stashMark the stash's wipe mark when the message was read, or null
   *   when the task is being sent to the stash.
   */
  private fun deliver(context: Context, arrival: Arrival?, connectionId: String?, stashMark: String?) {
    val service = Intent(context, OtpSmsAutoReadService::class.java)
      .putExtra(EXTRA_MESSAGE_BODY, arrival?.body ?: HELD_RATHER_THAN_PASSED)
    if (arrival != null) {
      service.putExtra(EXTRA_SENDER, arrival.sender).putExtra(EXTRA_RECEIVED_AT, arrival.receivedAt)
    }
    if (connectionId != null) service.putExtra(EXTRA_CONNECTION_ID, connectionId)
    if (stashMark != null) service.putExtra(EXTRA_STASH_MARK, stashMark)
    // A refusal here costs the user nothing beyond typing the code themselves,
    // which is exactly what happens in a build without this feature. Crashing
    // their phone over it would be a far worse trade.
    val outcome = startCaptureService(context, service)
    Log.i(LOG_TAG, if (arrival == null) "held:$outcome" else "passed:$outcome")
    if (outcome != "refused") {
      // Without this the device can go back to sleep before JavaScript runs.
      HeadlessJsTaskService.acquireWakeLockNow(context)
    }
  }

  /**
   * Reads a possibly multipart message, with the sender and time of its first part.
   *
   * @param intent the broadcast carrying the message.
   * @return the message, or null when it has no text.
   */
  private fun readArrival(intent: Intent): Arrival? {
    val parts = Telephony.Sms.Intents.getMessagesFromIntent(intent) ?: return null
    val first = parts.firstOrNull() ?: return null
    val body = bodyOf(parts) ?: return null
    return Arrival(first.displayOriginatingAddress.orEmpty(), first.timestampMillis, body)
  }

  /** Joins message parts, treating an empty result as no message at all. */
  private fun bodyOf(parts: Array<SmsMessage>): String? =
    parts
      .joinToString(separator = "") { it.displayMessageBody.orEmpty() }
      .ifEmpty { null }
}

/**
 * Decides a capture start from the answers Android gives.
 *
 * Android does not always throw when it refuses a start: an app the user has
 * restricted in the background gets null back, and no service. Only an answered
 * start counts, because the caller then takes a wake lock that only a running
 * service releases.
 *
 * @param foreground starts the service in the foreground, or null where Android
 *   has no such start.
 * @param background starts it as an ordinary service.
 * @return `foreground`, `background`, or `refused`: an outcome, never content.
 */
internal fun <T : Any> startOutcome(foreground: (() -> T?)?, background: () -> T?): String =
  when {
    foreground != null && runCatching(foreground).getOrNull() != null -> "foreground"
    runCatching(background).getOrNull() != null -> "background"
    else -> "refused"
  }

/**
 * Starts the capture service in the foreground, or as an ordinary service if not.
 *
 * @param context used to start the service.
 * @param service the start; it carries [EXTRA_FOREGROUND_START] only when
 *   Android accepted it as a foreground start.
 * @return the outcome, as [startOutcome] decides it.
 */
internal fun startCaptureService(context: Context, service: Intent): String =
  startOutcome(
    foreground =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        { context.startForegroundService(service.putExtra(EXTRA_FOREGROUND_START, true)) }
      } else {
        null
      },
    background = {
      service.removeExtra(EXTRA_FOREGROUND_START)
      context.startService(service)
    },
  )
