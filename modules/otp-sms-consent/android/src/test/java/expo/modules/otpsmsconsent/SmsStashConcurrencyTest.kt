package expo.modules.otpsmsconsent

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

private const val ENTRIES_KEY = "entries"
private const val WAIT_SECONDS = 5L
private const val MINUTE_MILLIS = 60_000L
private const val BANK = "LEUMI"
private const val OLD_CODE = "Your Leumi verification code is 482913"
private const val NEW_CODE = "Your Leumi verification code is 615027"
private const val REQUEST_ID = "req-7f3a9c"
private const val PAIRING_ID = "pair-1"

/**
 * In-memory preferences that can freeze the next writer of the held entries.
 *
 * Each edit lands in one step on `apply()`, as Android's own implementation does.
 * Freezing a caller just before its write lands holds it in the one gap a change
 * has: after it read the list, before the list it built from that read is saved.
 */
private class FreezablePrefs : SharedPreferences {
  private val values = HashMap<String, Any>()
  private val freezeNext = AtomicBoolean(false)
  val frozen = CountDownLatch(1)
  val thaw = CountDownLatch(1)

  /**
   * Makes every later commit report that the disk refused it. As on Android,
   * the edit still changes what is read; only the disk misses it.
   */
  @Volatile var refuseCommits = false

  /** Makes the next thread that writes the entries stop just before the write lands. */
  fun freezeNextEntriesWrite() = freezeNext.set(true)

  override fun getString(key: String, defValue: String?): String? =
    synchronized(values) { values[key] as String? } ?: defValue

  override fun getBoolean(key: String, defValue: Boolean): Boolean =
    synchronized(values) { values[key] as Boolean? } ?: defValue

  override fun edit(): SharedPreferences.Editor = Edit()

  override fun contains(key: String): Boolean = synchronized(values) { values.containsKey(key) }

  override fun getAll(): Map<String, *> = synchronized(values) { HashMap(values) }

  override fun getStringSet(key: String, defValues: MutableSet<String>?): MutableSet<String>? =
    unused()

  override fun getInt(key: String, defValue: Int): Int = unused()

  override fun getLong(key: String, defValue: Long): Long =
    synchronized(values) { values[key] as Long? } ?: defValue

  override fun getFloat(key: String, defValue: Float): Float = unused()

  override fun registerOnSharedPreferenceChangeListener(
    listener: SharedPreferences.OnSharedPreferenceChangeListener,
  ): Unit = unused()

  override fun unregisterOnSharedPreferenceChangeListener(
    listener: SharedPreferences.OnSharedPreferenceChangeListener,
  ): Unit = unused()

  private inner class Edit : SharedPreferences.Editor {
    private val puts = HashMap<String, Any>()
    private val removals = HashSet<String>()

    override fun putString(key: String, value: String?): SharedPreferences.Editor {
      if (value == null) removals.add(key) else puts[key] = value
      return this
    }

    override fun putBoolean(key: String, value: Boolean): SharedPreferences.Editor {
      puts[key] = value
      return this
    }

    override fun remove(key: String): SharedPreferences.Editor {
      removals.add(key)
      return this
    }

    override fun apply() {
      val touchesEntries = ENTRIES_KEY in puts || ENTRIES_KEY in removals
      if (touchesEntries && freezeNext.compareAndSet(true, false)) {
        frozen.countDown()
        // A thaw that timed out would let this write land before the competing call
        // starts, and the test would pass without the race it exists to run.
        assertTrue("the frozen write was never thawed", thaw.await(WAIT_SECONDS, TimeUnit.SECONDS))
      }
      synchronized(values) {
        removals.forEach { values.remove(it) }
        values.putAll(puts)
      }
    }

    override fun commit(): Boolean {
      apply()
      return !refuseCommits
    }

    override fun putStringSet(key: String, set: MutableSet<String>?): SharedPreferences.Editor =
      unused()

    override fun putInt(key: String, value: Int): SharedPreferences.Editor = unused()

    override fun putLong(key: String, value: Long): SharedPreferences.Editor {
      puts[key] = value
      return this
    }

    override fun putFloat(key: String, value: Float): SharedPreferences.Editor = unused()

    override fun clear(): SharedPreferences.Editor = unused()
  }
}

private fun unused(): Nothing = throw UnsupportedOperationException("not used by SmsStash")

/** Runs a block on its own thread and keeps whatever it threw, so the test can rethrow it. */
private class Worker(name: String, block: () -> Unit) {
  private val failure = AtomicReference<Throwable?>(null)
  val thread = Thread({ runCatching(block).onFailure(failure::set) }, name)

