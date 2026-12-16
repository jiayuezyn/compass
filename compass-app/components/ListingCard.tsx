import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Image } from 'react-native';
import type { Listing } from '../types';
import ScamBadge from './ScamBadge';

interface Props {
  listing: Listing;
  onPress: () => void;
}

export default function ListingCard({ listing, onPress }: Props) {
  const transitText = listing.transit?.accessible
    ? `${Math.round(listing.transit.total_min)} min • ${listing.transit.station_type}`
    : 'No rail nearby';

  const matchPct = Math.round(listing.match_score * 100);

  return (
    <TouchableOpacity style={styles.card} onPress={onPress} activeOpacity={0.85}>
      {listing.images[0] ? (
        <Image source={{ uri: listing.images[0] }} style={styles.img} resizeMode="cover" />
      ) : (
        <View style={[styles.img, styles.noImg]}>
          <Text style={styles.noImgText}>🏠</Text>
        </View>
      )}

      <View style={styles.body}>
        <View style={styles.row}>
          <Text style={styles.price}>RM {listing.price.toLocaleString()}/mo</Text>
          <ScamBadge risk={listing.scam_risk} />
        </View>

        <Text style={styles.title} numberOfLines={2}>{listing.title}</Text>
        <Text style={styles.area}>{listing.area || listing.address}</Text>

        <View style={styles.pills}>
          <Pill icon="🚇" text={transitText} />
          <Pill icon="🎯" text={`${matchPct}% match`} accent />
          <Pill icon="🛏" text={listing.room_type} />
        </View>
      </View>
    </TouchableOpacity>
  );
}

function Pill({ icon, text, accent }: { icon: string; text: string; accent?: boolean }) {
  return (
    <View style={[styles.pill, accent && styles.pillAccent]}>
      <Text style={[styles.pillText, accent && styles.pillTextAccent]}>{icon} {text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#fff',
    borderRadius: 16,
    marginHorizontal: 12,
    marginBottom: 12,
    overflow: 'hidden',
    elevation: 3,
    shadowColor: '#000',
    shadowOpacity: 0.10,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
  img: { width: '100%', height: 160 },
  noImg: {
    backgroundColor: '#e8f4f0',
    justifyContent: 'center',
    alignItems: 'center',
  },
  noImgText: { fontSize: 48 },
  body: { padding: 14 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 },
  price: { fontSize: 20, fontWeight: '800', color: '#0f766e' },
  title: { fontSize: 15, fontWeight: '600', color: '#1c1917', marginBottom: 4 },
  area: { fontSize: 13, color: '#78716c', marginBottom: 10 },
  pills: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  pill: {
    backgroundColor: '#f1f5f9',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 20,
  },
  pillAccent: { backgroundColor: '#d1fae5' },
  pillText: { fontSize: 12, color: '#475569', fontWeight: '500' },
  pillTextAccent: { color: '#065f46', fontWeight: '600' },
});
