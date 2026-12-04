package expo.modules.otpsmsconsent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private const val CODE_BODY = "Your Leumi verification code is 482913"
private const val PAIRING_ID = "pair-1"
private const val MARK = "process:0"
private const val BANK = "LEUMI"
private const val SENT_AT = 1_700_000_000_000L

/**
 * Proves a coalesced start still answers Android's startForeground debt, and
 * keeps the message it was passed for the follow-up to find.
 */
class OtpSmsAutoReadServiceTest {
  @Test
  fun `the task winner runs`() {
    assertEquals(CaptureStart.RUN, captureStart(claimed = true, owesForeground = true))
    assertEquals(CaptureStart.RUN, captureStart(claimed = true, owesForeground = false))
  }

  @Test
  fun `a coalesced foreground start still promotes`() {
    assertEquals(CaptureStart.COALESCE_PROMOTE, captureStart(claimed = false, owesForeground = true))
  }

  @Test
  fun `a coalesced ordinary start does not promote`() {
    assertEquals(CaptureStart.COALESCE, captureStart(claimed = false, owesForeground = false))
  }

  @Test
  fun `a coalesced start keeps the message it was passed, with its pairing`() {
    assertEquals(
      PassedMessage(PAIRING_ID, MARK, Arrival(BANK, SENT_AT, CODE_BODY)),
      passedMessage(CODE_BODY, PAIRING_ID, MARK, BANK, SENT_AT),
    )
  }

  @Test
  fun `a follow-up wake has no message to keep`() {
    assertNull(passedMessage(HELD_RATHER_THAN_PASSED, PAIRING_ID, MARK, BANK, SENT_AT))
    assertNull(passedMessage(null, PAIRING_ID, MARK, BANK, SENT_AT))
  }

  @Test
  fun `a message with no pairing is not kept`() {
    assertNull(passedMessage(CODE_BODY, null, MARK, BANK, SENT_AT))
    assertNull(passedMessage(CODE_BODY, "", MARK, BANK, SENT_AT))
  }

  @Test
  fun `a message with no stash mark is not kept`() {
    assertNull(passedMessage(CODE_BODY, PAIRING_ID, null, BANK, SENT_AT))
    assertNull(passedMessage(CODE_BODY, PAIRING_ID, "", BANK, SENT_AT))
  }

  @Test
  fun `a message the parser would reject is not kept`() {
    assertNull(passedMessage("Your statement is ready", PAIRING_ID, MARK, BANK, SENT_AT))
    assertNull(passedMessage("482913 " + "x".repeat(640), PAIRING_ID, MARK, BANK, SENT_AT))
  }

  @Test
  fun `only the service's own task finishing stops it`() {
    val task = OwnTask()
    task.start { 7 }

    assertFalse("another task's finish stopped the service", task.finishes(3))
    assertTrue("the service ignored its own task's finish", task.finishes(7))
  }

  @Test
  fun `a service that has ended starts no task`() {
    val task = OwnTask()
    var started = false
    task.end()

    task.start {
      started = true
      7
    }

    assertFalse(started)
    assertFalse(task.finishes(7))
  }

  @Test
  fun `a start Android drops without throwing is refused`() {
    assertEquals("refused", startOutcome(foreground = { null }, background = { null }))
  }

  @Test
  fun `a dropped or refused foreground start falls back to an ordinary one`() {
    assertEquals("background", startOutcome(foreground = { null }, background = { "service" }))
    assertEquals(
      "background",
      startOutcome(foreground = { throw IllegalStateException("not allowed") }, background = { "service" }),
    )
  }

  @Test
  fun `an answered foreground start is not repeated as an ordinary one`() {
    var ordinary = false
    val outcome =
      startOutcome(
        foreground = { "service" },
        background = {
          ordinary = true
          "service"
        },
      )

    assertEquals("foreground", outcome)
    assertFalse(ordinary)
  }
}
