/**
 * One import run as a ledger block: the transaction figure, the outcome in
 * words, then a line per bank with its status word and count. A failing bank
 * carries its reason in the same block, so the error can never drift away from
 * the bank it belongs to.
 */
import type { ReactElement } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { RunEntry } from '../api/status';
import { bankRunRowLabel } from '../lib/a11yLabels';
import {
  bankStatusWord,
  runOutcomeLabel,
  runToneColor,
  transactionsLabel,
  transactionUnit,
  txnCountLabel,
} from '../lib/runOutcome';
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
 * Renders one import run as a ledger block.
 * @param props - The run entry to render.
 * @returns The run block.
 */
export function RunBlock({ entry }: Readonly<{ entry: RunEntry }>): ReactElement {
  const theme = useTheme();
  const outcome = runOutcomeLabel(entry);
  const when = formatTime(entry.timestamp);
  const figureLabel = `${transactionsLabel(entry.totalTransactions)}, ${outcome}, ${when}`;

  return (
    <View style={{ padding: theme.spacing.lg, gap: theme.spacing.md }}>
      <View
        accessible
        accessibilityLabel={figureLabel}
        style={[styles.blockHead, { gap: theme.spacing.md }]}
      >
        <View style={[styles.figureRow, { gap: theme.spacing.sm }]}>
          <Text style={[theme.typography.h2, styles.numeric, { color: theme.colors.text }]}>
            {String(entry.totalTransactions)}
          </Text>
          <Text style={[theme.typography.small, { color: theme.colors.textMuted }]}>
            {transactionUnit(entry.totalTransactions)}
          </Text>
        </View>
        <View style={styles.outcome}>
          <Text
            style={[
              theme.typography.bodyMedium,
              styles.outcomeText,
              {
                color: runToneColor(theme.colors, entry.totalBanks, entry.successfulBanks),
              },
            ]}
          >
            {outcome}
          </Text>
          <Text style={[theme.typography.label, { color: theme.colors.textMuted }]}>{when}</Text>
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
              style={{ gap: theme.spacing.xs }}
            >
              <View style={[styles.bankRow, { gap: theme.spacing.md }]}>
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
                  {bankStatusWord(bank.status)}
                </Text>
                {failed ? null : (
                  <Text
                    style={[
                      theme.typography.small,
                      styles.numeric,
                      styles.bankCount,
                      { color: theme.colors.textMuted },
                    ]}
                  >
                    {txnCountLabel(bank.txns)}
                  </Text>
                )}
              </View>
              {bank.error ? (
                <Text style={[theme.typography.small, { color: theme.colors.danger }]}>
                  {bank.error}
                </Text>
              ) : null}
            </View>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  blockHead: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
  },
  figureRow: { flexDirection: 'row', alignItems: 'baseline' },
  outcome: { flexShrink: 1, alignItems: 'flex-end' },
  outcomeText: { textAlign: 'right' },
  bankRow: { flexDirection: 'row', alignItems: 'center', minHeight: 24 },
  bankName: { flex: 1 },
  bankCount: { minWidth: 56, textAlign: 'right' },
  numeric: { fontVariant: ['tabular-nums'] },
});
