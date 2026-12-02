/**
 * Renders a manifest section's fields against the current config: primitive
 * fields via {@link FieldInput}, nested `group` fields recursively, and simple
 * string `list` fields inline. Structured object-lists are summarized (edited on
 * the web portal for now).
 */
import { type ReactElement, useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';

import type { ConfigObject, FieldDef, SectionDef } from '../api/manifest';
import { getAtPath } from '../config/formState';
import { sectionBasePath } from '../config/sections';
import { isFieldVisible } from '../config/visibility';
import { useTheme } from '../theme/ThemeContext';
import { spacing } from '../theme/tokens';
import { FieldInput } from './FieldInput';
import { Button } from './ui';
import { FieldRing } from './ui/FieldRing';

/** Change handler: replaces the value at a config key path. */
type ChangeAt = (path: string[], value: unknown) => void;

interface ListFieldProps {
  field: FieldDef;
  value: unknown;
  onChange: (value: unknown) => void;
  /** Whether a save owns the screen and the list must not change. */
  disabled?: boolean;
}

/**
 * Renders a string list (add/edit/remove) or a summary of a structured list.
 * @param props - The list field, its value, and a change handler.
 * @returns The list editor.
 */
function ListField({
  field,
  value,
  onChange,
  disabled = false,
}: Readonly<ListFieldProps>): ReactElement {
  const theme = useTheme();
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const items = Array.isArray(value) ? (value as unknown[]) : [];
  if ((field.fields?.length ?? 0) > 0) {
    return (
      <View style={styles.group}>
        <View style={[styles.groupHead, { borderBottomColor: theme.colors.border }]}>
          <Text
            accessibilityRole="header"
            style={[theme.typography.h3, { color: theme.colors.text }]}
          >
            {field.label}
          </Text>
        </View>
        <Text style={[theme.typography.small, styles.help, { color: theme.colors.textMuted }]}>
          {`${String(items.length)} ${items.length === 1 ? 'item' : 'items'}. Structured lists are edited in the web portal.`}
        </Text>
      </View>
    );
  }
  const strings = items.map((item) => String(item));
  const setItem = (index: number, text: string): void => {
    onChange(strings.map((existing, i) => (i === index ? text : existing)));
  };
  return (
    <View style={styles.group}>
      <View style={[styles.groupHead, { borderBottomColor: theme.colors.border }]}>
        <Text
          accessibilityRole="header"
          style={[theme.typography.h3, { color: theme.colors.text }]}
        >
          {field.label}
        </Text>
      </View>
      {strings.map((entry, index) => (
        <View key={`${field.key}-${String(index)}`} style={styles.listRow}>
          <FieldRing focused={focusedIndex === index} style={styles.fill}>
            <TextInput
              accessibilityLabel={`${field.label} item ${String(index + 1)}`}
              style={[
                styles.listInput,
                {
                  borderColor:
                    focusedIndex === index ? theme.colors.primary : theme.colors.borderStrong,
                  backgroundColor: theme.colors.surface,
                  color: theme.colors.text,
                  borderRadius: theme.radius.md,
                },
              ]}
              autoCapitalize="none"
              editable={!disabled}
              accessibilityState={{ disabled }}
              placeholderTextColor={theme.colors.textSubtle}
              value={entry}
              onChangeText={(text) => {
                setItem(index, text);
              }}
              onFocus={() => {
                setFocusedIndex(index);
              }}
              onBlur={() => {
                setFocusedIndex((current) => (current === index ? null : current));
              }}
            />
          </FieldRing>
          <Button
            title="Remove"
            variant="ghost"
            size="sm"
            icon="trash-outline"
            fullWidth={false}
            disabled={disabled}
            onPress={() => {
              onChange(strings.filter((_, i) => i !== index));
            }}
          />
        </View>
      ))}
      <Button
        title="Add item"
        variant="secondary"
        size="sm"
        icon="add"
        fullWidth={false}
        disabled={disabled}
        onPress={() => {
          onChange([...strings, '']);
        }}
        style={styles.addBtn}
      />
    </View>
  );
}

interface FieldsProps {
  fields: FieldDef[];
  basePath: string[];
  config: ConfigObject;
  onChange: ChangeAt;
  /** Reports a numeric field's validity under its full config path. */
  onValidityChange?: (key: string, valid: boolean) => void;
  /** Whether a save owns the screen and fields must not change. */
  disabled?: boolean;
}

/**
 * Renders a list of fields at a base path, recursing into groups.
 * @param props - The fields, their base path, the config, and a change handler.
 * @returns The rendered fields.
 */
function Fields({
  fields,
  basePath,
  config,
  onChange,
  onValidityChange,
  disabled = false,
}: Readonly<FieldsProps>): ReactElement {
  const theme = useTheme();
  const parent = (getAtPath(config, basePath) ?? {}) as Record<string, unknown>;
  return (
    <>
      {fields.map((field) => {
        if (!isFieldVisible(field, parent)) {
          return null;
        }
        const path = [...basePath, field.key];
        if (field.kind === 'group') {
          return (
            <View key={field.key} style={[styles.group, path.length > 1 ? styles.nested : null]}>
              <View style={[styles.groupHead, { borderBottomColor: theme.colors.border }]}>
                <Text
                  accessibilityRole="header"
                  style={[theme.typography.h3, { color: theme.colors.text }]}
                >
                  {field.label}
                </Text>
              </View>
              <Fields
                fields={field.fields ?? []}
                basePath={path}
                config={config}
                onChange={onChange}
                onValidityChange={onValidityChange}
                disabled={disabled}
              />
            </View>
          );
        }
        if (field.kind === 'list') {
          return (
            <ListField
              key={field.key}
              field={field}
              value={parent[field.key]}
              onChange={(next) => {
                onChange(path, next);
              }}
              disabled={disabled}
            />
          );
        }
        return (
          <FieldInput
            key={field.key}
            field={field}
            value={parent[field.key]}
            onChange={(next) => {
              onChange(path, next);
            }}
            onValidityChange={onValidityChange}
            validityKey={path.join('.')}
            disabled={disabled}
          />
        );
      })}
    </>
  );
}

interface SectionFormProps {
  section: SectionDef;
  config: ConfigObject;
  onChange: ChangeAt;
  /** Reports a numeric field's validity under its full config path. */
  onValidityChange?: (key: string, valid: boolean) => void;
  /** Whether a save owns the screen and fields must not change. */
  disabled?: boolean;
}

/**
 * Renders an `object` section's fields. Non-object sections show a short note.
 * @param props - The section, the config, and a change handler.
 * @returns The section form.
 */
export function SectionForm({
  section,
  config,
  onChange,
  onValidityChange,
  disabled = false,
}: Readonly<SectionFormProps>): ReactElement {
  const theme = useTheme();
  if (section.kind !== 'object') {
    return (
      <Text style={[theme.typography.small, styles.help, { color: theme.colors.textMuted }]}>
        This section is managed in the web portal.
      </Text>
    );
  }
  return (
    <Fields
      fields={section.fields ?? []}
      basePath={sectionBasePath(section.key)}
      config={config}
      onChange={onChange}
      onValidityChange={onValidityChange}
      disabled={disabled}
    />
  );
}

const styles = StyleSheet.create({
  group: { marginBottom: spacing.xl },
  nested: { paddingLeft: spacing.md },
  groupHead: { borderBottomWidth: 1, paddingBottom: spacing.sm, marginBottom: spacing.md },
  help: { marginTop: spacing.xs, marginBottom: spacing.sm },
  listRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginBottom: spacing.sm,
  },
  fill: { flex: 1 },
  listInput: {
    alignSelf: 'stretch',
    minHeight: 44,
    paddingHorizontal: spacing.sm,
    borderWidth: 2,
    fontSize: 16,
  },
  addBtn: { marginTop: spacing.xs },
});
