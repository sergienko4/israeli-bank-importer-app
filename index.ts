import { registerRootComponent } from 'expo';

import App from './App';
import { registerOtpSmsTask } from './src/lib/otpHeadlessTask';
import { reconcileCapturePermission } from './src/lib/otpBackgroundGate';
import { applyStashGate } from './src/lib/otpStashGate';
import { registerOtpPushTask } from './src/push/otpPushTask';

// Registered before the root component so the tasks exist even when the process
// was started by an arriving message or notification rather than by the user
// opening the app.
registerOtpSmsTask();
registerOtpPushTask();

// The receiver decides whether to hold a message with no JavaScript alive, so
// the flag it reads is refreshed at every start the app does get. A grant
// revoked in Android Settings while the app was not running is repaired first,
// so the gate that follows cannot re-arm from the setting just repaired. An
// unreadable grant is left alone: only an explicit refusal tears the stash down.
void reconcileCapturePermission().finally(() => {
  void applyStashGate();
});

// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
// It also ensures that whether you load the app in Expo Go or in a native build,
// the environment is set up appropriately
registerRootComponent(App);
