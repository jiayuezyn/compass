import React, { useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, ScrollView,
  StyleSheet, KeyboardAvoidingView, Platform, Alert,
} from 'react-native';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAppStore } from '../store/useAppStore';
import { searchRooms } from '../services/api';
import type { TransportMode } from '../types';

const MODES: TransportMode[] = ['MRT', 'LRT', 'BRT'];

export default function SearchScreen() {
  const { config, search, setSearch, setResult, setLoading, setError } = useAppStore();
  const [paxText, setPaxText] = useState(String(search.pax));

  const toggleMode = (m: TransportMode) => {
    const cur = search.transportModes;
    setSearch({
      transportModes: cur.includes(m) ? cur.filter((x) => x !== m) : [...cur, m],
    });
  };

  const onSearch = async () => {
    if (!search.destination.trim()) { Alert.alert('Missing', 'Please enter your destination.'); return; }
    if (!config.endpoint || !config.apiKey || !config.model) {
      Alert.alert('Not configured', 'Please set your LLM endpoint in Settings first.', [
        { text: 'Go to Settings', onPress: () => router.push('/settings') },
      ]);
      return;
    }
    if (search.transportModes.length === 0) { Alert.alert('Missing', 'Select at least one transport mode.'); return; }

    setLoading(true);
    setError(null);
    try {
      const result = await searchRooms(config, search);
      setResult(result);
      router.push('/results');
    } catch (e: any) {
      setError(e.message || 'Search failed');
      Alert.alert('Search failed', e.message || 'Could not connect to the backend server.');
    } finally {
      setLoading(false);
    }
  };

  const loading = useAppStore((s) => s.loading);

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {/* Header */}
      <View style={styles.header}>
        <View>
          <Text style={styles.appName}>🧭 Compass</Text>
          <Text style={styles.tagline}>Find your room, skip the chaos</Text>
        </View>
        <TouchableOpacity onPress={() => router.push('/settings')} style={styles.settingsBtn}>
          <Ionicons name="settings-outline" size={22} color="#fff" />
        </TouchableOpacity>
      </View>

      <ScrollView contentContainerStyle={styles.form} keyboardShouldPersistTaps="handled">

        {/* Destination */}
        <Label>Where do you work / go daily?</Label>
        <TextInput
          style={styles.input}
          placeholder="e.g. KLCC, Menara TM, One Utama..."
          placeholderTextColor="#a8a29e"
          value={search.destination}
          onChangeText={(t) => setSearch({ destination: t })}
        />

        {/* Transport */}
        <Label>Public transport (rail only)</Label>
        <View style={styles.modes}>
          {MODES.map((m) => (
            <TouchableOpacity
              key={m}
              style={[styles.modeBtn, search.transportModes.includes(m) && styles.modeBtnActive]}
              onPress={() => toggleMode(m)}
            >
              <Text style={[styles.modeTxt, search.transportModes.includes(m) && styles.modeTxtActive]}>
                {m}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {/* Budget */}
        <Label>Monthly budget (RM)</Label>
        <View style={styles.row}>
          <TextInput
            style={[styles.input, styles.half]}
            placeholder="Min (e.g. 500)"
            placeholderTextColor="#a8a29e"
            keyboardType="numeric"
            value={String(search.budgetMin)}
            onChangeText={(t) => setSearch({ budgetMin: Number(t) || 0 })}
          />
          <Text style={styles.dash}>–</Text>
          <TextInput
            style={[styles.input, styles.half]}
            placeholder="Max (e.g. 1500)"
            placeholderTextColor="#a8a29e"
            keyboardType="numeric"
            value={String(search.budgetMax)}
            onChangeText={(t) => setSearch({ budgetMax: Number(t) || 0 })}
          />
        </View>

        {/* Pax */}
        <Label>Number of people</Label>
        <View style={styles.paxRow}>
          <TouchableOpacity
            style={styles.paxBtn}
            onPress={() => { const v = Math.max(1, search.pax - 1); setSearch({ pax: v }); setPaxText(String(v)); }}
          >
            <Text style={styles.paxBtnTxt}>−</Text>
          </TouchableOpacity>
          <TextInput
            style={styles.paxInput}
            keyboardType="numeric"
            value={paxText}
            onChangeText={(t) => { setPaxText(t); setSearch({ pax: Number(t) || 1 }); }}
          />
          <TouchableOpacity
            style={styles.paxBtn}
            onPress={() => { const v = search.pax + 1; setSearch({ pax: v }); setPaxText(String(v)); }}
          >
            <Text style={styles.paxBtnTxt}>+</Text>
          </TouchableOpacity>
        </View>

        {/* Preferences */}
        <Label>Any preferences? (free text)</Label>
        <TextInput
          style={[styles.input, styles.multiline]}
          placeholder="e.g. don't want shared bathroom, prefer metered electricity, want a window, no smokers..."
          placeholderTextColor="#a8a29e"
          multiline
          numberOfLines={4}
          textAlignVertical="top"
          value={search.preferences}
          onChangeText={(t) => setSearch({ preferences: t })}
        />

        {/* Search button */}
        <TouchableOpacity
          style={[styles.searchBtn, loading && styles.searchBtnDisabled]}
          onPress={onSearch}
          disabled={loading}
          activeOpacity={0.8}
        >
          {loading
            ? <Text style={styles.searchBtnTxt}>Searching... ⏳</Text>
            : <Text style={styles.searchBtnTxt}>🔍  Find Rooms</Text>
          }
        </TouchableOpacity>

      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return <Text style={styles.label}>{children}</Text>;
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#f8fafc' },
  header: {
    backgroundColor: '#0f766e',
    paddingTop: 56,
    paddingBottom: 24,
    paddingHorizontal: 20,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-end',
    borderBottomLeftRadius: 24,
    borderBottomRightRadius: 24,
  },
  appName: { fontSize: 26, fontWeight: '800', color: '#fff' },
  tagline: { fontSize: 13, color: '#99f6e4', marginTop: 2 },
  settingsBtn: {
    backgroundColor: 'rgba(255,255,255,0.15)',
    padding: 10,
    borderRadius: 12,
  },
  form: { padding: 20 },
  label: { fontSize: 14, fontWeight: '600', color: '#374151', marginBottom: 8, marginTop: 16 },
  input: {
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#e2e8f0',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15,
    color: '#1c1917',
  },
  multiline: { minHeight: 96, paddingTop: 12 },
  half: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dash: { fontSize: 18, color: '#94a3b8', paddingHorizontal: 4 },
  modes: { flexDirection: 'row', gap: 10 },
  modeBtn: {
    flex: 1, paddingVertical: 12, borderRadius: 12,
    backgroundColor: '#f1f5f9', alignItems: 'center',
    borderWidth: 2, borderColor: 'transparent',
  },
  modeBtnActive: { backgroundColor: '#ccfbf1', borderColor: '#0d9488' },
  modeTxt: { fontSize: 14, fontWeight: '600', color: '#64748b' },
  modeTxtActive: { color: '#0f766e' },
  paxRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  paxBtn: {
    width: 44, height: 44, borderRadius: 12,
    backgroundColor: '#0f766e', justifyContent: 'center', alignItems: 'center',
  },
  paxBtnTxt: { fontSize: 24, color: '#fff', fontWeight: '300', lineHeight: 28 },
  paxInput: {
    flex: 1, textAlign: 'center', fontSize: 20, fontWeight: '700', color: '#1c1917',
    backgroundColor: '#fff', borderWidth: 1, borderColor: '#e2e8f0',
    borderRadius: 12, paddingVertical: 10,
  },
  searchBtn: {
    marginTop: 28, backgroundColor: '#0f766e',
    paddingVertical: 16, borderRadius: 16, alignItems: 'center',
    elevation: 4, shadowColor: '#0f766e', shadowOpacity: 0.4, shadowRadius: 8, shadowOffset: { width: 0, height: 4 },
  },
  searchBtnDisabled: { backgroundColor: '#94a3b8' },
  searchBtnTxt: { fontSize: 17, fontWeight: '800', color: '#fff', letterSpacing: 0.3 },
});
