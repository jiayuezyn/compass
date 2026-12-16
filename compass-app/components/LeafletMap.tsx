import React, { useRef, useEffect, forwardRef, useImperativeHandle } from 'react';
import { StyleSheet } from 'react-native';
import WebView, { WebViewMessageEvent } from 'react-native-webview';
import type { Listing } from '../types';

export interface MapHandle {
  setDestination(lat: number, lng: number, label: string): void;
  setListings(listings: Listing[]): void;
  flyTo(lat: number, lng: number): void;
}

export interface MapProps {
  onListingPress: (id: string) => void;
  onMapReady?: () => void;
}

type Props = MapProps;

const LEAFLET_CSS = `https://unpkg.com/leaflet@1.9.4/dist/leaflet.css`;
const LEAFLET_JS  = `https://unpkg.com/leaflet@1.9.4/dist/leaflet.js`;

const MAP_HTML = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"/>
<link rel="stylesheet" href="${LEAFLET_CSS}"/>
<script src="${LEAFLET_JS}"></script>
<style>
  html,body,#map{height:100%;width:100%;margin:0;padding:0;background:#e8f4f0;}
  .dest-label{
    background:#0f766e;color:#fff;padding:4px 8px;border-radius:12px;
    font-size:12px;font-weight:bold;white-space:nowrap;
    box-shadow:0 2px 6px rgba(0,0,0,.25);
  }
  .listing-dot{
    border-radius:50%;border:2px solid #fff;
    box-shadow:0 1px 4px rgba(0,0,0,.35);cursor:pointer;
  }
</style>
</head>
<body>
<div id="map"></div>
<script>
var map=L.map('map',{zoomControl:true,attributionControl:true});
var destMarker=null;
var listingMarkers=[];

L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{
  attribution:'© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  maxZoom:19
}).addTo(map);

map.setView([3.139,101.687],12);

function postMsg(obj){
  try{ window.ReactNativeWebView.postMessage(JSON.stringify(obj)); }catch(e){}
}

function scamColor(risk){
  if(risk==='high')   return '#dc2626';
  if(risk==='medium') return '#d97706';
  return '#16a34a';
}

function setDestination(lat,lng,label){
  if(destMarker) map.removeLayer(destMarker);
  var icon=L.divIcon({
    html:'<div style="background:#0f766e;width:20px;height:20px;border-radius:50%;border:3px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.4);"></div>',
    iconSize:[26,26],iconAnchor:[13,13],className:''
  });
  destMarker=L.marker([lat,lng],{icon:icon,zIndexOffset:1000}).addTo(map);
  destMarker.bindPopup('<div class="dest-label">📍 '+label+'</div>',{offset:[0,-10]});
  map.setView([lat,lng],14);
}

function clearListings(){
  listingMarkers.forEach(function(m){map.removeLayer(m);});
  listingMarkers=[];
}

function addListings(listings){
  clearListings();
  var bounds=[];
  listings.forEach(function(l){
    var color=scamColor(l.scam_risk);
    var size = l.scam_risk==='high' ? 14 : 16;
    var icon=L.divIcon({
      html:'<div class="listing-dot" style="background:'+color+';width:'+size+'px;height:'+size+'px;"></div>',
      iconSize:[size+4,size+4],iconAnchor:[(size+4)/2,(size+4)/2],className:''
    });
    var m=L.marker([l.lat,l.lng],{icon:icon}).addTo(map);
    m.on('click',function(){ postMsg({type:'listingPress',id:l.id}); });
    var risk=l.scam_risk==='high'?'🔴 High Risk':l.scam_risk==='medium'?'🟡 Caution':'🟢 Safe';
    m.bindTooltip(
      '<b>RM'+l.price+'/mo</b><br/>'+l.title.substring(0,40)+'<br/>'+risk,
      {direction:'top',offset:[0,-8]}
    );
    listingMarkers.push(m);
    bounds.push([l.lat,l.lng]);
  });
  if(bounds.length>0){
    var b=L.latLngBounds(bounds);
    if(destMarker) b.extend(destMarker.getLatLng());
    map.fitBounds(b,{padding:[40,40]});
  }
}

function flyTo(lat,lng){
  map.flyTo([lat,lng],16,{duration:0.8});
}

document.addEventListener('message',function(e){handle(e.data);});
window.addEventListener('message',function(e){handle(e.data);});

function handle(raw){
  try{
    var msg=JSON.parse(raw);
    if(msg.type==='destination') setDestination(msg.lat,msg.lng,msg.label);
    else if(msg.type==='listings') addListings(msg.listings);
    else if(msg.type==='flyTo') flyTo(msg.lat,msg.lng);
  }catch(err){}
}
</script>
</body>
</html>`;

const LeafletMap = forwardRef<MapHandle, Props>(({ onListingPress, onMapReady }, ref) => {
  const wvRef = useRef<WebView>(null);

  function send(msg: object) {
    wvRef.current?.injectJavaScript(
      `handle(${JSON.stringify(JSON.stringify(msg))});true;`
    );
  }

  useImperativeHandle(ref, () => ({
    setDestination(lat, lng, label) {
      send({ type: 'destination', lat, lng, label });
    },
    setListings(listings) {
      send({ type: 'listings', listings });
    },
    flyTo(lat, lng) {
      send({ type: 'flyTo', lat, lng });
    },
  }));

  function onMessage(e: WebViewMessageEvent) {
    try {
      const msg = JSON.parse(e.nativeEvent.data);
      if (msg.type === 'listingPress') onListingPress(msg.id);
    } catch {}
  }

  return (
    <WebView
      ref={wvRef}
      source={{ html: MAP_HTML }}
      style={styles.map}
      onMessage={onMessage}
      onLoadEnd={onMapReady}
      javaScriptEnabled
      domStorageEnabled
      mixedContentMode="always"
      originWhitelist={['*']}
    />
  );
});

LeafletMap.displayName = 'LeafletMap';
export default LeafletMap;

const styles = StyleSheet.create({
  map: { flex: 1 },
});
