import React, { useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, ScrollView,
  StyleSheet, Alert, KeyboardAvoidingView, Platform,
} from 'react-native';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAppStore } from '../store/useAppStore';
import { saveConfig } from '../services/storage';

export default function SettingsScreen() {
  const { config, setConfig } = useAppStore();
  const [endpoint, setEndpoint] = useState(config.endpoint);
  const [apiKey, setApiKey] = useState(config.apiKey);
  const [model, setModel] = useState(config.model);
  const [backendUrl, setBackendUrl] = useState(config.backendUrl);
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (!endpoint.trim()) { Alert.alert('Required', 'LLM endpoint is required.'); return; }
    if (!apiKey.trim())   { Alert.alert('Required', 'API key is required.'); return; }
    if (!model.trim())    { Alert.alert('Required', 'Model name is required.'); return; }
    setSaving(true);
    const cfg = {
      endpoint: endpoint.trim(),
      apiKey: apiKey.trim(),
      model: model.trim(),
      backendUrl: backendUrl.trim() || 'http://10.0.2.2:8000',
    };
    setConfig(cfg);
    await saveConfig(cfg);
    setSaving(false);
    Alert.alert('Saved', 'Settings saved!', [{ text: 'OK', onPress: () => router.back() }]);
  };

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} style={styles.closeBtn}>
          <Ionicons name="close" size={22} color="#fff" />
        </TouchableOpacity>
        <Text style={styles.title}>Settings</Text>
        <View style={{ width: 36 }} />
      </View>

      <ScrollView contentContainerStyle={styles.form} keyboardShouldPersistTaps="handled">

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>LLM Configuration</Text>
          <Text style={styles.hint}>
            Compass uses your own LLM to extract listings and score them against your preferences.
          </Text>
        </View>

        <Label>API Endpoint</Label>
        <TextInput
          style={styles.input}
          placeholder="https://your-llm-host/v1"
          placeholderTextColor="#a8a29e"
          autoCapitalize="none"
          autoCorrect={false}
          value={endpoint}
          onChangeText={setEndpoint}
        />

        <Label>API Key</Label>
        <View style={styles.keyRow}>
          <TextInput
            style={[styles.input, { flex: 1 }]}
            placeholder="sk-..."
            placeholderTextColor="#a8a29e"
            secureTextEntry={!showKey}
            autoCapitalize="none"
            autoCorrect={false}
            value={apiKey}
            onChangeText={setApiKey}
          />
          <TouchableOpacity style={styles.eyeBtn} onPress={() => setShowKey(!showKey)}>
            <Ionicons name={showKey ? 'eye-off-outline' : 'eye-outline'} size={20} color="#64748b" />
          </TouchableOpacity>
        </View>

        <Label>Model Name</Label>
        <TextInput
          style={styles.input}
          placeholder="e.g. claude-sonnet-5, gpt-4o"
          placeholderTextColor="#a8a29e"
          autoCapitalize="none"
          autoCorrect={false}
          value={model}
          onChangeText={setModel}
        />

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Backend Server</Text>
          <Text style={styles.hint}>
            The Compass backend runs on your machine or VPS. Default 10.0.2.2:8000 is Android emulator → localhost.
          </Text>
        </View>

        <Label>Backend URL</Label>
        <TextInput
          style={styles.input}
          placeholder="http://10.0.2.2:8000"
          placeholderTextColor="#a8a29e"
          autoCapitalize="none"
          autoCorrect={false}
          value={backendUrl}
          onChangeText={setBackendUrl}
        />
        <Text style={styles.hint2}>
          Real device on same Wi-Fi: use your Mac's local IP (e.g. http://192.168.1.x:8000)
        </Text>

        <TouchableOpacity
          style={[styles.saveBtn, saving && styles.saveBtnDisabled]}
          onPress={save}
          disabled={saving}
        >
          <Text style={styles.saveBtnTxt}>{saving ? 'Saving...' : '💾  Save Settings'}</Text>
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
    paddingBottom: 16,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  closeBtn: { padding: 4 },
  title: { fontSize: 18, fontWeight: '800', color: '#fff' },
  form: { padding: 20 },
  section: { marginBottom: 4, marginTop: 8 },
  sectionTitle: { fontSize: 16, fontWeight: '700', color: '#1c1917', marginBottom: 4 },
  hint: { fontSize: 13, color: '#64748b', lineHeight: 20 },
  hint2: { fontSize: 12, color: '#94a3b8', marginTop: 4, marginBottom: 8 },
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
  keyRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  eyeBtn: {
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#e2e8f0',
    borderRadius: 12,
    padding: 12,
  },
  saveBtn: {
    marginTop: 32,
    backgroundColor: '#0f766e',
    paddingVertical: 16,
    borderRadius: 16,
    alignItems: 'center',
    elevation: 4,
  },
  saveBtnDisabled: { backgroundColor: '#94a3b8' },
  saveBtnTxt: { fontSize: 16, fontWeight: '800', color: '#fff' },
});
