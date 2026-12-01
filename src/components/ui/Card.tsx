/**
 * Surface container. Groups related content with the theme's radius, hairline
 * border and padding; elevation is opt-in for the few surfaces that float over
 * the page. When given an `onPress` it tints on press.
 */
import type { ReactElement, ReactNode } from 'react';
import type { AccessibilityRole, StyleProp, ViewStyle } from 'react-native';
import { Pressable, View } from 'react-native';

import { haptics } from '../../lib/haptics';
import type { Elevation } from '../../theme/ThemeContext';
import { useTheme } from '../../theme/ThemeContext';

interface CardProps {
  /** Card content. */
  children: ReactNode;
  /** Apply internal padding. Default true. */
  padded?: boolean;
  /** Shadow level. Default 0: cards separate with a hairline. */
  elevation?: Elevation;
  /** Makes the card pressable with a press micro-interaction. */
  onPress?: () => void;
  /** Accessible name for pressable cards. */
  accessibilityLabel?: string;
  /** Optional accessibility hint for pressable cards. */
  accessibilityHint?: string;
  /** Pressable role. Defaults to `button`. */
  accessibilityRole?: AccessibilityRole;
  /** Extra style. */
  style?: StyleProp<ViewStyle>;
}

/**
 * Renders a themed surface card, pressable when `onPress` is provided.
 * @param props - Card configuration.
 * @returns The card element.
 */
export function Card({
  children,
  padded = true,
  elevation = 0,
  onPress,
  accessibilityLabel,
  accessibilityHint,
  accessibilityRole = 'button',
  style,
}: Readonly<CardProps>): ReactElement {
  const theme = useTheme();
  const cardStyle: StyleProp<ViewStyle> = [
    {
      backgroundColor: theme.colors.surface,
      borderRadius: theme.radius.lg,
      borderWidth: 1,
      borderColor: theme.colors.border,
      minHeight: onPress ? 44 : undefined,
      minWidth: onPress ? 44 : undefined,
      padding: padded ? theme.spacing.lg : 0,
    },
    theme.shadow(elevation),
    style,
  ];

  if (!onPress) {
    return <View style={cardStyle}>{children}</View>;
  }

  const pressIn = (): void => {
    haptics.light();
  };
  return (
    <Pressable
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      onPress={onPress}
      onPressIn={pressIn}
      style={({ pressed }) => [
        cardStyle,
        pressed ? { backgroundColor: theme.colors.surfaceAlt } : null,
      ]}
    >
      {children}
    </Pressable>
  );
}
