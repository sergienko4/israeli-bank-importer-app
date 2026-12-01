/**
 * One import run as a ledger block: the transaction figure, the outcome in
 * words, then a line per bank with its status word and count.
 */
import type { ReactElement } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { RunEntry } from '../api/status';
import { bankRunRowLabel, runPillLabel } from '../lib/a11yLabels';
import { type RunTone, runTone } from '../lib/runOutcome';
import type { Theme } from '../theme/ThemeContext';
import { useTheme } from '../theme/ThemeContext';

/**
 * Formats an ISO timestamp for display, falling back to the raw value.
 * @param iso - The ISO timestamp.
 * @returns A locale date-time string.
 */
function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  // Seconds are noise in a ledger and cost a third of the line's width.
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/**
 * Maps a recorded bank status to the word shown beside the bank.
 * @param status - The status word the importer recorded.
 * @returns The word a reader sees.
 */
function bankWord(status: string): string {
  if (status === 'success') {
    return 'imported';
  }
  if (status === 'failure') {
    return 'failed';
  }
  return status;
}

/**
 * Picks the ink for a run's outcome line.
 * @param theme - The active theme.
 * @param tone - The run's semantic tone.
 * @returns The text colour.
 */
function outcomeColor(theme: Theme, tone: RunTone): string {
  if (tone === 'danger') {
    return theme.colors.danger;
  }
  if (tone === 'warning') {
    return theme.colors.warning;
  }
  if (tone === 'neutral') {
    return theme.colors.textMuted;
  }
  return theme.colors.text;
}

/**
 * Renders one import run as a ledger block: the transaction figure, the outcome
 * in words, then one line per bank with its status word and count.
 * @param props - The run entry to render.
 * @returns The run block.
 */
export function RunBlock({ entry }: Readonly<{ entry: RunEntry }>): ReactElement {
  const theme = useTheme();
  const tone = runTone(entry.totalBanks, entry.successfulBanks);
  const failures = entry.banks.filter((bank) => bank.error);

  return (
    <View style={{ padding: theme.spacing.lg, gap: theme.spacing.md }}>
      <View style={styles.blockHead}>
        <View style={styles.figureRow}>
          <Text style={[theme.typography.h2, styles.numeric, { color: theme.colors.text }]}>
            {String(entry.totalTransactions)}
          </Text>
          <Text style={[theme.typography.small, { color: theme.colors.textMuted }]}>
            transactions
          </Text>
        </View>
        <View style={styles.outcome}>
          <Text
            style={[
              theme.typography.bodyMedium,
              styles.outcomeText,
              { color: outcomeColor(theme, tone) },
            ]}
          >
            {runPillLabel(entry)}
          </Text>
          <Text style={[theme.typography.label, { color: theme.colors.textMuted }]}>
            {formatTime(entry.timestamp)}
          </Text>
        </View>
      </View>
      <View style={{ gap: theme.spacing.sm }}>
        {entry.banks.map((bank, index) => {
          const failed = bank.status === 'failure';
          return (
            <View
              key={`${bank.name}-${String(index)}`}
              accessible
              accessibilityLabel={bankRunRowLabel(bank)}
              style={[styles.bankRow, { gap: theme.spacing.md }]}
            >
              <Text
                numberOfLines={1}
                style={[theme.typography.body, styles.bankName, { color: theme.colors.text }]}
              >
                {bank.name}
              </Text>
              <Text
                style={[
                  theme.typography.small,
                  { color: failed ? theme.colors.danger : theme.colors.textMuted },
                ]}
              >
                {bankWord(bank.status)}
              </Text>
              <Text
                style={[
                  theme.typography.small,
                  styles.numeric,
                  styles.bankCount,
                  { color: theme.colors.textMuted },
                ]}
              >
                {`${String(bank.txns)} txns`}
              </Text>
            </View>
          );
        })}
      </View>
      {failures.map((bank, index) => (
        <Text
          key={`err-${String(index)}`}
          style={[theme.typography.small, styles.errorLine, { color: theme.colors.danger }]}
        >
          {bank.name}: {bank.error}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  blockHead: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
  },
  figureRow: { flexDirection: 'row', alignItems: 'baseline', gap: 6 },
  outcome: { flexShrink: 1, alignItems: 'flex-end' },
  outcomeText: { textAlign: 'right' },
  bankRow: { flexDirection: 'row', alignItems: 'center', minHeight: 24 },
  bankName: { flex: 1 },
  bankCount: { minWidth: 56, textAlign: 'right' },
  numeric: { fontVariant: ['tabular-nums'] },
  errorLine: { marginTop: 2 },
});
