/**
 * Focus ring around a text field.
 *
 * The ring is a 2 px band drawn outside the control, so the control's own
 * border never changes width and the focused state adds a shape rather than
 * only a colour. The band is transparent at rest and holds the accent while
 * focused, and its padding is what takes a 40 px field to a 44 px target.
 */
import type { ReactElement, ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';

import { useTheme } from '../../theme/ThemeContext';

interface FieldRingProps {
  /** Whether the field has focus. */
  focused: boolean;
  /** The control to frame. */
  children: ReactNode;
}

/**
 * Renders the focus band around a field.
 * @param props - The focused flag and the control.
 * @returns The framed control.
 */
export function FieldRing({ focused, children }: Readonly<FieldRingProps>): ReactElement {
  const theme = useTheme();
  return (
    <View
      style={[
        styles.ring,
        {
          borderRadius: theme.radius.md + 2,
          backgroundColor: focused ? theme.colors.primary : 'transparent',
        },
      ]}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  ring: { padding: 2 },
});
