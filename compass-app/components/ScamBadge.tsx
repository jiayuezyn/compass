import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import type { ScamRisk } from '../types';

const CONFIG: Record<ScamRisk, { bg: string; text: string; label: string }> = {
  low:    { bg: '#dcfce7', text: '#15803d', label: '✓ Safe'       },
  medium: { bg: '#fef3c7', text: '#92400e', label: '⚠ Caution'   },
  high:   { bg: '#fee2e2', text: '#991b1b', label: '✗ Scam Risk' },
};

export default function ScamBadge({ risk }: { risk: ScamRisk }) {
  const { bg, text, label } = CONFIG[risk];
  return (
    <View style={[styles.badge, { backgroundColor: bg }]}>
      <Text style={[styles.label, { color: text }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 20,
    alignSelf: 'flex-start',
  },
  label: {
    fontSize: 12,
    fontWeight: '700',
  },
});
