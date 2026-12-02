/**
 * Presentational blocks for the Home dashboard.
 *
 * Home leads with the run, not a greeting: the transaction count is the figure,
 * the bank outcome is a sentence, and the per-bank lines are the ledger. The
 * screen owns loading and retry; each block owns what it displays and how it
 * announces that to assistive technology.
 */
import { Ionicons } from '@expo/vector-icons';
import type { ReactElement } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { RunEntry } from '../api/status';
import { Card, Entrance, ListRow, Skeleton, StatusPill } from '../components/ui';
import { bankCountCardLabel, bankRunRowLabel, lastImportCardLabel } from '../lib/a11yLabels';
import { haptics } from '../lib/haptics';
import { relativeTime, runSummary } from '../lib/homeOverview';
import {
  bankStatusWord,
  runOutcomeLabel,
  runToneColor,
  transactionUnit,
  txnCountLabel,
} from '../lib/runOutcome';
import { useTheme } from '../theme/ThemeContext';
import { spacing } from '../theme/tokens';

interface HomeMastheadProps {
  /** The saved importer address. */
  baseUrl?: string;
}

interface RunPanelProps {
  loading: boolean;
  unavailable: boolean;
  last: RunEntry | null;
  onOpen: () => void;
}

interface BanksRowProps {
  loading: boolean;
  unavailable: boolean;
  bankCount: number;
  onOpen: () => void;
}

interface RunBodyProps {
  run: RunEntry;
}

interface BankLineProps {
  bank: RunEntry['banks'][number];
}

/**
 * Picks the visible line for the banks row.
 * @param unavailable - Whether the overview failed with nothing to show.
 * @param bankCount - The configured count.
 * @returns The line under the Banks title.
 */
function bankCountText(unavailable: boolean, bankCount: number): string {
  if (unavailable) {
    return 'Count unavailable.';
  }
  if (bankCount === 0) {
    return 'No banks yet. Add your first.';
  }
  return bankCount === 1 ? '1 bank configured' : `${String(bankCount)} banks configured`;
}

/**
 * Picks the line beside a bank in the run panel.
 *
 * Only a recorded failure is marked failed; any other outcome word the
 * importer uses (for example a skip) is shown as itself, with its count.
 * @param bank - The bank outcome.
 * @returns The line to show.
 */
function bankLineText(bank: RunEntry['banks'][number]): string {
  if (bank.status === 'failure') {
    return 'failed';
  }
  if (bank.status === 'success') {
    return txnCountLabel(bank.txns);
  }
  return `${bankStatusWord(bank.status)} ${txnCountLabel(bank.txns)}`;
}

/**
 * Builds the spoken detail for a run: one sentence per bank, including errors.
 * @param run - The run, or null.
 * @returns The detail sentences, or an empty string.
 */
function runDetail(run: RunEntry | null): string {
  return run ? run.banks.map(bankRunRowLabel).join(' ') : '';
}

/**
 * Renders the brand mark, the app name and the connection state.
 * @param props - The saved importer address.
 * @returns The masthead element.
 */
export function HomeMasthead({ baseUrl }: Readonly<HomeMastheadProps>): ReactElement {
  const theme = useTheme();

  return (
    <Entrance>
      <View style={styles.brandRow}>
        <View
          style={[
            styles.logo,
            { backgroundColor: theme.colors.primary, borderRadius: theme.radius.md },
          ]}
        >
          <Ionicons name="wallet" size={20} color={theme.colors.onPrimary} accessible={false} />
        </View>
        <Text
          accessibilityRole="header"
          style={[theme.typography.h1, styles.brandName, { color: theme.colors.text }]}
        >
          Bank Importer
        </Text>
        <StatusPill label="Connected" tone="success" />
      </View>
      {baseUrl ? (
        <Text
          numberOfLines={1}
          style={[theme.typography.small, styles.baseUrl, { color: theme.colors.textMuted }]}
        >
          {baseUrl}
        </Text>
      ) : null}
    </Entrance>
  );
}

function BankLine({ bank }: Readonly<BankLineProps>): ReactElement {
  const theme = useTheme();
  const failed = bank.status === 'failure';

  return (
    <View style={styles.bankLine}>
      <Text
        numberOfLines={1}
        style={[theme.typography.body, styles.bankName, { color: theme.colors.text }]}
      >
        {bank.name}
      </Text>
      <Text
        style={[
          theme.typography.small,
          styles.numeric,
          { color: failed ? theme.colors.danger : theme.colors.textMuted },
        ]}
      >
        {bankLineText(bank)}
      </Text>
    </View>
  );
}

