/**
 * Labeled text input with a focus ring, optional leading icon, help text,
 * inline error state, and a show/hide toggle for secure entry. Themed to match
 * the rest of the app.
 */
import { Ionicons } from '@expo/vector-icons';
import { type ReactElement, useState } from 'react';
import type { KeyboardTypeOptions, TextInputProps } from 'react-native';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { useAnnounceOnChange } from '../../lib/useAnnounce';
import type { Theme } from '../../theme/ThemeContext';
import { useTheme } from '../../theme/ThemeContext';
import { spacing } from '../../theme/tokens';
import { FieldRing } from './FieldRing';

interface TextFieldProps {
  /** Field label. */
  label?: string;
  /** Current value. */
  value: string;
  /** Change handler. */
  onChangeText: (text: string) => void;
  /** Placeholder text. */
  placeholder?: string;
  /** Render as a password field with a reveal toggle. */
  secure?: boolean;
  /** Inline error message; also turns the border red. */
  error?: string | null;
  /** Help text shown under the field. */
  help?: string;
  /** Optional leading Ionicons glyph. */
  icon?: keyof typeof Ionicons.glyphMap;
  /** Keyboard type. */
  keyboardType?: KeyboardTypeOptions;
  /** Auto-capitalization. Default `none`. */
  autoCapitalize?: NonNullable<TextInputProps['autoCapitalize']>;
  /** Autofill hint for the OS/password manager. */
  autoComplete?: NonNullable<TextInputProps['autoComplete']>;
  /** iOS content type for autofill (e.g. `password`, `URL`). */
  textContentType?: NonNullable<TextInputProps['textContentType']>;
  /** Receives the underlying input so a sheet can focus it when it opens. */
  onInputReady?: (input: { focus: () => void } | null) => void;
}

interface FieldLabelProps {
  label?: string;
}

interface LeadingIconProps {
  icon?: keyof typeof Ionicons.glyphMap;
}

interface SecureRevealButtonProps {
  secure: boolean;
  revealed: boolean;
  onToggle: () => void;
}

interface FieldSupportTextProps {
  error?: string | null;
  help?: string;
}

function resolveBorderColor(
  theme: Theme,
  error: string | null | undefined,
  focused: boolean,
): string {
  if (error) {
    return theme.colors.danger;
  }

  if (focused) {
    return theme.colors.primary;
  }

  return theme.colors.borderStrong;
}

function FieldLabel({ label }: Readonly<FieldLabelProps>): ReactElement | null {
  const theme = useTheme();
  if (!label) {
    return null;
  }

  return (
    <Text style={[theme.typography.label, styles.label, { color: theme.colors.textMuted }]}>
      {label}
    </Text>
  );
}

function LeadingIcon({ icon }: Readonly<LeadingIconProps>): ReactElement | null {
  const theme = useTheme();
  if (!icon) {
    return null;
  }

  return (
    <Ionicons
      name={icon}
      size={18}
      color={theme.colors.textSubtle}
      style={styles.leading}
      accessible={false}
    />
  );
}

function SecureRevealButton({
  secure,
  revealed,
  onToggle,
}: Readonly<SecureRevealButtonProps>): ReactElement | null {
  const theme = useTheme();
  if (!secure) {
    return null;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={revealed ? 'Hide password' : 'Show password'}
      onPress={onToggle}
      style={styles.reveal}
    >
      <Ionicons
        name={revealed ? 'eye-off-outline' : 'eye-outline'}
        size={20}
        color={theme.colors.textSubtle}
        accessible={false}
      />
    </Pressable>
  );
}

function FieldSupportText({ error, help }: Readonly<FieldSupportTextProps>): ReactElement | null {
  const theme = useTheme();
  if (error) {
    return (
      <View style={styles.supportRow}>
        {/* The mark carries the error where colour cannot: a red border alone
            says nothing to a screen reader or to anyone who cannot see red. */}
        <Ionicons name="alert-circle" size={14} color={theme.colors.danger} accessible={false} />
        <Text style={[theme.typography.small, styles.supportText, { color: theme.colors.danger }]}>
          {error}
        </Text>
      </View>
    );
  }

  if (help) {
    return (
      <Text style={[theme.typography.small, styles.help, { color: theme.colors.textSubtle }]}>
        {help}
      </Text>
    );
  }

  return null;
}

/**
 * Renders a labeled, themed text input.
 * @param props - Field configuration.
 * @returns The field element.
 */
export function TextField({
  label,
  value,
  onChangeText,
  placeholder,
  secure = false,
  error,
  help,
  icon,
  keyboardType,
  autoCapitalize = 'none',
  autoComplete,
  textContentType,
  onInputReady,
}: Readonly<TextFieldProps>): ReactElement {
  const theme = useTheme();
  const [focused, setFocused] = useState(false);
  const [revealed, setRevealed] = useState(false);
  useAnnounceOnChange(error);
  const borderColor = resolveBorderColor(theme, error, focused);
  const toggleRevealed = (): void => {
    setRevealed((prev) => !prev);
  };

  return (
    <View style={styles.root}>
      <FieldLabel label={label} />
      <FieldRing focused={focused}>
        <View
          style={[
            styles.field,
            {
              borderColor,
              backgroundColor: theme.colors.surface,
              borderRadius: theme.radius.md,
              paddingHorizontal: theme.spacing.md - 1,
            },
          ]}
        >
          <LeadingIcon icon={icon} />
          <TextInput
            ref={(input) => {
              onInputReady?.(input);
            }}
            style={[styles.input, { color: theme.colors.text }]}
            value={value}
            onChangeText={onChangeText}
            placeholder={placeholder}
            placeholderTextColor={theme.colors.textSubtle}
            secureTextEntry={secure && !revealed}
            accessibilityLabel={label ?? placeholder}
            accessibilityHint={help}
            keyboardType={keyboardType}
            autoCapitalize={autoCapitalize}
            autoComplete={autoComplete}
            textContentType={textContentType}
            autoCorrect={false}
            onFocus={() => {
              setFocused(true);
            }}
            onBlur={() => {
              setFocused(false);
            }}
          />
          <SecureRevealButton secure={secure} revealed={revealed} onToggle={toggleRevealed} />
        </View>
      </FieldRing>
      <FieldSupportText error={error} help={help} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { marginBottom: spacing.xs },
  label: { marginBottom: spacing.xs },
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderWidth: 2,
    minHeight: 48,
  },
  leading: { marginRight: 2 },
  input: { flex: 1, alignSelf: 'stretch', fontSize: 16, minHeight: 44, padding: 0 },
  reveal: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center' },
  supportRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  supportText: { flex: 1 },
  help: { marginTop: spacing.xs },
});
