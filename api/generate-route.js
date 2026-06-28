const ORS_BASE_URL = 'https://api.openrouteservice.org/v2/directions';
const MAX_DISTANCE_KM = 100; // hardt tak hos OpenRouteService for rundturer (~100 000 m)

// ORS extra_info "surface"-koder -> forenklet bucket (se openrouteservice docs for full liste)
const SURFACE_BUCKET = {
  0: 'annet', 1: 'asfalt', 2: 'grus', 3: 'asfalt', 4: 'asfalt', 5: 'asfalt',
  6: 'annet', 7: 'annet', 8: 'grus', 9: 'grus', 10: 'grus', 11: 'grus',
  12: 'grus', 13: 'annet', 14: 'asfalt', 15: 'grus', 16: 'grus', 17: 'grus', 18: 'annet'
};

const PROFILE_TABLE = {
  sykling: { asfalt: ['cycling-road', 'cycling-regular'], grus: ['cycling-mountain', 'cycling-regular'], ingen: ['cycling-regular'] },
  'løping': { asfalt: ['foot-walking'], grus: ['foot-hiking'], ingen: ['foot-walking', 'foot-hiking'] }
};

const OFFSETS_SINGLE_PROFILE = [0, 53, 107, 211, 389, 727];
const OFFSETS_PER_PROFILE = [0, 53, 107];

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const r = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

