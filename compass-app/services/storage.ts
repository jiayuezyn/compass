import AsyncStorage from '@react-native-async-storage/async-storage';
import type { LLMConfig } from '../types';

const KEY = '@compass_config';

export async function saveConfig(config: LLMConfig): Promise<void> {
  await AsyncStorage.setItem(KEY, JSON.stringify(config));
}

export async function loadConfig(): Promise<LLMConfig | null> {
  const raw = await AsyncStorage.getItem(KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as LLMConfig;
  } catch {
    return null;
  }
}
