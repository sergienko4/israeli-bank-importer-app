/**
 * Compact status pill: a tinted rounded badge with an optional icon and a
 * label. Conveys state with color and text/icon (never color alone).
 */
import { Ionicons } from '@expo/vector-icons';
import type { ReactElement } from 'react';
import { Animated, StyleSheet, Text } from 'react-native';

import { useMountPop } from '../../lib/useMountPop';
import type { Theme } from '../../theme/ThemeContext';
import { useTheme } from '../../theme/ThemeContext';
import { spacing } from '../../theme/tokens';

/** Semantic tone of the pill. */
export type PillTone = 'success' | 'danger' | 'warning' | 'neutral';

interface StatusPillProps {
  /** Pill label. */
  label: string;
  /** Tone. Default `neutral`. */
  tone?: PillTone;
  /** Optional leading icon (defaults per tone). */
  icon?: keyof typeof Ionicons.glyphMap;
  /** Spoken form when the visible label is too terse on its own. */
  accessibilityLabel?: string;
}

/**
 * Resolves a pill tone to semantic foreground, background, and icon.
 * @param theme - The active theme.
 * @param tone - The pill tone.
 * @returns Foreground, background, and default icon.
 */
export function resolvePillToneStyle(
  theme: Theme,
  tone: PillTone,
): { fg: string; bg: string; icon: keyof typeof Ionicons.glyphMap } {
  const { colors } = theme;
  switch (tone) {
    case 'success':
      return { fg: colors.success, bg: colors.successSoft, icon: 'checkmark-circle' };
    case 'danger':
      return { fg: colors.danger, bg: colors.dangerSoft, icon: 'close-circle' };
    case 'warning':
      return { fg: colors.warning, bg: colors.warningSoft, icon: 'alert-circle' };
    default:
      return { fg: colors.textMuted, bg: colors.surfaceAlt, icon: 'ellipse' };
  }
}

/**
 * Renders a status pill.
 * @param props - Pill configuration.
 * @returns The pill element.
 */
export function StatusPill({
  label,
  tone = 'neutral',
  icon,
  accessibilityLabel,
}: Readonly<StatusPillProps>): ReactElement {
  const theme = useTheme();
  const pop = useMountPop();
  const style = resolvePillToneStyle(theme, tone);
  return (
    <Animated.View
      accessible={accessibilityLabel !== undefined}
      accessibilityLabel={accessibilityLabel}
      style={[
        styles.pill,
        {
          backgroundColor: style.bg,
          borderRadius: theme.radius.pill,
          transform: [{ scale: pop.scale }],
        },
      ]}
    >
      <Ionicons name={icon ?? style.icon} size={13} color={style.fg} accessible={false} />
      <Text style={[theme.typography.label, { color: style.fg }]}>{label}</Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    alignSelf: 'flex-start',
  },
});
