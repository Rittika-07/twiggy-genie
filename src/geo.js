// Geography + delivery-time model.
export const CITY_CENTERS = {
  Bengaluru: { lat: 12.968, lng: 77.587 },
  Mumbai: { lat: 19.059, lng: 72.878 },
  Delhi: { lat: 28.622, lng: 77.215 },
  Hyderabad: { lat: 17.389, lng: 78.48 },
  Chennai: { lat: 13.069, lng: 80.275 },
  Pune: { lat: 18.512, lng: 73.874 },
};
export const CITIES = Object.keys(CITY_CENTERS);
export const MAX_DELIVERY_KM = 25;

export function haversineKm(a, b) {
  const R = 6371, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

/** Travel time in minutes: 4 min pickup/handover + 3 min per km (~20 km/h city traffic), capped at 90 min. */
export function travelMinutes(distanceKm) {
  return Math.min(90, Math.round(4 + 3 * distanceKm));
}

/** Delivery ETA = prep time + distance-based travel time. */
export function etaMinutes(prepMinutes, distanceKm) {
  return prepMinutes + travelMinutes(distanceKm);
}

export function normalizeCity(city) {
  if (!city) return null;
  const c = String(city).trim().toLowerCase();
  const alias = { bangalore: 'Bengaluru', bengaluru: 'Bengaluru', bombay: 'Mumbai', madras: 'Chennai', 'new delhi': 'Delhi', poona: 'Pune' };
  if (alias[c]) return alias[c];
  return CITIES.find((x) => x.toLowerCase() === c) ?? null;
}
