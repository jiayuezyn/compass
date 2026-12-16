import React from 'react';
import {
  View, Text, ScrollView, TouchableOpacity, Linking,
  StyleSheet, Image, Alert, SafeAreaView,
} from 'react-native';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAppStore } from '../../store/useAppStore';
import ScamBadge from '../../components/ScamBadge';

export default function ListingDetail() {
  const listing = useAppStore((s) => s.selectedListing);

  if (!listing) {
    return (
      <SafeAreaView style={styles.empty}>
        <Text style={styles.emptyTxt}>Listing not found.</Text>
        <TouchableOpacity onPress={() => router.back()}>
          <Text style={styles.back}>← Back</Text>
        </TouchableOpacity>
      </SafeAreaView>
    );
  }

  const openWhatsApp = () => {
    const num = listing.contact_whatsapp || listing.contact_phone;
    if (!num) { Alert.alert('No contact', 'No WhatsApp number available.'); return; }
    const clean = num.replace(/\D/g, '');
    const msg = encodeURIComponent(
      `Hi, I saw your room listing "${listing.title}" (${listing.address}). Is it still available?`
    );
    Linking.openURL(`https://wa.me/${clean}?text=${msg}`);
  };

  const openListing = () => {
    if (!listing.url) { Alert.alert('No link'); return; }
    Linking.openURL(listing.url);
  };

  const transitText = listing.transit?.accessible
    ? `🚶 ${Math.round(listing.transit.walk_to_station_min)}min walk → ${listing.transit.station_type} (${listing.transit.origin_station}) → 🚇 ${Math.round(listing.transit.transit_min)}min → 🚶 ${Math.round(listing.transit.walk_from_station_min)}min walk`
    : 'No MRT/LRT/BRT station nearby';

  const matchPct = Math.round(listing.match_score * 100);

  return (
    <View style={styles.root}>
      {/* Sticky header */}
      <View style={styles.stickyHeader}>
        <TouchableOpacity onPress={() => router.back()} style={styles.closeBtn}>
          <Ionicons name="close" size={22} color="#1c1917" />
        </TouchableOpacity>
        <Text style={styles.headerTitle} numberOfLines={1}>{listing.title}</Text>
      </View>

      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.content}>

        {/* Image */}
        {listing.images[0] ? (
          <Image source={{ uri: listing.images[0] }} style={styles.hero} resizeMode="cover" />
        ) : (
          <View style={[styles.hero, styles.noImg]}>
            <Text style={styles.noImgIcon}>🏠</Text>
            <Text style={styles.noImgTxt}>No photo available</Text>
          </View>
        )}

        <View style={styles.body}>
          {/* Price + scam */}
          <View style={styles.priceRow}>
            <Text style={styles.price}>RM {listing.price.toLocaleString()}/mo</Text>
            <ScamBadge risk={listing.scam_risk} />
          </View>

          <Text style={styles.title}>{listing.title}</Text>
          <Text style={styles.area}>{listing.address}</Text>
          <Text style={styles.source}>via {listing.source_site}</Text>

          <Divider />

          {/* Scam warnings */}
          {listing.scam_risk !== 'low' && listing.scam_reasons.length > 0 && (
            <View style={[styles.warnBox, { backgroundColor: listing.scam_risk === 'high' ? '#fee2e2' : '#fef3c7' }]}>
              <Text style={[styles.warnTitle, { color: listing.scam_risk === 'high' ? '#991b1b' : '#92400e' }]}>
                {listing.scam_risk === 'high' ? '🚨 Scam warning' : '⚠️ Proceed with caution'}
              </Text>
              {listing.scam_reasons.map((r, i) => (
                <Text key={i} style={[styles.warnItem, { color: listing.scam_risk === 'high' ? '#b91c1c' : '#78350f' }]}>
                  • {r}
                </Text>
              ))}
            </View>
          )}

          {/* Match score */}
          <View style={styles.matchBox}>
            <Text style={styles.matchTitle}>🎯 Match score: {matchPct}%</Text>
            {listing.match_reasons.map((r, i) => (
              <Text key={i} style={styles.matchItem}>✓ {r}</Text>
            ))}
          </View>

          <Divider />

          {/* Transit */}
          <SectionTitle>🚇 Getting there</SectionTitle>
          <View style={styles.transitBox}>
            <Text style={styles.transitLine}>{transitText}</Text>
            {listing.transit?.accessible && (
              <Text style={styles.totalTime}>Total: ~{Math.round(listing.transit.total_min)} min</Text>
            )}
          </View>

          <Divider />

          {/* Room details */}
          <SectionTitle>🛏 Room details</SectionTitle>
          <InfoRow icon="🏷" label="Type" value={listing.room_type} />
          <InfoRow icon="💰" label="Price" value={`RM ${listing.price.toLocaleString()}/mo`} />
          {listing.amenities.length > 0 && (
            <View style={styles.amenitiesWrap}>
              {listing.amenities.map((a, i) => (
                <View key={i} style={styles.tag}><Text style={styles.tagTxt}>{a}</Text></View>
              ))}
            </View>
          )}

          {listing.description.length > 0 && (
            <>
              <Divider />
              <SectionTitle>📝 Description</SectionTitle>
              <Text style={styles.desc}>{listing.description}</Text>
            </>
          )}

          <Divider />

          {/* Anti-scam tips */}
          <View style={styles.tipsBox}>
            <Text style={styles.tipsTitle}>💡 Anti-scam tips</Text>
            <Text style={styles.tipItem}>• Always view the room in person before paying anything</Text>
            <Text style={styles.tipItem}>• Never pay a "booking fee" before viewing</Text>
            <Text style={styles.tipItem}>• Confirm the owner's identity with a signed tenancy agreement</Text>
            <Text style={styles.tipItem}>• Be suspicious of prices significantly below market rate</Text>
          </View>
        </View>
      </ScrollView>

      {/* Bottom CTA */}
      <View style={styles.cta}>
        <TouchableOpacity style={styles.waBtn} onPress={openWhatsApp}>
          <Text style={styles.waBtnTxt}>💬  WhatsApp Agent</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.linkBtn} onPress={openListing}>
          <Ionicons name="open-outline" size={20} color="#0f766e" />
        </TouchableOpacity>
      </View>
    </View>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <Text style={styles.sectionTitle}>{children}</Text>;
}

