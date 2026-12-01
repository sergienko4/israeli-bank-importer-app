/**
 * Sentence-case heading above a group of rows or a card.
 *
 * A heading role is what lets a screen-reader user jump between sections
 * instead of swiping through every row to learn the structure. The label sits
 * in the body face at the h3 step, untracked, so it reads as a heading rather
 * than as a machine-set caption.
 */
import type { ReactElement } from 'react';
import type { StyleProp, TextStyle } from 'react-native';
import { StyleSheet, Text } from 'react-native';

import { useTheme } from '../../theme/ThemeContext';

interface SectionHeadProps {
  /** Heading text, written in sentence case. */
  children: string;
  /** Extra spacing for the screen's layout. */
  style?: StyleProp<TextStyle>;
}

/**
 * Renders a section heading.
 * @param props - The heading text and optional layout style.
 * @returns The heading element.
 */
export function SectionHead({ children, style }: Readonly<SectionHeadProps>): ReactElement {
  const theme = useTheme();
  return (
    <Text
      accessibilityRole="header"
      style={[theme.typography.h3, styles.head, { color: theme.colors.text }, style]}
    >
      {children}
    </Text>
  );
}

const styles = StyleSheet.create({
  head: { marginBottom: 8 },
});
