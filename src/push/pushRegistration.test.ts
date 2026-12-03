/**
 * Proves the push token can be minted without asking for notification
 * permission, which is what a disconnect or re-pair needs on the way out.
 */
import * as Notifications from 'expo-notifications';

import { getPushToken } from './pushRegistration';

jest.mock('expo-device', () => ({ isDevice: true }));
jest.mock('expo-notifications', () => ({
  getPermissionsAsync: jest.fn(),
  requestPermissionsAsync: jest.fn(),
  getExpoPushTokenAsync: jest.fn(),
}));
jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { expoConfig: { extra: { eas: { projectId: 'project' } } } },
}));

const mockedNotifications = Notifications as jest.Mocked<typeof Notifications>;

/**
 * The permission result the tests need; the OS fills the other fields.
 * @param granted - Whether the permission is held.
 * @returns A permission status.
 */
function permission(granted: boolean): Notifications.NotificationPermissionsStatus {
  return { granted } as unknown as Notifications.NotificationPermissionsStatus;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedNotifications.getExpoPushTokenAsync.mockResolvedValue({
    data: 'token-1',
    type: 'expo',
  });
  mockedNotifications.getPermissionsAsync.mockResolvedValue(permission(true));
});

describe('getPushToken', () => {
  it('mints the token without touching the permission when asked not to', async () => {
    await expect(getPushToken({ requestPermission: false })).resolves.toBe('token-1');

    expect(mockedNotifications.getPermissionsAsync).not.toHaveBeenCalled();
    expect(mockedNotifications.requestPermissionsAsync).not.toHaveBeenCalled();
  });

  it('asks for permission on a sign-in and refuses when it is denied', async () => {
    mockedNotifications.getPermissionsAsync.mockResolvedValue(permission(false));
    mockedNotifications.requestPermissionsAsync.mockResolvedValue(permission(false));

    await expect(getPushToken()).resolves.toBeNull();

    expect(mockedNotifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(mockedNotifications.getExpoPushTokenAsync).not.toHaveBeenCalled();
  });
});