  fun start(): Worker {
    thread.start()
    return this
  }

  fun finish() {
    thread.join(TimeUnit.SECONDS.toMillis(WAIT_SECONDS))
    assertFalse("${thread.name} did not finish", thread.isAlive)
    failure.get()?.let { throw it }
  }
}

/**
 * Waits until [worker] has either finished or stopped to wait for the frozen one.
 *
 * Reading the thread's state rather than sleeping keeps the test exact: unlocked
 * code runs to the end, and locked code parks on the lock, with no timing guess.
 */
private fun awaitSettled(worker: Worker) {
  val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(WAIT_SECONDS)
  val settled = setOf(Thread.State.BLOCKED, Thread.State.WAITING, Thread.State.TERMINATED)
  while (worker.thread.state !in settled) {
    if (System.nanoTime() > deadline) fail("${worker.thread.name} neither finished nor waited")
    Thread.yield()
  }
}

/**
 * Freezes [frozen] after it read the stash and before its write lands, runs
 * [competing] in that gap, then lets both finish.
 */
private fun raceInsideTheWrite(prefs: FreezablePrefs, frozen: () -> Unit, competing: () -> Unit) {
  prefs.freezeNextEntriesWrite()
  val first = Worker("frozen", frozen).start()
  assertTrue(
    "the frozen call never wrote the stash",
    prefs.frozen.await(WAIT_SECONDS, TimeUnit.SECONDS),
  )
  val second = Worker("competing", competing).start()
  awaitSettled(second)
  prefs.thaw.countDown()
  first.finish()
  second.finish()
}

class SmsStashConcurrencyTest {
  private val stashPrefs = FreezablePrefs()
  private val windowPrefs = FreezablePrefs()
  private val context =
    object : ContextWrapper(null) {
      override fun getSharedPreferences(name: String, mode: Int): SharedPreferences =
        if (name.endsWith(".autoread")) windowPrefs else stashPrefs
    }
  private val now = System.currentTimeMillis()

  /** Holds a message the way the receiver does. */
  private fun hold(receivedAt: Long, body: String) =
    SmsStash.hold(context) { Arrival(BANK, receivedAt, body) }

  private fun holdOld() = hold(now - 2 * MINUTE_MILLIS, OLD_CODE)

  private fun holdNew() = hold(now - MINUTE_MILLIS, NEW_CODE)

  private fun heldBodies() = SmsStash.all(context).map { it.body }

  private fun passFor(owner: String, mark: String = SmsStash.wipeMark()) =
    SmsStash.putFor(context, owner, mark, Arrival(BANK, now, OLD_CODE))

  /** A stored stash, as a build before the clamp could write it, dated an hour ahead. */
  private fun futureEntries(count: Int) =
    (0 until count).joinToString(",", "[", "]") { index ->
      "{\"id\":\"future-$index\",\"body\":\"$OLD_CODE\",\"sender\":\"$BANK\"," +
        "\"receivedAt\":${now + 60 * MINUTE_MILLIS + index},\"attempted\":[]," +
        "\"connectionId\":\"$PAIRING_ID\"}"
    }

  /** Holds a message a merged start was passed, the way the service does. */
  private fun holdPassed(sentAt: Long): Boolean {
    val passed = checkNotNull(passedMessage(OLD_CODE, PAIRING_ID, SmsStash.wipeMark(), BANK, sentAt))
    return SmsStash.putFor(context, passed.connectionId, passed.stashMark, passed.arrival)
  }

  @Test
  fun `a message arriving during a clear does not bring back what was cleared`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    holdOld()

    raceInsideTheWrite(stashPrefs, frozen = ::holdNew, competing = { SmsStash.clear(context) })