function bearingDeg(lat1, lng1, lat2, lng2) {
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const deltaLng = toRad(lng2 - lng1);
  const y = Math.sin(deltaLng) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(deltaLng);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function angleDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function buildAttempts(profiles) {
  // Tilfeldig grunnfrø per forespørsel, slik at gjentatte klikk gir nye forslag i stedet for de samme rutene.
  const baseSeed = Math.floor(Math.random() * 1_000_000);

  if (profiles.length === 1) {
    return OFFSETS_SINGLE_PROFILE.map((offset) => ({ profile: profiles[0], seed: baseSeed + offset }));
  }
  return profiles.flatMap((profile, i) =>
    OFFSETS_PER_PROFILE.map((offset) => ({ profile, seed: baseSeed + offset + i * 10_000 }))
  );
}

// ORS sin egen ascent/descent-totalsum kan bli kraftig overdrevet av høydedata-støy på lange
// rundturer (samme problem som "falsk høydemeter-vinning" i GPS-spor) - regner derfor selv ut
// stigning/nedstigning fra høydeprofilen, glattet med et glidende gjennomsnitt for å fjerne støy.
function smoothElevations(elevations, windowSize) {
  const half = Math.floor(windowSize / 2);
  return elevations.map((_, i) => {
    const from = Math.max(0, i - half);
    const to = Math.min(elevations.length - 1, i + half);
    let sum = 0;
    for (let j = from; j <= to; j++) sum += elevations[j];
    return sum / (to - from + 1);
  });
}

function computeAscentDescent(rawCoordinates) {
  const elevations = rawCoordinates.map((c) => c[2]);
  if (elevations.some((e) => typeof e !== 'number')) {
    return { ascentM: 0, descentM: 0 };
  }

  const smoothed = smoothElevations(elevations, 9);
  let ascent = 0;
  let descent = 0;
  for (let i = 1; i < smoothed.length; i++) {
    const delta = smoothed[i] - smoothed[i - 1];
    if (delta > 0) ascent += delta;
    else descent += -delta;
  }

  return { ascentM: Math.round(ascent), descentM: Math.round(descent) };
}

function computeSurfaceMix(extras, rawCoordinates) {
  const totals = { asfalt: 0, grus: 0, annet: 0 };
  const surface = extras && extras.surface && extras.surface.values;

  if (!surface || !surface.length) {
    return { asfalt: 0, grus: 0, annet: 1 };
  }

  let total = 0;
  for (const [startIdx, endIdx, code] of surface) {
    let segmentKm = 0;
    for (let i = startIdx; i < endIdx; i++) {
      const [lng1, lat1] = rawCoordinates[i];
      const [lng2, lat2] = rawCoordinates[i + 1];
      segmentKm += haversineKm(lat1, lng1, lat2, lng2);
    }
    const bucket = SURFACE_BUCKET[code] || 'annet';
    totals[bucket] += segmentKm;
    total += segmentKm;
  }

  if (total === 0) {
    return { asfalt: 0, grus: 0, annet: 1 };
  }

  return {
    asfalt: Math.round((totals.asfalt / total) * 100) / 100,
    grus: Math.round((totals.grus / total) * 100) / 100,
    annet: Math.round((totals.annet / total) * 100) / 100
  };
}

async function fetchCandidate({ profile, seed, distanceMeters, avoidHills, start }) {
  const isCycling = profile.startsWith('cycling');
  const body = {
    coordinates: [[start.lng, start.lat]],
    elevation: true,
    extra_info: ['surface', 'steepness', 'waytype'],
    options: {
      round_trip: { length: distanceMeters, points: 4, seed }
    }
  };

  if (isCycling) {
    body.options.profile_params = { weightings: { steepness_difficulty: avoidHills ? 0 : 2 } };
  }

  const response = await fetch(`${ORS_BASE_URL}/${profile}/geojson`, {
    method: 'POST',
    headers: {
      Authorization: process.env.ORS_API_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    throw new Error(`ORS svarte ${response.status}`);
  }

  const data = await response.json();
  const feature = data.features && data.features[0];
  if (!feature) {
    throw new Error('Tomt svar fra ORS');
  }

  const rawCoordinates = feature.geometry.coordinates;
  const properties = feature.properties;
  const { ascentM, descentM } = computeAscentDescent(rawCoordinates);

  return {
    profile,
    seed,
    coordinates: rawCoordinates.map(([lng, lat]) => [lat, lng]),
    distanceKm: properties.summary.distance / 1000,
    ascentM,
    descentM,
    surfaceMix: computeSurfaceMix(properties.extras, rawCoordinates)
  };
}

function scoreCandidate(candidate, { distanceKm, avoidHills, surfacePreference }) {
  const distanceScore = 1 - Math.min(Math.abs(candidate.distanceKm - distanceKm) / distanceKm, 1);
  const ascentScore = avoidHills ? clamp(1 - candidate.ascentM / (distanceKm * 20), 0, 1) : 0.5;
  const surfaceScore = surfacePreference === 'ingen' ? 0.5 : candidate.surfaceMix[surfacePreference] ?? 0.5;
  return 0.55 * distanceScore + 0.25 * ascentScore + 0.2 * surfaceScore;
}

function farthestPointBearing(start, coordinates) {
  let maxDist = -1;
  let farthest = coordinates[0];
  for (const [lat, lng] of coordinates) {
    const dist = haversineKm(start.lat, start.lng, lat, lng);
    if (dist > maxDist) {
      maxDist = dist;
      farthest = [lat, lng];
    }
  }
  return bearingDeg(start.lat, start.lng, farthest[0], farthest[1]);
}

function pickDistinctTop3(scoredCandidates, start) {
  const sorted = [...scoredCandidates].sort((a, b) => b.score - a.score);
  const picked = [];
  const bearings = [];

  for (let threshold = 25; threshold >= -25 && picked.length < 3; threshold -= 25) {
    for (const candidate of sorted) {
      if (picked.length >= 3) break;
      if (picked.includes(candidate)) continue;

      const bearing = farthestPointBearing(start, candidate.coordinates);
      const tooSimilar = bearings.some(
        (b, i) => angleDiff(b, bearing) < threshold && Math.abs(picked[i].distanceKm - candidate.distanceKm) / candidate.distanceKm < 0.1
      );

      if (!tooSimilar) {
        picked.push(candidate);
        bearings.push(bearing);
      }
    }
  }

  for (const candidate of sorted) {
    if (picked.length >= 3) break;
    if (!picked.includes(candidate)) picked.push(candidate);
  }

  return picked.slice(0, 3);
}

function labelRoutes(routes, { surfacePreference, avoidHills }) {
  const minAscent = Math.min(...routes.map((r) => r.ascentM));
  return routes.map((route, i) => {
    let label = `Alternativ ${i + 1}`;
    if (surfacePreference !== 'ingen' && route.surfaceMix[surfacePreference] >= 0.6) {
      label += ` – mest ${surfacePreference}`;
    } else if (avoidHills && route.ascentM === minAscent) {
      label += ' – flatest';
    }
    return { id: `r${i + 1}`, label, ...route };
  });
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { sport, distanceKm, avoidHills, surfacePreference, start } = req.body || {};

  if (sport !== 'løping' && sport !== 'sykling') {
    return res.status(400).json({ error: 'Sport må være "løping" eller "sykling"' });
  }
  if (typeof distanceKm !== 'number' || distanceKm <= 0 || distanceKm > MAX_DISTANCE_KM) {
    return res.status(400).json({ error: `Distanse må være mellom 1 og ${MAX_DISTANCE_KM} km` });
  }
  if (!start || typeof start.lat !== 'number' || typeof start.lng !== 'number') {
    return res.status(400).json({ error: 'Startpunkt (lat/lng) er påkrevd' });
  }
  const preference = ['grus', 'asfalt', 'ingen'].includes(surfacePreference) ? surfacePreference : 'ingen';
  const hillsAvoidance = Boolean(avoidHills);

  if (!process.env.ORS_API_KEY) {
    return res.status(500).json({ error: 'API-nøkkel mangler' });
  }

  const profiles = PROFILE_TABLE[sport][preference];
  const attempts = buildAttempts(profiles);
  const distanceMeters = Math.round(distanceKm * 1000);

  const results = await Promise.allSettled(
    attempts.map((attempt) =>
      fetchCandidate({ ...attempt, distanceMeters, avoidHills: hillsAvoidance, start })
    )
  );

  const candidates = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);

  if (!candidates.length) {
    return res.status(502).json({ error: 'Klarte ikke å kontakte ruteplanleggingstjenesten' });
  }

  const withinTolerance = candidates.filter((c) => Math.abs(c.distanceKm - distanceKm) / distanceKm <= 0.15);
  const pool = withinTolerance.length ? withinTolerance : candidates;

  const scored = pool.map((c) => ({ ...c, score: scoreCandidate(c, { distanceKm, avoidHills: hillsAvoidance, surfacePreference: preference }) }));
  const top3 = pickDistinctTop3(scored, start);

  if (!top3.length) {
    return res.status(404).json({ error: 'Fant ingen ruter som matcher kriteriene' });
  }

  const routes = labelRoutes(top3, { surfacePreference: preference, avoidHills: hillsAvoidance }).map((r) => ({
    id: r.id,
    label: r.label,
    coordinates: r.coordinates,
    distanceKm: Math.round(r.distanceKm * 10) / 10,
    ascentM: r.ascentM,
    descentM: r.descentM,
    surfaceMix: r.surfaceMix,
    profile: r.profile,
    score: Math.round(r.score * 100) / 100
  }));

  res.status(200).json({ routes });
};
