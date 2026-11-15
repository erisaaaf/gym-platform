import { createApiClient } from '@gym/api-client';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View, useColorScheme } from 'react-native';
import { appConfig } from './config';

type Status = 'checking' | 'ok' | 'degraded' | 'unreachable';

const api = createApiClient({ baseUrl: appConfig.apiUrl, timeoutMs: 5_000 });

/**
 * Phase 1 foundation screen: proves the app builds and can reach the real API.
 * Replaced by the member experience in Phase 9.
 */
export default function App() {
  const dark = useColorScheme() === 'dark';
  const [status, setStatus] = useState<Status>('checking');

  // Bumping this value re-runs the effect below ("Check again").
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    // State is only set asynchronously, and ignored if the screen has unmounted.
    api.health
      .readiness()
      .then((result) => {
        if (!cancelled) setStatus(result.status === 'ok' ? 'ok' : 'degraded');
      })
      .catch(() => {
        if (!cancelled) setStatus('unreachable');
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const check = () => {
    setStatus('checking');
    setAttempt((n) => n + 1);
  };

  const label = {
    checking: 'Checking connection',
    ok: 'Connected to the API',
    degraded: 'API reachable, database unavailable',
    unreachable: 'Cannot reach the API',
  }[status];

  const fg = dark ? '#f2f3f5' : '#16181d';

  return (
    <View style={[styles.container, { backgroundColor: dark ? '#111317' : '#f7f7f8' }]}>
      <Text style={[styles.title, { color: fg }]} accessibilityRole="header">
        Gym Member App
      </Text>
      {status === 'checking' ? (
        <ActivityIndicator accessibilityLabel="Checking connection" />
      ) : (
        <Text
          style={[styles.status, { color: status === 'ok' ? '#157f3b' : '#b42318' }]}
          accessibilityLiveRegion="polite"
        >
          {label}
        </Text>
      )}
      <Pressable
        onPress={() => void check()}
        accessibilityRole="button"
        style={({ pressed }) => [styles.button, { opacity: pressed ? 0.7 : 1 }]}
      >
        <Text style={styles.buttonText}>Check again</Text>
      </Pressable>
      <StatusBar style="auto" />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 16 },
  title: { fontSize: 24, fontWeight: '700' },
  status: { fontSize: 16, fontWeight: '600', textAlign: 'center' },
  button: {
    minHeight: 44,
    paddingHorizontal: 20,
    justifyContent: 'center',
    borderRadius: 10,
    backgroundColor: '#2f5bea',
  },
  buttonText: { color: '#ffffff', fontSize: 16, fontWeight: '600' },
});
