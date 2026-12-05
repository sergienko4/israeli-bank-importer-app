package expo.modules.otpsmsconsent

import android.content.Context
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

/** Where held messages live. Private to this app; nothing else can read it. */
private const val PREFS_NAME = "expo.modules.otpsmsconsent.stash"

/** The only key in that file: the whole stash, as a JSON array. */
private const val KEY_ENTRIES = "entries"

/** Whether holding is permitted at all. Absent means no, so a fresh install holds nothing. */
private const val KEY_ENABLED = "enabled"

/** How long a held message stays eligible. Matches the auto-read window cap. */
private const val TTL_MILLIS = 10L * 60L * 1000L

/**
 * How far past now a held message may be dated and still be read. [SmsStash.put]
 * dates nothing in the future, so this only absorbs the wall clock stepping
 * back after a message was held, which would otherwise discard the only copy.
 */
private const val CLOCK_SKEW_MILLIS = 60L * 1000L

/** The most messages held at once. The oldest is evicted to make room. */
private const val MAX_ENTRIES = 10

/** Bytes of the digest kept as the entry id. Sixteen hex characters. */
private const val ID_BYTES = 8

private const val FIELD_ID = "id"
private const val FIELD_BODY = "body"
private const val FIELD_SENDER = "sender"
private const val FIELD_RECEIVED_AT = "receivedAt"
private const val FIELD_ATTEMPTED = "attempted"
private const val FIELD_CONNECTION_ID = "connectionId"

/** The pairing the held messages belong to, written beside the hold flag. */
private const val KEY_CONNECTION_ID = "connectionId"

/** A message held because nothing was waiting for a code when it arrived. */
internal data class StashEntry(
  val id: String,
  val body: String,
  val sender: String,
  val receivedAt: Long,
  val attempted: List<String>,
  val connectionId: String,
)

/** A message as the receiver decoded it, before it is held. */
internal data class Arrival(val sender: String, val receivedAt: Long, val body: String)

/**
 * Messages kept until JavaScript can look at them.
 *
 * A bank often sends its one-time code *before* the importer raises the request
 * that would open the auto-read window. `SMS_RECEIVED` is a one-shot broadcast
 * and the app holds `RECEIVE_SMS` rather than `READ_SMS`, so a message dropped
 * at that moment is gone: there is no inbox to look back at. Holding it here is
 * what makes that ordering survivable.
 *
 * Raw bodies are stored rather than extracted codes. The rule that decides
 * whether a message carries a usable code reads the whole message, and lives in
 * TypeScript where it is tested; reducing a message to digits here would mean a
 * second copy of that decision, able to drift out of step with the first.
 *
 * Two bounds keep that from being a liability. Anyone who knows the phone
 * number can cause a write, so the stash is capped at [MAX_ENTRIES] and every
 * entry expires after [TTL_MILLIS] whether or not anything ever reads it.
 * Expired entries are pruned on the next read rather than waiting for a timer,
 * so a process that never runs again still leaves nothing behind that can be
 * acted on.
 *
 * Every change is a read, then a write of the whole list, and the callers run on
 * different threads: the receiver on the main thread, the module's async calls on
 * their own queue, and the switch on the JavaScript thread. Unserialized, a
 * message arriving mid-change writes back the list it read before the change, so
 * a sign-in's clear, a consumed code or a recorded attempt is undone. Each
 * changing method therefore holds this object's lock for its read and its write.
 * All of them run in the app's one process, so that lock covers every caller.
 */
internal object SmsStash {
  /**
   * Counts every wipe in this process, so a message read before one is never
   * stored after it, even when the same pairing is switched back on meanwhile.
   * Guarded by this object's lock.
   */
  private var wipes = 0L

  /** Tells this process's wipes from another's, whose count starts at zero too. */
  private val process = UUID.randomUUID().toString()

  /**
   * Where the wipes stand now, for a message read now and held later.
   *
   * A mark taken in another process never matches, so a message that outlived
   * the process it was read in is not held.
   *
   * @return an opaque mark to pass back to [putFor].
   */
  @Synchronized
  fun wipeMark(): String = "$process:$wipes"