function Divider() {
  return <View style={styles.divider} />;
}

function InfoRow({ icon, label, value }: { icon: string; label: string; value: string }) {
  return (
    <View style={styles.infoRow}>
      <Text style={styles.infoIcon}>{icon}</Text>
      <Text style={styles.infoLabel}>{label}</Text>
      <Text style={styles.infoValue}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#f8fafc' },
  stickyHeader: {
    backgroundColor: '#fff',
    paddingTop: 56,
    paddingBottom: 14,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: '#f1f5f9',
    elevation: 2,
  },
  closeBtn: { padding: 4, marginRight: 10 },
  headerTitle: { flex: 1, fontSize: 16, fontWeight: '700', color: '#1c1917' },
  content: { paddingBottom: 100 },
  hero: { width: '100%', height: 220 },
  noImg: { backgroundColor: '#e8f4f0', justifyContent: 'center', alignItems: 'center' },
  noImgIcon: { fontSize: 48 },
  noImgTxt: { color: '#6b7280', marginTop: 8 },
  body: { padding: 18 },
  priceRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  price: { fontSize: 24, fontWeight: '800', color: '#0f766e' },
  title: { fontSize: 18, fontWeight: '700', color: '#1c1917', marginBottom: 6 },
  area: { fontSize: 14, color: '#6b7280', marginBottom: 2 },
  source: { fontSize: 12, color: '#94a3b8', marginBottom: 4 },
  divider: { height: 1, backgroundColor: '#f1f5f9', marginVertical: 16 },
  sectionTitle: { fontSize: 15, fontWeight: '700', color: '#374151', marginBottom: 10 },
  warnBox: { borderRadius: 12, padding: 14, marginBottom: 12 },
  warnTitle: { fontSize: 14, fontWeight: '700', marginBottom: 6 },
  warnItem: { fontSize: 13, marginBottom: 3, lineHeight: 20 },
  matchBox: { backgroundColor: '#f0fdf4', borderRadius: 12, padding: 14 },
  matchTitle: { fontSize: 14, fontWeight: '700', color: '#065f46', marginBottom: 6 },
  matchItem: { fontSize: 13, color: '#166534', marginBottom: 3 },
  transitBox: { backgroundColor: '#f0f9ff', borderRadius: 12, padding: 14 },
  transitLine: { fontSize: 13, color: '#075985', lineHeight: 20 },
  totalTime: { fontSize: 14, fontWeight: '700', color: '#0369a1', marginTop: 8 },
  infoRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 8 },
  infoIcon: { fontSize: 16, width: 28 },
  infoLabel: { fontSize: 14, color: '#6b7280', width: 70 },
  infoValue: { fontSize: 14, color: '#1c1917', fontWeight: '600', flex: 1 },
  amenitiesWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  tag: { backgroundColor: '#f1f5f9', paddingHorizontal: 10, paddingVertical: 5, borderRadius: 20 },
  tagTxt: { fontSize: 13, color: '#475569' },
  desc: { fontSize: 14, color: '#374151', lineHeight: 22 },
  tipsBox: { backgroundColor: '#fffbeb', borderRadius: 12, padding: 14 },
  tipsTitle: { fontSize: 14, fontWeight: '700', color: '#92400e', marginBottom: 8 },
  tipItem: { fontSize: 13, color: '#78350f', marginBottom: 5, lineHeight: 20 },
  cta: {
    position: 'absolute', bottom: 0, left: 0, right: 0,
    flexDirection: 'row', gap: 10, padding: 16,
    backgroundColor: '#fff', borderTopWidth: 1, borderTopColor: '#f1f5f9',
    elevation: 8,
  },
  waBtn: {
    flex: 1, backgroundColor: '#16a34a', paddingVertical: 14,
    borderRadius: 14, alignItems: 'center',
  },
  waBtnTxt: { fontSize: 16, fontWeight: '800', color: '#fff' },
  linkBtn: {
    width: 50, backgroundColor: '#f0fdf4', borderRadius: 14,
    justifyContent: 'center', alignItems: 'center',
    borderWidth: 1, borderColor: '#bbf7d0',
  },
  empty: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  emptyTxt: { fontSize: 16, color: '#64748b', marginBottom: 12 },
  back: { fontSize: 15, color: '#0f766e', fontWeight: '600' },
});