    assertFalse("the cleared code came back", heldBodies().contains(OLD_CODE))
  }

  @Test
  fun `a clear the disk refused is reported rather than taken as done`() {
    // A pairing is given its first id only once the stash is confirmed empty,
    // and a stored id skips the clear on every later start. A clear that never
    // reached the disk would bring the cleared messages back after a restart.
    SmsStash.setEnabled(context, true, PAIRING_ID)
    holdOld()
    stashPrefs.refuseCommits = true

    assertThrows(IllegalStateException::class.java) { SmsStash.clear(context) }
  }

  @Test
  fun `a message arriving while holding is switched off leaves nothing held`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    holdOld()

    raceInsideTheWrite(
      stashPrefs,
      frozen = ::holdNew,
      competing = { SmsStash.setEnabled(context, false, "") },
    )

    assertFalse(SmsStash.isEnabled(context))
    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `a message arriving while a code is consumed does not bring the code back`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    holdOld()
    val oldId = SmsStash.all(context).single().id

    raceInsideTheWrite(
      stashPrefs,
      frozen = ::holdNew,
      competing = { SmsStash.consume(context, oldId) },
    )

    assertEquals(listOf(NEW_CODE), heldBodies())
  }

  @Test
  fun `a message arriving while an attempt is recorded keeps the record`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    holdOld()
    val oldId = SmsStash.all(context).single().id

    raceInsideTheWrite(
      stashPrefs,
      frozen = ::holdNew,
      competing = { SmsStash.markAttempt(context, oldId, REQUEST_ID) },
    )

    val old = SmsStash.all(context).single { it.id == oldId }
    assertEquals(listOf(REQUEST_ID), old.attempted)
  }

  @Test
  fun `a message arriving while expired ones are pruned is still held`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    val expiredAt = now - 11 * MINUTE_MILLIS
    val expired =
      "[{\"id\":\"expired\",\"body\":\"$OLD_CODE\",\"sender\":\"$BANK\"," +
        "\"receivedAt\":$expiredAt,\"attempted\":[],\"connectionId\":\"$PAIRING_ID\"}]"
    stashPrefs.edit().putString(ENTRIES_KEY, expired).apply()

    raceInsideTheWrite(stashPrefs, frozen = { SmsStash.all(context) }, competing = ::holdNew)

    assertEquals(listOf(NEW_CODE), heldBodies())
  }

  @Test
  fun `a message arriving while another code is consumed is still held`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    holdOld()
    val oldId = SmsStash.all(context).single().id

    raceInsideTheWrite(
      stashPrefs,
      frozen = { SmsStash.consume(context, oldId) },
      competing = ::holdNew,
    )

    assertEquals(listOf(NEW_CODE), heldBodies())
  }

  @Test
  fun `a message arriving while an attempt on another is recorded is still held`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    holdOld()
    val oldId = SmsStash.all(context).single().id

    raceInsideTheWrite(
      stashPrefs,
      frozen = { SmsStash.markAttempt(context, oldId, REQUEST_ID) },
      competing = ::holdNew,
    )

    assertEquals(listOf(OLD_CODE, NEW_CODE), heldBodies())
  }

  @Test
  fun `every held message records the pairing it arrived under`() {
    assertTrue(SmsStash.setEnabled(context, true, PAIRING_ID))
    holdOld()

    assertEquals(PAIRING_ID, SmsStash.all(context).single().connectionId)
  }

  @Test
  fun `a message arriving after the pairing changed is held under the new pairing`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    SmsStash.setEnabled(context, true, "pair-2")
    holdOld()

    assertEquals("pair-2", SmsStash.all(context).single().connectionId)
    assertEquals("pair-2", SmsStash.connectionId(context))
  }

  @Test
  fun `a pairing that changes while a message is read does not become its owner`() {
    // Holding the message under the replacement would let its drain spend a
    // code that arrived for the pairing before it.
    SmsStash.setEnabled(context, true, PAIRING_ID)

    val held =
      SmsStash.hold(context) {
        SmsStash.setEnabled(context, true, "pair-2")
        Arrival(BANK, now - MINUTE_MILLIS, OLD_CODE)
      }

    assertFalse(held)
    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `holding switched off and on again while a message is read does not keep it`() {
    // The opt-out emptied the stash; a message read before it must not come
    // back because the same pairing was switched on again.
    SmsStash.setEnabled(context, true, PAIRING_ID)

    val held =
      SmsStash.hold(context) {
        SmsStash.setEnabled(context, false, "")
        SmsStash.setEnabled(context, true, PAIRING_ID)
        Arrival(BANK, now - MINUTE_MILLIS, OLD_CODE)
      }

    assertFalse(held)
    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `a clear while a message is read does not keep it`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)

    val held =
      SmsStash.hold(context) {
        SmsStash.clear(context)
        Arrival(BANK, now - MINUTE_MILLIS, OLD_CODE)
      }

    assertFalse(held)
    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `re-enabling under the same pairing while a message is read still keeps it`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)

    val held =
      SmsStash.hold(context) {
        SmsStash.setEnabled(context, true, PAIRING_ID)
        Arrival(BANK, now - MINUTE_MILLIS, OLD_CODE)
      }

    assertTrue(held)
    assertEquals(listOf(OLD_CODE), heldBodies())
  }

  @Test
  fun `acknowledging a message for one pairing leaves the next pairing's copy alone`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    holdOld()
    val oldPairingId = SmsStash.all(context).single().id
    SmsStash.setEnabled(context, true, "pair-2")
    assertTrue(holdOld())

    SmsStash.markAttempt(context, oldPairingId, REQUEST_ID)
    SmsStash.consume(context, oldPairingId)

    val copy = SmsStash.all(context).single()
    assertEquals(OLD_CODE, copy.body)
    assertEquals(emptyList<String>(), copy.attempted)
  }

  @Test
  fun `a delayed message older than a full stash is reported as not held`() {
    // The receiver starts JavaScript only for a message it kept.
    SmsStash.setEnabled(context, true, PAIRING_ID)
    (1..10).forEach { second -> assertTrue(hold(now - second * 1_000L, "Your code is 10000$second")) }

    assertFalse(hold(now - 5 * MINUTE_MILLIS, OLD_CODE))
    assertFalse(heldBodies().contains(OLD_CODE))
    assertEquals(10, heldBodies().size)
  }

  @Test
  fun `a message already past its lifetime is reported as not held`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)

    assertFalse(hold(now - 11 * MINUTE_MILLIS, OLD_CODE))
    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `a message already past its lifetime still prunes what has expired`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    val expiredAt = now - 11 * MINUTE_MILLIS
    val expired =
      "[{\"id\":\"expired\",\"body\":\"$OLD_CODE\",\"sender\":\"$BANK\"," +
        "\"receivedAt\":$expiredAt,\"attempted\":[],\"connectionId\":\"$PAIRING_ID\"}]"
    stashPrefs.edit().putString(ENTRIES_KEY, expired).apply()

    assertFalse(hold(now - 12 * MINUTE_MILLIS, NEW_CODE))
    assertFalse(stashPrefs.getString(ENTRIES_KEY, "").orEmpty().contains(OLD_CODE))
  }

  @Test
  fun `a future network timestamp is held as the time it arrived`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)

    assertTrue(SmsStash.hold(context, now) { Arrival(BANK, now + 60 * MINUTE_MILLIS, OLD_CODE) })

    assertEquals(now, SmsStash.all(context, now).single().receivedAt)
    assertEquals(emptyList<StashEntry>(), SmsStash.all(context, now + 10 * MINUTE_MILLIS))
  }

  @Test
  fun `a future-dated message delivered twice is held once, at its first arrival`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    val later = now + 5_000L

    assertTrue(SmsStash.hold(context, now) { Arrival(BANK, now + 60 * MINUTE_MILLIS, OLD_CODE) })
    // Each delivery is clamped to its own arrival; the id must not follow it.
    assertTrue(SmsStash.hold(context, later) { Arrival(BANK, now + 60 * MINUTE_MILLIS, OLD_CODE) })

    assertEquals(now, SmsStash.all(context, later).single().receivedAt)
  }

  @Test
  fun `a held message outlives the clock stepping back a little`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    assertTrue(SmsStash.hold(context, now) { Arrival(BANK, now, OLD_CODE) })

    assertEquals(listOf(OLD_CODE), SmsStash.all(context, now - MINUTE_MILLIS).map { it.body })
    assertEquals(emptyList<StashEntry>(), SmsStash.all(context, now - MINUTE_MILLIS - 1))
  }

  @Test
  fun `a future entry left by an older build is dropped on read`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    stashPrefs.edit().putString(ENTRIES_KEY, futureEntries(1)).apply()

    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `future entries left by an older build cannot evict a real arrival`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    stashPrefs.edit().putString(ENTRIES_KEY, futureEntries(10)).apply()

    assertTrue(holdNew())
    assertEquals(listOf(NEW_CODE), heldBodies())
  }

  @Test
  fun `changing the pairing drops messages held for the old one`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    holdOld()

    SmsStash.setEnabled(context, true, "pair-2")

    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `re-enabling under the same pairing keeps what is held`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    holdOld()

    SmsStash.setEnabled(context, true, PAIRING_ID)

    assertEquals(listOf(OLD_CODE), heldBodies())
  }

  @Test
  fun `holding switched on without a pairing stays off`() {
    assertFalse(SmsStash.setEnabled(context, true, ""))

    assertFalse(SmsStash.isEnabled(context))
    assertFalse(holdOld())
    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `a stash switched on by the previous version holds nothing until it is paired`() {
    // The previous version wrote the flag with no pairing beside it. Until the
    // app names a pairing, an arriving message has no owner and is not held.
    stashPrefs.edit().putBoolean("enabled", true).apply()

    assertFalse(SmsStash.isEnabled(context))
    assertFalse(holdOld())
    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `a pairing left behind with holding off is not used`() {
    stashPrefs.edit().putBoolean("enabled", false).putString("connectionId", PAIRING_ID).apply()

    assertEquals("", SmsStash.connectionId(context))
    assertFalse(holdOld())
  }

  @Test
  fun `entries written before provenance existed are dropped on read`() {
    val receivedAt = now - MINUTE_MILLIS
    val legacy =
      """[{"id":"legacy","body":"$OLD_CODE","sender":"$BANK","receivedAt":$receivedAt,"attempted":[]}]"""
    stashPrefs
      .edit()
      .putString(ENTRIES_KEY, legacy)
      .putBoolean("enabled", true)
      .putString("connectionId", PAIRING_ID)
      .apply()

    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `switching holding off forgets the pairing with the messages`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    holdOld()

    assertFalse(SmsStash.setEnabled(context, false, ""))

    assertFalse(SmsStash.isEnabled(context))
    assertEquals("", SmsStash.connectionId(context))
    assertEquals("", stashPrefs.getString("connectionId", ""))
    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `a message passed to a busy task is held for the pairing it was captured under`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)

    assertTrue(passFor(PAIRING_ID))

    assertEquals(PAIRING_ID, SmsStash.all(context).single().connectionId)
    assertEquals(listOf(OLD_CODE), heldBodies())
  }

  @Test
  fun `a passed message is held with the sender and age of its SMS`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    val sentAt = now - 2 * MINUTE_MILLIS

    assertTrue(holdPassed(sentAt))

    val held = SmsStash.all(context).single()
    assertEquals(BANK, held.sender)
    assertEquals(sentAt, held.receivedAt)
  }

  @Test
  fun `a passed message whose SMS is already past its time is not held`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)

    assertFalse(holdPassed(now - 11 * MINUTE_MILLIS))

    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `a passed message captured under a pairing since replaced is not held`() {
    SmsStash.setEnabled(context, true, "pair-2")

    assertFalse(passFor(PAIRING_ID))

    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `a passed message is not held while holding is off`() {
    SmsStash.setEnabled(context, false, "")

    assertFalse(passFor(PAIRING_ID))
    assertFalse(passFor(""))

    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `a passed message read before holding was switched off and on again is not held`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    val mark = SmsStash.wipeMark()
    SmsStash.setEnabled(context, false, "")
    SmsStash.setEnabled(context, true, PAIRING_ID)

    assertFalse(passFor(PAIRING_ID, mark))

    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `a passed message read before a clear is not held`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)
    val mark = SmsStash.wipeMark()
    SmsStash.clear(context)

    assertFalse(passFor(PAIRING_ID, mark))

    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `a passed message read in another process is not held`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)

    assertFalse(passFor(PAIRING_ID, "another-process:0"))

    assertEquals(emptyList<String>(), heldBodies())
  }

  @Test
  fun `a pairing change during a passed hold leaves nothing held for the old pairing`() {
    SmsStash.setEnabled(context, true, PAIRING_ID)

    raceInsideTheWrite(
      stashPrefs,
      frozen = { passFor(PAIRING_ID) },
      competing = { SmsStash.setEnabled(context, true, "pair-2") },
    )

    assertEquals(emptyList<String>(), heldBodies())
    assertEquals("pair-2", SmsStash.connectionId(context))
  }

  @Test
  fun `a live window carries the pairing it was opened for`() {
    SmsExpectation.open(context, now + MINUTE_MILLIS, PAIRING_ID)

    assertEquals(PAIRING_ID, SmsExpectation.current(context, now))
  }

  @Test
  fun `a legacy window without a pairing is closed rather than trusted`() {
    windowPrefs.edit().putLong("expiresAt", now + MINUTE_MILLIS).apply()

    assertNull(SmsExpectation.current(context, now))
    assertEquals(0L, windowPrefs.getLong("expiresAt", 0L))
  }

  @Test
  fun `closing the window forgets the pairing`() {
    SmsExpectation.open(context, now + MINUTE_MILLIS, PAIRING_ID)

    SmsExpectation.close(context)

    assertNull(SmsExpectation.current(context, now))
    assertEquals("", windowPrefs.getString("connectionId", ""))
  }

  @Test
  fun `an expired window answers for no pairing and is cleared`() {
    SmsExpectation.open(context, now - 1, PAIRING_ID)

    assertNull(SmsExpectation.current(context, now))
    assertEquals("", windowPrefs.getString("connectionId", ""))
  }

  @Test
  fun `opening a window without a pairing closes it`() {
    SmsExpectation.open(context, now + MINUTE_MILLIS, PAIRING_ID)

    SmsExpectation.open(context, now + MINUTE_MILLIS, "")

    assertEquals(0L, windowPrefs.getLong("expiresAt", 0L))
    assertEquals("", windowPrefs.getString("connectionId", ""))
    assertNull(SmsExpectation.current(context, now))
  }
}
