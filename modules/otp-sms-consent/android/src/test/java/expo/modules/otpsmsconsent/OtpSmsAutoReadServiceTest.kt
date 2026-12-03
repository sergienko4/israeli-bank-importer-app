package expo.modules.otpsmsconsent

import org.junit.Assert.assertEquals
import org.junit.Test

/** Proves a coalesced foreground start still answers Android's startForeground debt. */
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
}
