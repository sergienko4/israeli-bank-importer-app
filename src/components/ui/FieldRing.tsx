/**
 * Focus ring around a text field.
 *
 * The ring is a 2 px band drawn outside the control, so the control's own
 * border never changes width and the focused state adds a shape rather than
 * only a colour. It is an absolutely positioned layer, not padding: the band
 * never changes the layout box and never pretends to enlarge the touch target,
 * because every input is at least 44 points high on its own.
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
    <View style={style}>
      {children}
      {focused ? (
        <View
          pointerEvents="none"
          style={[
            styles.band,
            {
              borderRadius: theme.radius.md + 2,
              borderColor: theme.colors.primary,
            },
          ]}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  band: {
    position: 'absolute',
    top: -2,
    right: -2,
    bottom: -2,
    left: -2,
    borderWidth: 2,
  },
});
