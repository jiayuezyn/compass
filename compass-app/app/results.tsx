import React, { useRef, useEffect, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList,
  Dimensions, SafeAreaView,
} from 'react-native';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAppStore } from '../store/useAppStore';
import LeafletMap, { type MapHandle } from '../components/LeafletMap';
import ListingCard from '../components/ListingCard';
import type { Listing } from '../types';

const { height } = Dimensions.get('window');
type Tab = 'map' | 'list';

export default function ResultsScreen() {
  const { result, setSelectedListing } = useAppStore();
  const mapRef = useRef<MapHandle>(null);
  const [tab, setTab] = useState<Tab>('map');
  const [mapReady, setMapReady] = useState(false);

  useEffect(() => {
    if (!result || !mapReady) return;
    const timer = setTimeout(() => {
      mapRef.current?.setDestination(result.destination_lat, result.destination_lng, 'Destination');
      mapRef.current?.setListings(result.listings);
    }, 800);
    return () => clearTimeout(timer);
  }, [result, mapReady]);

  if (!result) {
    return (
      <SafeAreaView style={styles.empty}>
        <Text style={styles.emptyTxt}>No results yet.</Text>
        <TouchableOpacity onPress={() => router.back()}>
          <Text style={styles.back}>← Go back</Text>
        </TouchableOpacity>
      </SafeAreaView>
    );
  }

  const onListingPress = (id: string) => {
    const l = result.listings.find((x) => x.id === id);
    if (!l) return;
    setSelectedListing(l);
    router.push(`/listing/${id}`);
  };

  const onCardPress = (listing: Listing) => {
    setSelectedListing(listing);
    if (tab === 'map') mapRef.current?.flyTo(listing.lat, listing.lng);
    router.push(`/listing/${listing.id}`);
  };

  const safe = result.listings.filter((l) => l.scam_risk === 'low').length;
  const caution = result.listings.filter((l) => l.scam_risk === 'medium').length;
  const risky = result.listings.filter((l) => l.scam_risk === 'high').length;

  return (
    <View style={styles.root}>
      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn}>
          <Ionicons name="arrow-back" size={22} color="#fff" />
        </TouchableOpacity>
        <View style={styles.headerCenter}>
          <Text style={styles.headerTitle}>🧭 Compass</Text>
          <Text style={styles.headerSub}>{result.listings.length} rooms found</Text>
        </View>
        <View style={styles.legend}>
          <Dot color="#16a34a" label={String(safe)} />
          <Dot color="#d97706" label={String(caution)} />
          <Dot color="#dc2626" label={String(risky)} />
        </View>
      </View>

      {/* Tab switcher */}
      <View style={styles.tabs}>
        <TabBtn active={tab === 'map'} onPress={() => setTab('map')} icon="map-outline" label="Map" />
        <TabBtn active={tab === 'list'} onPress={() => setTab('list')} icon="list-outline" label="List" />
      </View>

      {/* Map — always rendered, hidden in list view so state is preserved */}
      <View style={[styles.mapContainer, tab !== 'map' && styles.hidden]}>
        <LeafletMap
          ref={mapRef}
          onListingPress={onListingPress}
          onMapReady={() => setMapReady(true)}
        />
        {/* Mini card strip at bottom of map */}
        <View style={styles.strip}>
          <FlatList
            horizontal
            data={result.listings}
            keyExtractor={(l) => l.id}
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.stripContent}
            renderItem={({ item }) => (
              <MiniCard listing={item} onPress={() => onCardPress(item)} onHover={() => mapRef.current?.flyTo(item.lat, item.lng)} />
            )}
          />
        </View>
      </View>

      {/* List */}
      {tab === 'list' && (
        <FlatList
          data={result.listings}
          keyExtractor={(l) => l.id}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          renderItem={({ item }) => (
            <ListingCard listing={item} onPress={() => onCardPress(item)} />
          )}
          ListHeaderComponent={
            <Text style={styles.summary}>{result.summary}</Text>
          }
        />
      )}

    </View>
  );
}

