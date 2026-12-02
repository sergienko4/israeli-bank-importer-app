/**
 * Friendly empty state: a centered icon, a title, an optional message, and an
 * optional call-to-action button. Used instead of blank screens.
 */
import { Ionicons } from '@expo/vector-icons';
import type { ReactElement } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { useTheme } from '../../theme/ThemeContext';
import { spacing } from '../../theme/tokens';
import { Button } from './Button';

interface EmptyStateProps {
  /** Illustrative Ionicons glyph. */
  icon?: keyof typeof Ionicons.glyphMap;
  /** Headline. */
  title: string;
  /** Supporting message. */
  message?: string;
  /** CTA label; renders a button when paired with `onAction`. */
  actionLabel?: string;
  /** CTA handler. */
  onAction?: () => void;
}

/**
 * Renders a centered empty state.
 * @param props - Empty-state configuration.
 * @returns The empty-state element.
 */
export function EmptyState({
  icon = 'file-tray-outline',
  title,
  message,
  actionLabel,
  onAction,
}: Readonly<EmptyStateProps>): ReactElement {
  const theme = useTheme();
  return (
    <View style={styles.root} accessibilityRole="summary">
      <Ionicons name={icon} size={34} color={theme.colors.textMuted} accessible={false} />

      <Text
        accessibilityRole="header"
        style={[theme.typography.h3, styles.title, { color: theme.colors.text }]}
      >
        {title}
      </Text>
      {message ? (
        <Text style={[theme.typography.body, styles.message, { color: theme.colors.textMuted }]}>
          {message}
        </Text>
      ) : null}
      {actionLabel && onAction ? (
        <View style={styles.action}>
          <Button title={actionLabel} onPress={onAction} fullWidth={false} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.xxl,
    gap: spacing.sm,
    marginBottom: spacing.sm,
  },
  title: { textAlign: 'center' },
  message: { textAlign: 'center', maxWidth: 280 },
  action: { marginTop: spacing.md },
});
