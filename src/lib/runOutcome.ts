/**
 * Shared tone and copy for an import run.
 *
 * Home and Status show the same run at two densities, so the words and the ink
 * live here rather than in either screen: one outcome sentence, one tone
 * colour, one status word per bank, one count format.
 */
import type { RunEntry } from '../api/status';
import type { ThemeColors } from '../theme/tokens';

/** The semantic tone an import run's outcome uses. */
export type RunTone = 'success' | 'danger' | 'warning' | 'neutral';

/**
 * Picks the tone for one import run.
 *
 * A run with no banks is neither a success nor a failure; without the guard,
 * `0 >= 0` reported an empty run in the success colour.
 * @param totalBanks - How many banks the run attempted.
 * @param successfulBanks - How many of them succeeded.
 * @returns The tone.
 */
export function runTone(totalBanks: number, successfulBanks: number): RunTone {
  if (totalBanks <= 0) {
    return 'neutral';
  }
  if (successfulBanks >= totalBanks) {
    return 'success';
  }
  return successfulBanks === 0 ? 'danger' : 'warning';
}

/**
 * States a run's outcome in words.
 * @param run - The run, or anything carrying its bank counts.
 * @returns A sentence such as "2 of 2 banks imported".
 */
export function runOutcomeLabel(run: Pick<RunEntry, 'totalBanks' | 'successfulBanks'>): string {
  if (run.totalBanks <= 0) {
    return 'No banks attempted';
  }
  const noun = run.totalBanks === 1 ? 'bank' : 'banks';
  return `${String(run.successfulBanks)} of ${String(run.totalBanks)} ${noun} imported`;
}

/**
 * Picks the ink for a run's outcome line.
 * @param colors - The active palette.
 * @param totalBanks - How many banks the run attempted.
 * @param successfulBanks - How many of them succeeded.
 * @returns The text colour for the run's tone.
 */
export function runToneColor(
  colors: Pick<ThemeColors, 'text' | 'textMuted' | 'warning' | 'danger'>,
  totalBanks: number,
  successfulBanks: number,
): string {
  const tone = runTone(totalBanks, successfulBanks);
  if (tone === 'danger') {
    return colors.danger;
  }
  if (tone === 'warning') {
    return colors.warning;
  }
  if (tone === 'neutral') {
    return colors.textMuted;
  }
  return colors.text;
}

/**
 * Names one bank's outcome for display.
 * @param status - The status word the importer recorded.
 * @returns A single lower-case word.
 */
export function bankStatusWord(status: string): string {
  if (status === 'success') {
    return 'imported';
  }
  if (status === 'failure') {
    return 'failed';
  }
  return status === '' ? 'unknown' : status;
}

/**
 * Formats a bank's transaction count for the compact ledger column.
 * @param txns - How many transactions the bank imported.
 * @returns "1 txn" or "12 txns".
 */
export function txnCountLabel(txns: number): string {
  return `${String(txns)} ${txns === 1 ? 'txn' : 'txns'}`;
}

/**
 * Names the unit beside a transaction figure.
 * @param count - How many transactions.
 * @returns "transaction" for one, "transactions" otherwise.
 */
export function transactionUnit(count: number): string {
  return count === 1 ? 'transaction' : 'transactions';
}

/**
 * Formats a transaction count for speech.
 * @param count - How many transactions.
 * @returns "1 transaction" or "21 transactions".
 */
export function transactionsLabel(count: number): string {
  return `${String(count)} ${transactionUnit(count)}`;
}