function MiniCard({ listing, onPress, onHover }: { listing: Listing; onPress: () => void; onHover: () => void }) {
  const color = listing.scam_risk === 'high' ? '#dc2626' : listing.scam_risk === 'medium' ? '#d97706' : '#16a34a';
  return (
    <TouchableOpacity style={styles.miniCard} onPress={onPress} onLongPress={onHover} activeOpacity={0.8}>
      <View style={[styles.miniDot, { backgroundColor: color }]} />
      <Text style={styles.miniPrice}>RM{listing.price.toLocaleString()}</Text>
      <Text style={styles.miniTitle} numberOfLines={1}>{listing.title}</Text>
      {listing.transit?.accessible && (
        <Text style={styles.miniTransit}>🚇 {Math.round(listing.transit.total_min)}min</Text>
      )}
    </TouchableOpacity>
  );
}

function Dot({ color, label }: { color: string; label: string }) {
  return (
    <View style={styles.dotRow}>
      <View style={[styles.dot, { backgroundColor: color }]} />
      <Text style={styles.dotLabel}>{label}</Text>
    </View>
  );
}

function TabBtn({ active, onPress, icon, label }: { active: boolean; onPress: () => void; icon: string; label: string }) {
  return (
    <TouchableOpacity
      style={[styles.tabBtn, active && styles.tabBtnActive]}
      onPress={onPress}
    >
      <Ionicons name={icon as any} size={16} color={active ? '#0f766e' : '#94a3b8'} />
      <Text style={[styles.tabTxt, active && styles.tabTxtActive]}>{label}</Text>
    </TouchableOpacity>
  );
}

const STRIP_H = 110;

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#f8fafc' },
  header: {
    backgroundColor: '#0f766e',
    paddingTop: 52,
    paddingBottom: 14,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
  },
  backBtn: { padding: 6 },
  headerCenter: { flex: 1, marginLeft: 10 },
  headerTitle: { fontSize: 18, fontWeight: '800', color: '#fff' },
  headerSub: { fontSize: 12, color: '#99f6e4' },
  legend: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  dotRow: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  dotLabel: { color: '#fff', fontSize: 12, fontWeight: '600' },
  tabs: {
    flexDirection: 'row',
    backgroundColor: '#fff',
    borderBottomWidth: 1,
    borderBottomColor: '#e2e8f0',
    paddingHorizontal: 16,
  },
  tabBtn: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: 6, paddingVertical: 12,
    borderBottomWidth: 2, borderBottomColor: 'transparent',
  },
  tabBtnActive: { borderBottomColor: '#0f766e' },
  tabTxt: { fontSize: 14, color: '#94a3b8', fontWeight: '600' },
  tabTxtActive: { color: '#0f766e' },
  mapContainer: { flex: 1, position: 'relative' },
  hidden: { height: 0, overflow: 'hidden' },
  strip: {
    position: 'absolute', bottom: 0, left: 0, right: 0,
    height: STRIP_H, backgroundColor: 'transparent',
  },
  stripContent: { paddingHorizontal: 12, paddingBottom: 12, gap: 8 },
  miniCard: {
    width: 160, backgroundColor: '#fff', borderRadius: 12,
    padding: 10, elevation: 4,
    shadowColor: '#000', shadowOpacity: 0.12, shadowRadius: 6, shadowOffset: { width: 0, height: 2 },
  },
  miniDot: { width: 8, height: 8, borderRadius: 4, marginBottom: 4 },
  miniPrice: { fontSize: 14, fontWeight: '800', color: '#0f766e' },
  miniTitle: { fontSize: 11, color: '#44403c', marginTop: 2 },
  miniTransit: { fontSize: 11, color: '#64748b', marginTop: 4 },
  listContent: { paddingVertical: 12 },
  summary: {
    fontSize: 13, color: '#64748b', textAlign: 'center',
    paddingHorizontal: 16, marginBottom: 12, fontStyle: 'italic',
  },
  empty: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  emptyTxt: { fontSize: 16, color: '#64748b', marginBottom: 12 },
  back: { fontSize: 15, color: '#0f766e', fontWeight: '600' },
});
