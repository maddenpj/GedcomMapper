/**
 * GEDCOM 5.5 / 5.5.1 / 7.0 parser focused on Individuals, Families,
 * Birth / Marriage / Divorce / Death / Burial events, embedded MAP coordinates,
 * and cross-linked family relationships (Parents, Spouses, Children, Siblings).
 */

const MONTH_MAP = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

/**
 * Parse a GEDCOM LATI or LONG value (e.g. "N30.5782", "W98.2728", "-12.34")
 * into a signed decimal degree, or null if invalid.
 */
export function parseGeoCoord(raw, axis) {
  if (!raw) return null;
  const s = String(raw).trim().toUpperCase();
  if (!s) return null;

  const dirMatch = s.match(/^([NSEW])\s*([+-]?\d+(?:\.\d+)?)$/);
  if (dirMatch) {
    const dir = dirMatch[1];
    const num = parseFloat(dirMatch[2]);
    if (!Number.isFinite(num)) return null;
    if (axis === 'lat' && (dir === 'N' || dir === 'S')) {
      return dir === 'S' ? -Math.abs(num) : Math.abs(num);
    }
    if (axis === 'lng' && (dir === 'E' || dir === 'W')) {
      return dir === 'W' ? -Math.abs(num) : Math.abs(num);
    }
    return null;
  }

  const num = parseFloat(s);
  if (!Number.isFinite(num)) return null;
  if (axis === 'lat' && (num < -90 || num > 90)) return null;
  if (axis === 'lng' && (num < -180 || num > 180)) return null;
  return num;
}

/**
 * Extract a numeric year (e.g., 1927) from a GEDCOM date string if present.
 */
export function parseYear(dateStr) {
  if (!dateStr) return null;
  const s = String(dateStr).trim();
  const matches = s.match(/\b(\d{4})\b/g);
  if (matches && matches.length > 0) {
    const y = parseInt(matches[0], 10);
    if (y >= 100 && y <= 2100) return y;
  }
  return null;
}

/**
 * Compute a rough numeric sort key YYYYMMDD for chronological ordering.
 */
