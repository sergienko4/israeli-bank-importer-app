package expo.modules.otpsmsconsent

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

private const val THREADS = 16
private const val WAIT_SECONDS = 5L

/**
 * Proves a burst of arriving messages cannot fan out into one task each.
 *
 * The receiver holds every message before it asks for a wake, so the running
 * task's drain already covers what arrived while it worked. A wake that lands
 * mid-run only needs one follow-up, not one task per message.
 */
class CaptureWakesTest {
  @Before
  fun reset() {
    CaptureWakes.reset()
  }

  @Test
  fun `only one of many simultaneous wakes may start`() {
    val start = CountDownLatch(1)
    val winners = AtomicInteger(0)
    val finished = CountDownLatch(THREADS)
    repeat(THREADS) {
      Thread {
        start.await(WAIT_SECONDS, TimeUnit.SECONDS)
        if (CaptureWakes.tryStart()) winners.incrementAndGet()
        finished.countDown()
      }.start()
    }

    start.countDown()
    assertTrue("wakes did not finish", finished.await(WAIT_SECONDS, TimeUnit.SECONDS))
    assertEquals(1, winners.get())
  }

  @Test
  fun `a wake during a run queues exactly one follow-up`() {
    assertTrue(CaptureWakes.tryStart())
    assertFalse(CaptureWakes.tryStart())
    assertFalse(CaptureWakes.tryStart())

    assertTrue(CaptureWakes.finish())
    assertTrue("the follow-up may start", CaptureWakes.tryStart())
    assertFalse("only one follow-up was queued", CaptureWakes.finish())
  }

  @Test
  fun `a follow-up carries an empty body so a task config can be built`() {
    val extras = followUpExtras()

    assertEquals(1, extras.size)
    assertEquals("", extras[EXTRA_MESSAGE_BODY])
  }

  @Test
  fun `a clean run leaves no follow-up`() {
    assertTrue(CaptureWakes.tryStart())

    assertFalse(CaptureWakes.finish())
    assertTrue("the next message may start a task", CaptureWakes.tryStart())
  }
}