function RunBody({ run }: Readonly<RunBodyProps>): ReactElement {
  const theme = useTheme();
  const failures = run.banks.filter((bank) => bank.error);

  return (
    <>
      <View style={styles.panelHead}>
        <Text style={[theme.typography.label, { color: theme.colors.textMuted }]}>Last import</Text>
        <Text style={[theme.typography.label, { color: theme.colors.textMuted }]}>
          {relativeTime(run.timestamp)}
        </Text>
      </View>
      <View style={styles.figureRow}>
        <Text style={[theme.typography.figure, { color: theme.colors.text }]}>
          {String(run.totalTransactions)}
        </Text>
        <Text
          numberOfLines={1}
          style={[theme.typography.body, styles.figureUnit, { color: theme.colors.textMuted }]}
        >
          {transactionUnit(run.totalTransactions)}
        </Text>
      </View>
      <Text
        style={[
          theme.typography.bodyMedium,
          {
            color: runToneColor(theme.colors, run.totalBanks, run.successfulBanks),
          },
        ]}
      >
        {runOutcomeLabel(run)}
      </Text>
      <View style={styles.bankLines}>
        {run.banks.map((bank, index) => (
          <BankLine key={`${bank.name}-${String(index)}`} bank={bank} />
        ))}
      </View>
      {failures.map((bank, index) => (
        <Text
          key={`err-${String(index)}`}
          style={[theme.typography.small, { color: theme.colors.danger }]}
        >
          {bank.name}: {bank.error}
        </Text>
      ))}
      <View style={styles.panelFoot}>
        <Text style={[theme.typography.small, { color: theme.colors.primary }]}>See all runs</Text>
        <Ionicons
          name="chevron-forward"
          size={16}
          color={theme.colors.primary}
          accessible={false}
        />
      </View>
    </>
  );
}

function RunPanelBody({
  loading,
  unavailable,
  last,
}: Readonly<Omit<RunPanelProps, 'onOpen'>>): ReactElement {
  const theme = useTheme();

  if (loading) {
    return (
      <>
        <Skeleton width="30%" height={12} />
        <Skeleton width="45%" height={34} />
        <Skeleton width="60%" height={14} />
        <View style={styles.bankLines}>
          <Skeleton width="100%" height={14} />
          <Skeleton width="90%" height={14} />
        </View>
      </>
    );
  }

  if (unavailable) {
    return (
      <>
        <Text style={[theme.typography.label, { color: theme.colors.textMuted }]}>Last import</Text>
        <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
          Not available right now.
        </Text>
      </>
    );
  }

  if (last) {
    return <RunBody run={last} />;
  }

  return (
    <>
      <Text style={[theme.typography.label, { color: theme.colors.textMuted }]}>Last import</Text>
      <Text style={[theme.typography.bodyMedium, { color: theme.colors.text }]}>
        No imports yet
      </Text>
      <Text style={[theme.typography.small, { color: theme.colors.textMuted }]}>
        Runs appear here after the importer scrapes your banks.
      </Text>
    </>
  );
}

/**
 * Renders the latest run as the screen's main object and opens the status tab.
 * @param props - Loading state, failure state, the run, and the open callback.
 * @returns The pressable run panel.
 */
export function RunPanel({
  loading,
  unavailable,
  last,
  onOpen,
}: Readonly<RunPanelProps>): ReactElement {
  const theme = useTheme();
  const summary = last ? runSummary(last) : null;
  const when = last ? relativeTime(last.timestamp) : null;
  // Only describe the run when the panel body actually shows it.
  const detail = last !== null && !loading && !unavailable ? runDetail(last) : '';
  const label = lastImportCardLabel({ loading, unavailable, summary, when });

  return (
    <Entrance index={1}>
      <Card padded={false} style={styles.panel}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={detail ? `${label} ${detail}` : label}
          accessibilityHint="Shows recent importer runs and per-bank results."
          onPress={onOpen}
          onPressIn={() => {
            haptics.light();
          }}
          style={({ pressed }) => [
            {
              padding: theme.spacing.lg,
              gap: theme.spacing.md,
              borderRadius: theme.radius.lg,
            },
            pressed ? { backgroundColor: theme.colors.surfaceAlt } : null,
          ]}
        >
          <RunPanelBody loading={loading} unavailable={unavailable} last={last} />
        </Pressable>
      </Card>
    </Entrance>
  );
}

/**
 * Renders one row for the configured banks and opens the banks tab.
 * @param props - Loading state, failure state, the count, and the open callback.
 * @returns The banks row.
 */
export function BanksRow({
  loading,
  unavailable,
  bankCount,
  onOpen,
}: Readonly<BanksRowProps>): ReactElement {
  return (
    <Entrance index={2}>
      <Card padded={false} style={styles.rowCard}>
        <ListRow
          icon="business"
          title="Banks"
          subtitle={loading ? 'Loading' : bankCountText(unavailable, bankCount)}
          accessibilityLabel={bankCountCardLabel({ loading, count: bankCount, unavailable })}
          accessibilityHint="Shows configured banks and bank credential settings."
          onPress={onOpen}
        />
      </Card>
    </Entrance>
  );
}

const styles = StyleSheet.create({
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  brandName: { flex: 1 },
  baseUrl: { marginTop: spacing.sm },
  logo: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  panel: { overflow: 'hidden' },
  panelHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  figureRow: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.sm },
  figureUnit: { flexShrink: 1 },
  bankLines: { gap: spacing.sm },
  bankLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  bankName: { flex: 1 },
  numeric: { fontVariant: ['tabular-nums'] },
  panelFoot: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, marginTop: spacing.xs },
  rowCard: { overflow: 'hidden' },
});