  /**
   * Mirrors the user's auto-read switches so the receiver can refuse without
   * starting JavaScript.
   *
   * Turning it off empties the stash in the same write. "Off" and "still
   * holding messages" is not a state worth being able to reach, and making it
   * unreachable here means no caller can forget the second step.
   *
   * The pairing id is written with the flag, because the receiver can only
   * attribute a held message to the pairing that was in force when it arrived.
   * A pair without an id is treated as off: nothing held can be attributed, so
   * holding it would only leave a code with no owner.
   *
   * @param context used to reach the app's private preferences.
   * @param enabled whether messages may be held.
   * @param connectionId the pairing the held messages belong to.
   * @return whether messages may be held after this call.
   */
  @Synchronized
  fun setEnabled(context: Context, enabled: Boolean, connectionId: String): Boolean {
    val allowed = enabled && connectionId.isNotEmpty()
    val previous = prefs(context).getString(KEY_CONNECTION_ID, "").orEmpty()
    val editor = prefs(context).edit().putBoolean(KEY_ENABLED, allowed)
    if (allowed) {
      editor.putString(KEY_CONNECTION_ID, connectionId)
      // A message held for the pairing this replaces cannot be spent by the
      // new one; dropping it now shortens the body's life instead of waiting
      // for the TTL.
      if (previous != connectionId) {
        editor.remove(KEY_ENTRIES)
        wipes += 1
      }
    } else {
      editor.remove(KEY_CONNECTION_ID)
      editor.remove(KEY_ENTRIES)
      wipes += 1
    }
    editor.apply()
    return allowed
  }

  /**
   * Whether messages may be held.
   *
   * A flag the previous version wrote without a pairing counts as off, so the
   * receiver does not read a message it could never attribute.
   *
   * @param context used to reach the app's private preferences.
   * @return false unless the app has explicitly said otherwise, under a pairing.
   */
  @Synchronized
  fun isEnabled(context: Context): Boolean = connectionId(context).isNotEmpty()

  /**
   * The pairing the held messages belong to, or empty when nothing is held.
   *
   * @param context used to reach the app's private preferences.
   * @return the pairing id written with the hold flag, or empty.
   */
  @Synchronized
  fun connectionId(context: Context): String {
    val prefs = prefs(context)
    if (!prefs.getBoolean(KEY_ENABLED, false)) return ""
    return prefs.getString(KEY_CONNECTION_ID, "").orEmpty()
  }

  /**
   * Holds one message, under the pairing in force before it was read.
   *
   * The owner is taken before [read] decodes the message, so a pairing that
   * replaces it meanwhile cannot become the owner of a message that arrived
   * before it, and an opt-out meanwhile is not undone by switching back on:
   * the message is then not held at all.
   *
   * @param context used to reach the app's private preferences.
   * @param nowMillis the current wall-clock time.
   * @param read decodes the message, or returns null when there is none to hold.
   * @return whether the message is held after this call.
   */
  fun hold(
    context: Context,
    nowMillis: Long = System.currentTimeMillis(),
    read: () -> Arrival?,
  ): Boolean {
    val (owner, mark) = synchronized(this) { connectionId(context) to wipeMark() }
    if (owner.isEmpty()) return false
    val arrival = read() ?: return false
    return put(context, owner, mark, arrival, nowMillis)
  }

  /**
   * Holds a message read elsewhere, if nothing has changed since it was read.
   *
   * A message passed straight to a task was captured under the window's
   * pairing, not the stash's. It is kept only while that pairing still owns the
   * stash and no wipe has happened since [mark] was taken, so neither another
   * pairing nor an opt-out that was switched back on can inherit it.
   *
   * @param context used to reach the app's private preferences.
   * @param owner the pairing the message was captured under.
   * @param mark what [wipeMark] returned when the message was read.
   * @param arrival the message.
   * @param nowMillis the current wall-clock time.
   * @return whether the message is held after this call.
   */
  fun putFor(
    context: Context,
    owner: String,
    mark: String,
    arrival: Arrival,
    nowMillis: Long = System.currentTimeMillis(),
  ): Boolean = put(context, owner, mark, arrival, nowMillis)

  /**
   * Keeps one message, ignoring a message already held.
   *
   * The id is derived from the message and its pairing, so a broadcast
   * delivered twice stores one entry rather than two racing candidates, and an
   * acknowledgement from one pairing can never reach another's copy. A message
   * is not kept when the stash was wiped while it was read, when it is already
   * past its lifetime, or when a full stash holds only newer messages.
   *
   * The sender's network sets the timestamp and can date a message in the
   * future. Such a message is held as arriving now, so a forged value can
   * neither stretch its lifetime nor sort it ahead of every real message.
   *
   * @return whether the message is held after this call.
   */
  @Synchronized
  private fun put(
    context: Context,
    owner: String,
    mark: String,
    arrival: Arrival,
    now: Long,
  ): Boolean {
    if (owner.isEmpty() || mark != wipeMark() || owner != connectionId(context)) return false
    // Read first: it prunes expired bodies even when this one is refused.
    val live = all(context, now)
    val receivedAt = arrival.receivedAt.coerceAtMost(now)
    if (!isLive(receivedAt, now)) return false
    // The id keeps the network's timestamp, so a redelivered broadcast still
    // matches the copy held at its first, earlier clamp.
    val id = identify(owner, arrival)
    if (live.any { it.id == id }) return true
    val entry = StashEntry(id, arrival.body, arrival.sender, receivedAt, emptyList(), owner)
    val kept = (live + entry).sortedBy { it.receivedAt }.takeLast(MAX_ENTRIES)
    if (kept.none { it.id == id }) return false
    write(context, kept)
    return true
  }

