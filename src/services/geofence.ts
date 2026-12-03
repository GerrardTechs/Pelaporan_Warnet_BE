import { config } from "../config";
import { HttpError } from "../http";
import { haversineMeters } from "../lib/geo";

export interface SiteLike {
  lat: number | null;
  lng: number | null;
  radiusM: number;
}

// Dipakai absen dan lapor kebersihan. Mengembalikan jarak (meter) ke warnet, atau melempar HttpError.
export function assertWithinSite(
  site: SiteLike | null,
  geo: { lat: number; lng: number; accuracy: number },
): number {
  if (!site || site.lat === null || site.lng === null) {
    throw new HttpError(503, "Lokasi warnet belum diatur oleh admin", "SITE_NOT_CONFIGURED");
  }
  if (geo.accuracy > config.GEO_MAX_ACCURACY_M) {
    throw new HttpError(
      422,
      `Sinyal GPS kurang akurat (±${Math.round(geo.accuracy)} m). Coba lagi dengan GPS aktif.`,
      "LOW_ACCURACY",
    );
  }
  const distance = haversineMeters(geo.lat, geo.lng, site.lat, site.lng);
  if (distance > site.radiusM) {
    throw new HttpError(403, "Kamu tidak berada di area warnet", "OUTSIDE_GEOFENCE");
  }
  return distance;
}
