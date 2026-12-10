/**
 * Normalizes messy genealogical GEDCOM PLAC strings into clean canonical keys
 * and ordered geocoding candidate queries.
 */

const US_STATE_ABBR = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California',
  CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia',
  HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa',
  KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi',
  MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire',
  NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina',
  ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
  RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee',
  TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington',
  WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming', DC: 'Washington, DC',
};

const NON_PLACE_RE = /^(may have been|unknown|\?+|none|n\/a|not given|home|at home)$/i;

const FACILITY_PREFIX_RE = /\b(hospital|hosp\.?|cemetery|cem\.?|church|cathedral|chapel|parish|funeral|home|air force|base|sanatorium|clinic|infirmary|graveyard|memorial)\b/i;

const HISTORICAL_ALIASES = [
  [/smyrna,\s*ottoman empire/gi, 'Izmir, Turkey'],
  [/ottoman empire/gi, 'Turkey'],
  [/prussia/gi, 'Germany'],
  [/bohemia/gi, 'Czechia'],
  [/alsace-lorraine/gi, 'Grand Est, France'],
  [/ussr|soviet union/gi, 'Russia'],
];

/**
 * Clean superficial typos, whitespace, and punctuation in a raw PLAC string.
 */
export function cleanPlaceString(raw) {
  if (!raw) return '';
  let s = String(raw).trim();
  if (!s) return '';

  // Remove "bur:" notes or trailing burial annotations
  s = s.replace(/\bbur\.?\s*:.*$/i, '').trim();
  s = s.replace(/\bsec\s+\d+.*$/i, '').trim();

  // Fix common typos and collapsed delimiters
  s = s.replace(/\.{2,}/g, ', ');
  s = s.replace(/\s{2,}/g, ', ');
  s = s.replace(/Cemeterery/gi, 'Cemetery');
  s = s.replace(/Churhc/gi, 'Church');
  s = s.replace(/\bHosp\.?\b/gi, 'Hospital');
  s = s.replace(/\bCem\.?\b/gi, 'Cemetery');
  s = s.replace(/\bAir Force B\b/gi, 'Air Force Base');

  // Normalize US/state abbreviations with dots or quirks
  s = s.replace(/\bN\.?\s*Y\.?(?=$|,|\s)/g, 'New York');
  s = s.replace(/\bN\.?\s*J\.?(?=$|,|\s)/g, 'New Jersey');
  s = s.replace(/\bWest\s+Va\.?(?=$|,|\s)/gi, 'West Virginia');
  s = s.replace(/\bMass\.?(?=$|,|\s)/gi, 'Massachusetts');
  s = s.replace(/\bTx\.?(?=$|,|\s)/gi, 'Texas');
  s = s.replace(/\bAr\.?(?=$|,|\s)/gi, 'Arkansas');
  s = s.replace(/\bPa\.?(?=$|,|\s)/gi, 'Pennsylvania');
  s = s.replace(/\bVa\.?(?=$|,|\s)/gi, 'Virginia');
  s = s.replace(/\bKy\.?(?=$|,|\s)/gi, 'Kentucky');
  s = s.replace(/\bInd\.?(?=$|,|\s)/gi, 'Indiana');
  s = s.replace(/\bIll\.?(?=$|,|\s)/gi, 'Illinois');
  s = s.replace(/\bTenn\.?(?=$|,|\s)/gi, 'Tennessee');
  s = s.replace(/\bCalif\.?(?=$|,|\s)/gi, 'California');
  s = s.replace(/\bConn\.?(?=$|,|\s)/gi, 'Connecticut');
  s = s.replace(/\bU\.?\s*S\.?(?:A\.?)?(?=$|,|\s)/gi, 'USA');
  s = s.replace(/\bN\.\s+Tonawanda\b/gi, 'North Tonawanda');

  // Remove French department numbers like ", 54,"
  s = s.replace(/,\s*\d{2,3}\s*,/g, ', ');

  // Normalize "Co." -> "County"
  s = s.replace(/\bCo\.?(?=$|,|\s)/gi, 'County');

  // Apply historical aliases
  for (const [pattern, replacement] of HISTORICAL_ALIASES) {
    s = s.replace(pattern, replacement);
  }

  // Clean up duplicate commas and spaces
  s = s.replace(/\s*,\s*/g, ', ').replace(/(,\s*){2,}/g, ', ').replace(/^[,\s]+|[,\s.]+$/g, '');
  return s;
}

/**
 * Canonical cache key so minor spacing/casing/punctuation differences share cached results.
 */
