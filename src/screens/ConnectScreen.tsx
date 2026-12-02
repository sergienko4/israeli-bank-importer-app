/**
 * Connect screen: the importer address and a hand-off to the portal.
 *
 * The screen is left-aligned like every other screen: the mark and the name
 * sit at the top, the address is the one field, and signing in is the one
 * action. Errors surface in the banner the scaffold pins under the body.
 */
import { Ionicons } from '@expo/vector-icons';
import { type ReactElement, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { useAuth } from '../auth/AuthContext';
import { Banner, Button, Card, Screen, TextField } from '../components/ui';
import { haptics } from '../lib/haptics';
import { useTheme } from '../theme/ThemeContext';
import { spacing } from '../theme/tokens';

/**
 * Renders the connect form and drives the sign-in action.
 * @returns The connect screen element.
 */
export function ConnectScreen(): ReactElement {
  const theme = useTheme();
  const { connect, endedReason } = useAuth();
  const [baseUrl, setBaseUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A sign-in failure the user just caused outranks the reason they were
  // returned here, which by then is the older news of the two.
  const message = error ?? endedReason;

  const onChange = (text: string): void => {
    setBaseUrl(text);
    // The banner reports the last attempt, not the address now in the field.
    if (error !== null) {
      setError(null);
    }
  };

  const onConnect = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await connect(baseUrl);
      haptics.success();
    } catch (e) {
      haptics.warning();
      setError(e instanceof Error ? e.message : 'Could not connect.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen
      contentStyle={styles.content}
      notice={message ? <Banner messages={[message]} tone="danger" /> : undefined}
    >
      <View style={styles.masthead}>
        <View style={styles.brandRow}>
          <View
            style={[
              styles.logo,
              { backgroundColor: theme.colors.primary, borderRadius: theme.radius.md },
            ]}
          >
            <Ionicons name="wallet" size={22} color={theme.colors.onPrimary} accessible={false} />
          </View>
          <Text
            accessibilityRole="header"
            style={[theme.typography.h1, styles.brandName, { color: theme.colors.text }]}
          >
            Bank Importer
          </Text>
        </View>
        <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
          Manage your self-hosted importer from anywhere on your private network.
        </Text>
      </View>

      <Card style={styles.card}>
        <TextField
          label="Importer URL"
          help="The address you open in a browser to reach your importer."
          icon="link-outline"
          value={baseUrl}
          onChangeText={onChange}
          placeholder="https://your-importer:8080"
          keyboardType="url"
          autoComplete="url"
          textContentType="URL"
        />

        <Text style={[theme.typography.small, { color: theme.colors.textMuted }]}>
          Signing in opens your importer&apos;s own login page in the browser. Your password is
          never entered here.
        </Text>

        <Button
          title="Sign in"
          icon="arrow-forward"
          loading={busy}
          disabled={!baseUrl.trim()}
          onPress={() => {
            void onConnect();
          }}
          style={styles.submit}
        />
      </Card>

      <View style={styles.hint}>
        <Ionicons
          name="shield-checkmark-outline"
          size={15}
          color={theme.colors.textSubtle}
          accessible={false}
        />
        <Text style={[theme.typography.small, styles.hintText, { color: theme.colors.textSubtle }]}>
          Reachable over your private network (e.g. Tailscale).
        </Text>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { flexGrow: 1, justifyContent: 'center', gap: spacing.xl },
  masthead: { gap: spacing.sm },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  brandName: { flex: 1 },
  logo: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  card: { gap: spacing.lg },
  submit: { marginTop: spacing.xs },
  hint: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  hintText: { flexShrink: 1 },
});