  /**
   * Every message still inside its lifetime, oldest first.
   *
   * Expired entries are dropped from storage as a side effect, so a stash that
   * is read at all never keeps a message past its deadline. So are entries
   * dated more than [CLOCK_SKEW_MILLIS] after now, which a build before the
   * clamp in [put] could store.
   *
   * @param context used to reach the app's private preferences.
   * @param nowMillis the current wall-clock time.
   * @return the live entries.
   */
  @Synchronized
  fun all(context: Context, nowMillis: Long = System.currentTimeMillis()): List<StashEntry> {
    val stored = read(context)
    val attributed = stored.filter { it.connectionId.isNotEmpty() }
    val live = attributed.filter { isLive(it.receivedAt, nowMillis) }
    // Entries written before the pairing was recorded cannot be attributed to
    // anyone, so they are dropped rather than left with no owner.
    if (live.size != stored.size) write(context, live)
    return live
  }

  /**
   * Drops one message for good, once its code has been accepted.
   *
   * @param context used to reach the app's private preferences.
   * @param id the entry to drop.
   */
  @Synchronized
  fun consume(context: Context, id: String) {
    write(context, all(context).filterNot { it.id == id })
  }

  /**
   * Records that a message was already submitted against one request.
   *
   * This is what stops a code the importer rejected from being sent again on
   * the next drain, which would spend the bank's few attempts on an answer
   * already known to be wrong.
   *
   * @param context used to reach the app's private preferences.
   * @param id the entry that was submitted.
   * @param requestId the request it was submitted against.
   */
  @Synchronized
  fun markAttempt(context: Context, id: String, requestId: String) {
    val updated = all(context).map { entry ->
      if (entry.id == id && !entry.attempted.contains(requestId)) {
        entry.copy(attempted = entry.attempted + requestId)
      } else {
        entry
      }
    }
    write(context, updated)
  }

  /**
   * Forgets everything held, and returns only once that is on disk. Safe to
   * call when nothing is.
   *
   * The write is committed rather than applied. A caller may go on to treat the
   * stash as empty for good, as giving a pairing its first id does, and an
   * applied write that has not landed when the process dies brings every
   * cleared message back on the next start.
   *
   * @param context used to reach the app's private preferences.
   * @throws IllegalStateException when the emptied stash could not be written.
   */
  @Synchronized
  fun clear(context: Context) {
    wipes += 1
    val written = prefs(context).edit().remove(KEY_ENTRIES).commit()
    check(written) { "The held messages could not be cleared." }
  }

  private fun isLive(receivedAt: Long, nowMillis: Long) =
    receivedAt <= nowMillis + CLOCK_SKEW_MILLIS && nowMillis - receivedAt < TTL_MILLIS

  private fun identify(owner: String, arrival: Arrival): String {
    val material =
      "$owner|${arrival.sender}|${arrival.receivedAt}|${arrival.body}".toByteArray(Charsets.UTF_8)
    return MessageDigest.getInstance("SHA-256")
      .digest(material)
      .take(ID_BYTES)
      .joinToString("") { String.format(Locale.US, "%02x", it) }
  }

  private fun read(context: Context): List<StashEntry> {
    val raw = prefs(context).getString(KEY_ENTRIES, null) ?: return emptyList()
    return runCatching {
      val array = JSONArray(raw)
      (0 until array.length()).mapNotNull { index -> entryOf(array.optJSONObject(index)) }
    }.getOrDefault(emptyList())
  }

  private fun entryOf(json: JSONObject?): StashEntry? {
    if (json == null) return null
    val id = json.optString(FIELD_ID)
    if (id.isEmpty()) return null
    val attempted = json.optJSONArray(FIELD_ATTEMPTED)
    return StashEntry(
      id = id,
      body = json.optString(FIELD_BODY),
      sender = json.optString(FIELD_SENDER),
      receivedAt = json.optLong(FIELD_RECEIVED_AT),
      attempted =
        (0 until (attempted?.length() ?: 0))
          .map { index -> attempted?.optString(index).orEmpty() }
          .filter { it.isNotEmpty() },
      connectionId = json.optString(FIELD_CONNECTION_ID),
    )
  }

  private fun write(context: Context, entries: List<StashEntry>) {
    val array = JSONArray()
    entries.forEach { entry ->
      array.put(
        JSONObject()
          .put(FIELD_ID, entry.id)
          .put(FIELD_BODY, entry.body)
          .put(FIELD_SENDER, entry.sender)
          .put(FIELD_RECEIVED_AT, entry.receivedAt)
          .put(FIELD_ATTEMPTED, JSONArray(entry.attempted))
          .put(FIELD_CONNECTION_ID, entry.connectionId),
      )
    }
    prefs(context).edit().putString(KEY_ENTRIES, array.toString()).apply()
  }

  private fun prefs(context: Context) =
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
}