export function normalizePlaceKey(raw) {
  const cleaned = cleanPlaceString(raw);
  if (!cleaned) return '';
  return cleaned.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Expand 2-letter US state codes at the end or before USA into full state names for better geocoding.
 */
function expandStateCodes(parts) {
  return parts.map((part, idx) => {
    const upper = part.toUpperCase().replace(/\./g, '');
    if (idx > 0 && US_STATE_ABBR[upper]) {
      return US_STATE_ABBR[upper];
    }
    return part;
  });
}

/**
 * Check whether a place string looks like an invalid note rather than a location.
 */
export function isLikelyNonPlace(raw) {
  if (!raw) return true;
  const s = raw.trim();
  if (s.length < 2) return true;
  if (NON_PLACE_RE.test(s)) return true;
  if (/^(may have been|probably|possibly|unknown|unlisted|born at|died at)/i.test(s)) return true;
  return false;
}

/**
 * Produce an ordered, deduplicated list of geocoder query candidates for a GEDCOM PLAC.
 * Returns { nonPlace: boolean, cleaned: string, candidates: string[] }.
 */
export function buildPlaceCandidates(raw) {
  if (isLikelyNonPlace(raw)) {
    return { nonPlace: true, cleaned: '', candidates: [] };
  }

  const cleaned = cleanPlaceString(raw);
  if (!cleaned || isLikelyNonPlace(cleaned)) {
    return { nonPlace: true, cleaned: '', candidates: [] };
  }

  const seen = new Set();
  const candidates = [];
  const addCandidate = (q) => {
    const norm = q.replace(/\s+/g, ' ').replace(/^[,\s]+|[,\s]+$/g, '');
    if (norm && norm.length >= 2 && !seen.has(norm.toLowerCase())) {
      seen.add(norm.toLowerCase());
      candidates.push(norm);
    }
  };

  // Handle parentheticals like "East Palatine, Ohio (Salem, Ohio)"
  const parenMatch = cleaned.match(/^(.+?)\s*\(([^)]+)\)\s*(.*)$/);
  if (parenMatch) {
    const withoutParen = `${parenMatch[1]} ${parenMatch[3]}`.trim();
    const insideParen = parenMatch[2].trim();
    addCandidate(withoutParen);
    if (insideParen.length > 3) addCandidate(insideParen);
  }

  const rawParts = cleaned
    .replace(/\([^)]*\)/g, '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  const parts = expandStateCodes(rawParts);

  // If the first part is a hospital/cemetery/church/etc. AND there are >= 2 parts,
  // try the full query first (unless it's a generic facility) or fall back quickly
  const firstIsFacility = parts.length >= 2 && FACILITY_PREFIX_RE.test(parts[0]);
  const lastIsFacility = parts.length >= 2 && FACILITY_PREFIX_RE.test(parts[parts.length - 1]);

  if (lastIsFacility) {
    // e.g. "Ironton, Ohio, Lawrence County Hospital" -> drop facility at end
    const trimmed = parts.slice(0, -1);
    addCandidate(trimmed.join(', '));
  }

  if (firstIsFacility) {
    // Prefer city/region first for generic/typo-prone venues (hospitals, churches, cemeteries)
    // unless a city+state+country match is available, while still keeping the full venue as fallback
    addCandidate(parts.slice(1).join(', '));
    addCandidate(parts.join(', '));
  } else {
    addCandidate(parts.join(', '));
  }

  // If there's a trailing "Arlington National, VA" -> "Arlington National Cemetery, Virginia"
  if (/^Arlington National$/i.test(parts[0] || '')) {
    addCandidate('Arlington National Cemetery, Virginia, USA');
  }

  // Hierarchical fallbacks (drop leading neighborhood/parish/county if 3+ parts)
  if (parts.length >= 4) {
    // e.g., [Venue/Town, County, State, Country] -> [Town, State, Country]
    addCandidate([parts[0], parts[parts.length - 2], parts[parts.length - 1]].join(', '));
    addCandidate(parts.slice(1).join(', '));
    addCandidate(parts.slice(2).join(', '));
  } else if (parts.length === 3) {
    addCandidate(parts.slice(1).join(', '));
    // Also try [first, last] in case middle was county/district
    addCandidate(`${parts[0]}, ${parts[2]}`);
  } else if (parts.length === 2) {
    // Only fall back to second part if first part looks like a facility/cemetery
    if (firstIsFacility) {
      addCandidate(parts[1]);
    }
  }

  return { nonPlace: false, cleaned, candidates };
}
