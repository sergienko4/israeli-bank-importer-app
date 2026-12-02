/**
 * Configuration section picker: the manifest's editable sections plus the
 * device-only OTP delivery screen.
 */
import type { ReactElement } from 'react';
import { StyleSheet, Text } from 'react-native';

import type { SectionDef } from '../api/manifest';
import { AppHeader, Card, Divider, Entrance, ListRow, Screen, SectionHead } from '../components/ui';
import { haptics } from '../lib/haptics';
import { useTheme } from '../theme/ThemeContext';
import { spacing } from '../theme/tokens';
import { sectionIcon } from './sectionIcons';

interface ConfigSectionListProps {
  sections: SectionDef[];
  onSelect: (section: SectionDef) => void;
  onShowOtp: () => void;
}

/**
 * Renders the configuration section menu.
 * @param props - The sections and the two navigation callbacks.
 * @returns The section list screen.
 */
export function ConfigSectionList({
  sections,
  onSelect,
  onShowOtp,
}: Readonly<ConfigSectionListProps>): ReactElement {
  const theme = useTheme();

  return (
    <Screen header={<AppHeader title="Configuration" />}>
      <Text style={[theme.typography.small, styles.hint, { color: theme.colors.textMuted }]}>
        Choose a section to edit.
      </Text>
      <Card padded={false} style={styles.menu}>
        {sections.map((section, index) => (
          <Entrance key={section.key} index={index}>
            <ListRow
              title={section.label}
              icon={sectionIcon(section.key)}
              onPress={() => {
                haptics.selection();
                onSelect(section);
              }}
            />
            {index < sections.length - 1 ? <Divider style={styles.indent} /> : null}
          </Entrance>
        ))}
      </Card>

      <SectionHead style={styles.sectionLabel}>This device</SectionHead>
      <Card padded={false} style={styles.menu}>
        <ListRow
          icon="key-outline"
          title="OTP delivery"
          subtitle="Collect bank codes in this app or via Telegram"
          onPress={() => {
            haptics.selection();
            onShowOtp();
          }}
        />
      </Card>
    </Screen>
  );
}

const styles = StyleSheet.create({
  hint: { marginBottom: spacing.md, marginLeft: spacing.xs },
  sectionLabel: { marginTop: spacing.xl, marginBottom: spacing.sm, marginLeft: spacing.xs },
  menu: { overflow: 'hidden' },
  // gutter + icon column + gap, not a spacing step
  indent: { marginLeft: 52 },
});
