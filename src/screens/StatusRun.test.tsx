/**
 * Renderer tests for the run ledger block: the outcome it states, the status
 * word per bank, and where a failure's reason appears.
 */
import { render, screen, within } from '@testing-library/react-native';

import type { RunEntry } from '../api/status';
import { ThemeProvider } from '../theme/ThemeContext';
import { RunBlock } from './StatusRun';

const FAILURE_REASON = 'The bank asked for a one-time code.';

function entry(overrides: Partial<RunEntry> = {}): RunEntry {
  return {
    timestamp: '2026-11-29T21:51:00.000Z',
    totalBanks: 2,
    successfulBanks: 1,
    failedBanks: 1,
    totalTransactions: 17,
    totalDuplicates: 0,
    totalDuration: 52_000,
    successRate: 50,
    banks: [
      { name: 'discount', status: 'success', txns: 17 },
      { name: 'hapoalim', status: 'failure', txns: 0, error: FAILURE_REASON },
    ],
    ...overrides,
  };
}

async function renderBlock(run: RunEntry): Promise<void> {
  await render(
    <ThemeProvider>
      <RunBlock entry={run} />
    </ThemeProvider>,
  );
}

describe('RunBlock', () => {
  it('states the outcome and the transaction figure', async () => {
    await renderBlock(entry());

    expect(screen.getByText('1 of 2 banks imported')).toBeTruthy();
    expect(screen.getByText('17')).toBeTruthy();
  });

  it('renders the failure reason inside the failing bank row', async () => {
    await renderBlock(entry());
    const row = screen.getByLabelText(/^hapoalim: import failed/);

    expect(within(row).getByText(FAILURE_REASON)).toBeTruthy();
  });

  it('does not mark a bank the importer skipped as failed', async () => {
    await renderBlock(
      entry({
        banks: [
          { name: 'discount', status: 'success', txns: 3 },
          { name: 'hapoalim', status: 'skipped', txns: 0 },
        ],
        totalTransactions: 3,
      }),
    );

    expect(screen.getByText('skipped')).toBeTruthy();
    expect(screen.queryByText('failed')).toBeNull();
  });

  it('describes an empty run without calling it a success', async () => {
    await renderBlock(
      entry({ banks: [], totalBanks: 0, successfulBanks: 0, failedBanks: 0, totalTransactions: 0 }),
    );

    expect(screen.getByText('No banks attempted')).toBeTruthy();
  });
});
