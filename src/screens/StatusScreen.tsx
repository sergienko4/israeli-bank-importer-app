/**
 * Import status screen: shows recent import runs (per-bank outcome + counts)
 * from the importer's redacted audit log, newest first, with pull-to-refresh.
 */
import { Ionicons } from '@expo/vector-icons';
import { type ReactElement, useRef, useState } from 'react';
import { Pressable, RefreshControl, StyleSheet, View } from 'react-native';

import { getStatus } from '../api/importerClient';
import type { RunEntry } from '../api/status';
import { useAuth } from '../auth/AuthContext';
import {
  AppHeader,
  Banner,
  Card,
  Divider,
  EmptyState,
  Entrance,
  ErrorView,
  Screen,
  SkeletonList,
} from '../components/ui';
import { failureMessage, reportedOrFallback } from '../lib/errorMessages';
import { useTheme } from '../theme/ThemeContext';
import { spacing } from '../theme/tokens';
import { useStatusData } from './statusData';
import { RunBlock } from './StatusRun';

const UNREACHABLE = failureMessage('unreachable').text;

/**
 * Header action that refreshes without requiring a pull gesture.
 * @param props - The busy flag and refresh callback.
 * @returns The refresh button.
 */
function RefreshButton({
  busy,
  onPress,
}: Readonly<{ busy: boolean; onPress: () => void }>): ReactElement {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Refresh import runs"
      accessibilityState={{ disabled: busy, busy }}
      disabled={busy}
      hitSlop={8}
      onPress={onPress}
      style={({ pressed }) => [
        styles.refresh,
        pressed && !busy
          ? { backgroundColor: theme.colors.surfaceAlt, borderRadius: theme.radius.sm }
          : null,
      ]}
    >
      <Ionicons
        name="refresh"
        size={20}
        color={busy ? theme.colors.textSubtle : theme.colors.primary}
        accessible={false}
      />
    </Pressable>
  );
}

/**
 * Renders the status screen's header with its refresh action.
 * @param props - Back, busy, and refresh wiring.
 * @returns The header.
 */
function StatusHeader({
  onBack,
  refreshing,
  onRefresh,
}: Readonly<{ onBack?: () => void; refreshing: boolean; onRefresh: () => void }>): ReactElement {
  return (
    <AppHeader
      title="Import status"
      subtitle="Recent runs"
      onBack={onBack}
      right={<RefreshButton busy={refreshing} onPress={onRefresh} />}
    />
  );
}

/**
 * Renders the run history, or an explanation of why it is empty.
 * @param props - The runs, newest first.
 * @returns The list, or the empty state when there is nothing to show.
 */
function RunList({
  runs,
  onRefresh,
}: Readonly<{ runs: readonly RunEntry[]; onRefresh: () => void }>): ReactElement {
  if (runs.length === 0) {
    return (
      <EmptyState
        icon="pulse-outline"
        title="No runs yet"
        message="Runs appear here after the importer scrapes your banks."
        actionLabel="Refresh"
        onAction={onRefresh}
      />
    );
  }
  return (
    <Card padded={false} style={styles.ledger}>
      {runs.map((entry, index) => (
        <View key={`run-${String(index)}`}>
          <Entrance index={index}>
            <RunBlock entry={entry} />
          </Entrance>
          {index < runs.length - 1 ? <Divider /> : null}
        </View>
      ))}
    </Card>
  );
}

interface Props {
  onBack?: () => void;
}

/**
 * Renders the import status screen.
 * @param props - Callback to return to the home screen.
 * @returns The status screen element.
 */
export function StatusScreen({ onBack }: Readonly<Props>): ReactElement {
  const theme = useTheme();
  const { connection } = useAuth();
  const { runs, error, loading, setRuns, setError, reload } = useStatusData(connection);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const inFlight = useRef(false);

  const onRefresh = async (): Promise<void> => {
    // A ref, not the refreshing state: two taps in one frame both read the state
    // from the render they came from, so only a ref stops the second request.
    if (!connection || inFlight.current) {
      return;
    }
    inFlight.current = true;
    setRefreshing(true);
    setRefreshError(null);
    try {
      setRuns(await getStatus(connection));
      setError(null);
      setRefreshError(null);
    } catch (e) {
      setRefreshError(reportedOrFallback(e instanceof Error ? e.message : undefined, UNREACHABLE));
    } finally {
      inFlight.current = false;
      setRefreshing(false);
    }
  };

  if (loading) {
    return (
      <Screen header={<AppHeader title="Import status" onBack={onBack} />}>
        <SkeletonList count={3} />
      </Screen>
    );
  }
  if (error) {
    return (
      <Screen scroll={false} header={<AppHeader title="Import status" onBack={onBack} />}>
        <ErrorView message={error} onRetry={reload} />
      </Screen>
    );
  }

  const ordered = [...runs].reverse();

  return (
    <Screen
      header={
        <StatusHeader
          onBack={onBack}
          refreshing={refreshing}
          onRefresh={() => {
            void onRefresh();
          }}
        />
      }
      contentStyle={styles.list}
      notice={
        refreshError === null ? undefined : (
          <Banner
            messages={[refreshError]}
            action={{
              label: 'Try again',
              onPress: () => {
                void onRefresh();
              },
            }}
          />
        )
      }
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            void onRefresh();
          }}
          tintColor={theme.colors.primary}
          colors={[theme.colors.primary]}
        />
      }
    >
      <RunList
        runs={ordered}
        onRefresh={() => {
          void onRefresh();
        }}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  list: { gap: spacing.md },
  ledger: { overflow: 'hidden' },
  refresh: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center' },
});