export function parseDateSortKey(dateStr) {
  if (!dateStr) return null;
  const s = String(dateStr).toUpperCase();
  const yearMatch = s.match(/\b(\d{4})\b/);
  if (!yearMatch) return null;
  const year = parseInt(yearMatch[1], 10);

  let month = 6;
  for (const [abbr, num] of Object.entries(MONTH_MAP)) {
    if (new RegExp(`\\b${abbr}\\b`).test(s)) {
      month = num;
      break;
    }
  }

  const dayMatch = s.match(/\b([0-2]?\d|3[01])\s+(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\b/);
  const day = dayMatch ? parseInt(dayMatch[1], 10) : 15;

  return year * 10000 + month * 100 + day;
}

/**
 * Clean GEDCOM NAME value like "John Fitzgerald /Kennedy/ Jr."
 */
export function parseName(rawName) {
  if (!rawName) {
    return { fullName: 'Unknown', givenName: '', surname: '' };
  }
  const raw = String(rawName).trim();
  const slashMatch = raw.match(/^(.*?)\/([^/]*)\/(.*)$/);
  if (slashMatch) {
    const before = slashMatch[1].trim();
    const surname = slashMatch[2].trim();
    const after = slashMatch[3].trim();
    const fullName = [before, surname, after].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    return {
      fullName: fullName || 'Unknown',
      givenName: before,
      surname,
    };
  }
  return {
    fullName: raw.replace(/\s+/g, ' ').trim() || 'Unknown',
    givenName: raw,
    surname: '',
  };
}

/**
 * Score a candidate event record (BIRT, DEAT, BURI, MARR, DIV) so if duplicate tags exist
 * from GEDCOM imports, we pick the highest-quality one and merge missing date/place.
 */
function pickBestEvent(events) {
  if (!events || events.length === 0) return null;
  if (events.length === 1) return events[0];

  const scoreEvent = (evt) => {
    let score = 0;
    if (evt.lat !== null && evt.lng !== null) score += 100;
    if (evt.place) {
      score += 20;
      if (!/^(may have|unknown|\?|bur:|note)/i.test(evt.place)) score += 10;
      if (evt.place.includes(',')) score += 5;
      if (evt.place.includes('....')) score -= 5;
    }
    if (evt.date) {
      score += 10;
      if (/\d{1,2}\s+[A-Z]{3}\s+\d{4}/i.test(evt.date)) score += 5;
    }
    return score;
  };

  const sorted = [...events].sort((a, b) => scoreEvent(b) - scoreEvent(a));
  const best = { ...sorted[0] };
  for (let i = 1; i < sorted.length; i++) {
    const alt = sorted[i];
    if (!best.date && alt.date) best.date = alt.date;
    if (!best.place && alt.place) best.place = alt.place;
    if ((best.lat === null || best.lng === null) && alt.lat !== null && alt.lng !== null) {
      best.lat = alt.lat;
      best.lng = alt.lng;
    }
  }
  return best;
}

/**
 * Deduplicate MARR or DIV events within a single FAM if they appear to be import duplicates
 * (same year or missing date on one), while preserving distinct events if years differ.
 */
function consolidateFamilyEvents(evtList) {
  if (!evtList || evtList.length === 0) return [];
  if (evtList.length === 1) return evtList;

  const groups = [];
  for (const evt of evtList) {
    const yr = parseYear(evt.date);
    const match = groups.find((g) => {
      const gYr = parseYear(g[0].date);
      if (yr !== null && gYr !== null) return Math.abs(yr - gYr) <= 1;
      return yr === null || gYr === null;
    });
    if (match) {
      match.push(evt);
    } else {
      groups.push([evt]);
    }
  }
  return groups.map(pickBestEvent).filter(Boolean);
}

/**
 * Parse raw GEDCOM text into structured individuals, families, events, and embedded MAP coords.
 */
export function parseGedcom(text, fileName = 'Uploaded GEDCOM') {
  const cleanText = text.replace(/^\uFEFF/, '');
  const lines = cleanText.split(/\r\n|\n|\r/);

  const individuals = new Map();
  const families = new Map();
  const embeddedPlaceCoords = new Map();

  let curRecordType = null;
  let curRecord = null;
  let curSubTag = null;
  let curEvent = null;
  let inPlac = false;
  let inMap = false;
  let lastLevel2Tag = null;

  const recordPlaceCoord = (evt) => {
    if (evt && evt.place && evt.lat !== null && evt.lng !== null) {
      if (!embeddedPlaceCoords.has(evt.place)) {
        embeddedPlaceCoords.set(evt.place, { lat: evt.lat, lng: evt.lng });
      }
    }
  };

  const flushEvent = () => {
    if (!curRecord || !curEvent) return;
    recordPlaceCoord(curEvent);
    if (curRecordType === 'INDI') {
      if (curEvent.type === 'BIRT') curRecord.births.push(curEvent);
      else if (curEvent.type === 'DEAT') curRecord.deaths.push(curEvent);
      else if (curEvent.type === 'BURI') curRecord.burials.push(curEvent);
    } else if (curRecordType === 'FAM') {
      if (curEvent.type === 'MARR') curRecord.marriages.push(curEvent);
      else if (curEvent.type === 'DIV') curRecord.divorces.push(curEvent);
    }
    curEvent = null;
    inPlac = false;
    inMap = false;
    lastLevel2Tag = null;
  };

  const flushRecord = () => {
    flushEvent();
    if (!curRecord) return;
    if (curRecordType === 'INDI') {
      individuals.set(curRecord.id, curRecord);
    } else if (curRecordType === 'FAM') {
      families.set(curRecord.id, curRecord);
    }
    curRecord = null;
    curRecordType = null;
    curSubTag = null;
  };

  const lineRegex = /^\s*(\d+)\s+(?:(@[^@]+@)\s+)?(\S+)(?:\s?(.*))?$/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const m = lineRegex.exec(line);
    if (!m) continue;

    const level = parseInt(m[1], 10);
    const xref = m[2] || null;
    const tag = m[3].toUpperCase();
    const value = (m[4] || '').trim();

    if (level === 0) {
      flushRecord();
      if (tag === 'INDI' && xref) {
        curRecordType = 'INDI';
        curRecord = {
          id: xref,
          rawName: '',
          fullName: 'Unknown',
          givenName: '',
          surname: '',
          sex: '',
          births: [],
          deaths: [],
          burials: [],
          fams: [],
          famc: [],
        };
      } else if (tag === 'FAM' && xref) {
        curRecordType = 'FAM';
        curRecord = {
          id: xref,
          husb: null,
          wife: null,
          chil: [],
          marriages: [],
          divorces: [],
        };
      } else {
        curRecordType = tag;
        curRecord = null;
      }
      continue;
    }

    if (!curRecord) continue;

    if (level === 1) {
      flushEvent();
      curSubTag = tag;
      if (curRecordType === 'INDI') {
        if (tag === 'NAME' && !curRecord.rawName) {
          curRecord.rawName = value;
          const parsed = parseName(value);
          curRecord.fullName = parsed.fullName;
          curRecord.givenName = parsed.givenName;
          curRecord.surname = parsed.surname;
        } else if (tag === 'SEX') {
          curRecord.sex = value;
        } else if (tag === 'FAMS' && value) {
          curRecord.fams.push(value);
        } else if (tag === 'FAMC' && value) {
          curRecord.famc.push(value);
        } else if (tag === 'BIRT' || tag === 'DEAT' || tag === 'BURI' || tag === 'RESI') {
          curEvent = {
            type: tag,
            date: '',
            place: '',
            lat: null,
            lng: null,
          };
        }
      } else if (curRecordType === 'FAM') {
        if (tag === 'HUSB' && value) curRecord.husb = value;
        else if (tag === 'WIFE' && value) curRecord.wife = value;
        else if (tag === 'CHIL' && value) curRecord.chil.push(value);
        else if (tag === 'MARR' || tag === 'DIV') {
          curEvent = {
            type: tag,
            date: '',
            place: '',
            lat: null,
            lng: null,
          };
        }
      }
      continue;
    }

    if (level === 2) {
      if (curSubTag === 'NAME' && curRecordType === 'INDI') {
        if (tag === 'CONC') {
          curRecord.rawName += value;
          const parsed = parseName(curRecord.rawName);
          curRecord.fullName = parsed.fullName;
          curRecord.givenName = parsed.givenName;
          curRecord.surname = parsed.surname;
        }
        continue;
      }

      if (curEvent) {
        lastLevel2Tag = tag;
        inPlac = tag === 'PLAC';
        inMap = false;
        if (tag === 'DATE') {
          curEvent.date = value;
        } else if (tag === 'PLAC') {
          curEvent.place = value;
        }
      }
      continue;
    }

    if (level === 3 && curEvent) {
      if (lastLevel2Tag === 'PLAC') {
        if (tag === 'CONC') {
          curEvent.place += value;
        } else if (tag === 'CONT') {
          curEvent.place += (curEvent.place ? ', ' : '') + value;
        } else if (tag === 'MAP') {
          inMap = true;
        } else {
          inMap = false;
        }
      } else if (lastLevel2Tag === 'DATE' && tag === 'CONC') {
        curEvent.date += value;
      }
      continue;
    }

    if (level === 4 && curEvent && inPlac && inMap) {
      if (tag === 'LATI') {
        const lat = parseGeoCoord(value, 'lat');
        if (lat !== null) curEvent.lat = lat;
      } else if (tag === 'LONG') {
        const lng = parseGeoCoord(value, 'lng');
        if (lng !== null) curEvent.lng = lng;
      }
    }
  }

  flushRecord();

  // Consolidate each person's best birth, death, burial
  const people = new Map();
  for (const [id, indi] of individuals.entries()) {
    people.set(id, {
      id,
      fullName: indi.fullName,
      givenName: indi.givenName,
      surname: indi.surname,
      sex: indi.sex,
      birth: pickBestEvent(indi.births),
      death: pickBestEvent(indi.deaths),
      burial: pickBestEvent(indi.burials),
      marriages: [],
      divorces: [],
      fams: new Set(indi.fams),
      famc: new Set(indi.famc),
      parents: [],
      spouses: [],
      children: [],
      siblings: [],
    });
  }

  // Link families -> spouses, parents, children, siblings, marriages, divorces
  for (const [, fam] of families.entries()) {
    const husb = fam.husb ? people.get(fam.husb) : null;
    const wife = fam.wife ? people.get(fam.wife) : null;

    if (husb) husb.fams.add(fam.id);
    if (wife) wife.fams.add(fam.id);
    for (const chilId of fam.chil) {
      const child = people.get(chilId);
      if (child) child.famc.add(fam.id);
    }

    const consolidatedMarrs = consolidateFamilyEvents(fam.marriages);
    for (const marr of consolidatedMarrs) {
      if (husb) {
        husb.marriages.push({
          type: 'MARR',
          famId: fam.id,
          date: marr.date,
          place: marr.place,
          lat: marr.lat,
          lng: marr.lng,
          spouseId: wife ? wife.id : null,
          spouseName: wife ? wife.fullName : 'Unknown spouse',
        });
      }
      if (wife) {
        wife.marriages.push({
          type: 'MARR',
          famId: fam.id,
          date: marr.date,
          place: marr.place,
          lat: marr.lat,
          lng: marr.lng,
          spouseId: husb ? husb.id : null,
          spouseName: husb ? husb.fullName : 'Unknown spouse',
        });
      }
    }

    const consolidatedDivs = consolidateFamilyEvents(fam.divorces);
    for (const div of consolidatedDivs) {
      if (husb) {
        husb.divorces.push({
          type: 'DIV',
          famId: fam.id,
          date: div.date,
          place: div.place,
          lat: div.lat,
          lng: div.lng,
          spouseId: wife ? wife.id : null,
          spouseName: wife ? wife.fullName : 'Unknown spouse',
        });
      }
      if (wife) {
        wife.divorces.push({
          type: 'DIV',
          famId: fam.id,
          date: div.date,
          place: div.place,
          lat: div.lat,
          lng: div.lng,
          spouseId: husb ? husb.id : null,
          spouseName: husb ? husb.fullName : 'Unknown spouse',
        });
      }
    }
  }

  // Populate cross-linked relative lists (parents, spouses, children, siblings) on every person
  for (const person of people.values()) {
    const parentIds = new Set();
    const siblingIds = new Set();
    for (const famId of person.famc) {
      const fam = families.get(famId);
      if (!fam) continue;
      if (fam.husb && people.has(fam.husb) && !parentIds.has(fam.husb)) {
        parentIds.add(fam.husb);
        person.parents.push({ id: fam.husb, fullName: people.get(fam.husb).fullName, role: 'Father' });
      }
      if (fam.wife && people.has(fam.wife) && !parentIds.has(fam.wife)) {
        parentIds.add(fam.wife);
        person.parents.push({ id: fam.wife, fullName: people.get(fam.wife).fullName, role: 'Mother' });
      }
      for (const chilId of fam.chil) {
        if (chilId !== person.id && people.has(chilId) && !siblingIds.has(chilId)) {
          siblingIds.add(chilId);
          person.siblings.push({ id: chilId, fullName: people.get(chilId).fullName });
        }
      }
    }

    const spouseSeen = new Set();
    const childSeen = new Set();
    for (const famId of person.fams) {
      const fam = families.get(famId);
      if (!fam) continue;
      const spouseId = fam.husb === person.id ? fam.wife : fam.wife === person.id ? fam.husb : null;
      if (spouseId && people.has(spouseId) && !spouseSeen.has(spouseId)) {
        spouseSeen.add(spouseId);
        person.spouses.push({ id: spouseId, fullName: people.get(spouseId).fullName, famId });
      }
      for (const chilId of fam.chil) {
        if (people.has(chilId) && !childSeen.has(chilId)) {
          childSeen.add(chilId);
          person.children.push({ id: chilId, fullName: people.get(chilId).fullName, famId });
        }
      }
    }
  }

  // Emit flat list of mappable individual event markers (BIRT, MARR, DIV, DEAT, BURI)
  const events = [];
  for (const person of people.values()) {
    if (person.birth && (person.birth.place || (person.birth.lat !== null && person.birth.lng !== null))) {
      events.push({
        id: `${person.id}-BIRT`,
        type: 'BIRT',
        personId: person.id,
        personName: person.fullName,
        sex: person.sex,
        date: person.birth.date,
        year: parseYear(person.birth.date),
        sortKey: parseDateSortKey(person.birth.date) ?? 0,
        place: person.birth.place,
        embeddedLat: person.birth.lat,
        embeddedLng: person.birth.lng,
        lat: person.birth.lat,
        lng: person.birth.lng,
        coordSource: person.birth.lat !== null ? 'gedcom-map' : null,
        spouseId: null,
        spouseName: null,
      });
    }

    person.marriages.forEach((marr, idx) => {
      if (marr.place || (marr.lat !== null && marr.lng !== null)) {
        events.push({
          id: `${person.id}-MARR-${marr.famId}-${idx}`,
          type: 'MARR',
          personId: person.id,
          personName: person.fullName,
          sex: person.sex,
          date: marr.date,
          year: parseYear(marr.date),
          sortKey: parseDateSortKey(marr.date) ?? 1,
          place: marr.place,
          embeddedLat: marr.lat,
          embeddedLng: marr.lng,
          lat: marr.lat,
          lng: marr.lng,
          coordSource: marr.lat !== null ? 'gedcom-map' : null,
          spouseId: marr.spouseId,
          spouseName: marr.spouseName,
          famId: marr.famId,
        });
      }
    });

    person.divorces.forEach((div, idx) => {
      if (div.place || (div.lat !== null && div.lng !== null)) {
        events.push({
          id: `${person.id}-DIV-${div.famId}-${idx}`,
          type: 'DIV',
          personId: person.id,
          personName: person.fullName,
          sex: person.sex,
          date: div.date,
          year: parseYear(div.date),
          sortKey: parseDateSortKey(div.date) ?? 2,
          place: div.place,
          embeddedLat: div.lat,
          embeddedLng: div.lng,
          lat: div.lat,
          lng: div.lng,
          coordSource: div.lat !== null ? 'gedcom-map' : null,
          spouseId: div.spouseId,
          spouseName: div.spouseName,
          famId: div.famId,
        });
      }
    });

    if (person.death && (person.death.place || (person.death.lat !== null && person.death.lng !== null))) {
      events.push({
        id: `${person.id}-DEAT`,
        type: 'DEAT',
        personId: person.id,
        personName: person.fullName,
        sex: person.sex,
        date: person.death.date,
        year: parseYear(person.death.date),
        sortKey: parseDateSortKey(person.death.date) ?? 99999998,
        place: person.death.place,
        embeddedLat: person.death.lat,
        embeddedLng: person.death.lng,
        lat: person.death.lat,
        lng: person.death.lng,
        coordSource: person.death.lat !== null ? 'gedcom-map' : null,
        spouseId: null,
        spouseName: null,
      });
    }

    if (person.burial && (person.burial.place || (person.burial.lat !== null && person.burial.lng !== null))) {
      events.push({
        id: `${person.id}-BURI`,
        type: 'BURI',
        personId: person.id,
        personName: person.fullName,
        sex: person.sex,
        date: person.burial.date,
        year: parseYear(person.burial.date),
        sortKey: parseDateSortKey(person.burial.date) ?? 99999999,
        place: person.burial.place,
        embeddedLat: person.burial.lat,
        embeddedLng: person.burial.lng,
        lat: person.burial.lat,
        lng: person.burial.lng,
        coordSource: person.burial.lat !== null ? 'gedcom-map' : null,
        spouseId: null,
        spouseName: null,
      });
    }
  }

  return {
    fileName,
    people,
    families,
    events,
    embeddedPlaceCoords,
  };
}
