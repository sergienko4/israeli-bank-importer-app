/**
 * Focus ring around a text field.
 *
 * The ring is a 2 px band drawn outside the control, so the control's own
 * border never changes width and the focused state adds a shape rather than
 * only a colour. The band is transparent at rest and holds the accent while
 * focused. It does not enlarge the control's touch target: every field is 44
 * points high on its own, because padding on a passive wrapper is not a hit
 * area.
 */
import type { ReactElement, ReactNode } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import { StyleSheet, View } from 'react-native';

import { useTheme } from '../../theme/ThemeContext';

interface FieldRingProps {
  /** Whether the field has focus. */
  focused: boolean;
  /** Layout for the ring when it is a flex row child. */
  style?: StyleProp<ViewStyle>;
  /** The control to frame. */
  children: ReactNode;
}

/**
 * Renders the focus band around a field.
 * @param props - The focused flag and the control.
 * @returns The framed control.
 */
export function FieldRing({ focused, style, children }: Readonly<FieldRingProps>): ReactElement {
  const theme = useTheme();
  return (
    <View
      style={[
        styles.ring,
        {
          borderRadius: theme.radius.md + 2,
          backgroundColor: focused ? theme.colors.primary : 'transparent',
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  ring: { padding: 2 },
});
