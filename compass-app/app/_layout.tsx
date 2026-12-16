import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { loadConfig } from '../services/storage';
import { useAppStore } from '../store/useAppStore';

export default function RootLayout() {
  const setConfig = useAppStore((s) => s.setConfig);

  useEffect(() => {
    loadConfig().then((cfg) => { if (cfg) setConfig(cfg); });
  }, []);

  return (
    <>
      <StatusBar style="light" />
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="index" />
        <Stack.Screen name="results" />
        <Stack.Screen name="listing/[id]" options={{ presentation: 'modal' }} />
        <Stack.Screen name="settings" options={{ presentation: 'modal' }} />
      </Stack>
    </>
  );
}
