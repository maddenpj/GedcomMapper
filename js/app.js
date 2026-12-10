import { parseGedcom } from './gedcom-parser.js';
import { GeocodeRunner, geoCache, resolveEventsLocally } from './geocoder.js';

const BASEMAPS = {
  'osm-standard': {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19,
    grayscale: false,
  },
  'osm-light': {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19,
    grayscale: true,
  },
  'osm-hot': {
    url: 'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap contributors, Humanitarian OpenStreetMap Team',
    maxZoom: 19,
    grayscale: false,
  },
  opentopo: {
    url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    attribution: 'Map data: &copy; OpenStreetMap contributors, SRTM | Style: &copy; OpenTopoMap (CC-BY-SA)',
    maxZoom: 17,
    grayscale: false,
  },
};

const SAMPLE_PATHS = {
  kennedy: './samples/Kennedy GED.ged',
  barron: './samples/FTM Barron 2006 07 K.FBK_2023-05-15_2026-10-23.ged',
};

const EVENT_LABELS = {
  BIRT: 'Birth',
  MARR: 'Marriage',
  DIV: 'Divorce',
  DEAT: 'Death',
  BURI: 'Burial',
};

const SOURCE_LABELS = {
  'gedcom-map': 'GEDCOM MAP',
  'gedcom-map-approx': 'GEDCOM MAP (City match)',
  photon: 'OSM Photon',
  'photon-approx': 'OSM Photon (City match)',
  nominatim: 'OSM Nominatim',
  'nominatim-approx': 'OSM Nominatim (City match)',
  manual: 'Manual Lookup',
  imported: 'Imported Cache',
  cache: 'Cached',
};

// SVG glyphs for Birth, Marriage, Divorce, Death, Burial markers
const MARKER_SVGS = {
  BIRT: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l2.4 6.6L21 11l-6.6 2.4L12 20l-2.4-6.6L3 11l6.6-2.4L12 2z"/></svg>`,
  MARR: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><circle cx="9.2" cy="12" r="4.5"/><circle cx="14.8" cy="12" r="4.5"/></svg>`,
  DIV: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><circle cx="7.5" cy="12" r="3.8"/><circle cx="16.5" cy="12" r="3.8"/><path d="M12 7v10" stroke-linecap="round"/></svg>`,
  DEAT: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M10 3h4v5h5v4h-5v9h-4v-9H5V8h5V3z"/></svg>`,
  BURI: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 20V11a5 5 0 0 1 10 0v9h2v2H5v-2h2zm3-9v2h4v-2h-4z"/></svg>`,
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function createMarkerIcon(type) {
  const cls = type.toLowerCase();
  return L.divIcon({
    className: 'ged-marker-icon',
    html: `<div class="ged-pin ${cls}">${MARKER_SVGS[type] || ''}</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 28],
    popupAnchor: [0, -26],
  });
}

function createHighlightedIcon(type, stepNum) {
  const cls = type.toLowerCase();
  return L.divIcon({
    className: 'ged-marker-icon',
    html: `<div style="position:relative">
      <div class="ged-pin ${cls} highlighted">${MARKER_SVGS[type] || ''}</div>
      <span class="journey-step-chip">${stepNum}</span>
    </div>`,
    iconSize: [34, 34],
    iconAnchor: [17, 34],
    popupAnchor: [0, -32],
  });
}

const ICONS = {
  BIRT: createMarkerIcon('BIRT'),
  MARR: createMarkerIcon('MARR'),
  DIV: createMarkerIcon('DIV'),
  DEAT: createMarkerIcon('DEAT'),
  BURI: createMarkerIcon('BURI'),
};

// Application State
const state = {
  parsed: null,
  unresolvedGroups: [],
  nonPlaceCount: 0,
  eventMarkers: new Map(), // eventId -> L.Marker
  selectedPersonId: null,
  clusterEnabled: true,
  searchQuery: '',
  matchingPersonIds: null, // null when no active search filter, Set<string> when active
  filters: {
    BIRT: true,
    MARR: true,
    DIV: true,
    DEAT: true,
    BURI: true,
    yearMin: null,
    yearMax: null,
    includeUndated: true,
  },
};

const geocodeRunner = new GeocodeRunner();

// DOM References
const dom = {
  sidebar: document.getElementById('sidebar'),
  toggleSidebarBtn: document.getElementById('toggle-sidebar-btn'),
  loadKennedyBtn: document.getElementById('load-kennedy-btn'),
  loadBarronBtn: document.getElementById('load-barron-btn'),
  fileInput: document.getElementById('file-input'),
  dropOverlay: document.getElementById('drop-overlay'),

  fileTitle: document.getElementById('file-title'),
  fileBadge: document.getElementById('file-badge'),
  statPeople: document.getElementById('stat-people'),
  statFamilies: document.getElementById('stat-families'),
  statMapped: document.getElementById('stat-mapped'),

  clusterToggle: document.getElementById('cluster-toggle'),
  filterBirt: document.getElementById('filter-birt'),
  filterMarr: document.getElementById('filter-marr'),
  filterDiv: document.getElementById('filter-div'),
  filterDeat: document.getElementById('filter-deat'),
  filterBuri: document.getElementById('filter-buri'),
  countBirt: document.getElementById('count-birt'),
  countMarr: document.getElementById('count-marr'),
  countDiv: document.getElementById('count-div'),
  countDeat: document.getElementById('count-deat'),
  countBuri: document.getElementById('count-buri'),

  yearMin: document.getElementById('year-min'),
  yearMax: document.getElementById('year-max'),
  includeUndated: document.getElementById('include-undated'),
  yearResetBtn: document.getElementById('year-reset-btn'),

  searchInput: document.getElementById('search-input'),
  searchFilterStatus: document.getElementById('search-filter-status'),
  searchResults: document.getElementById('search-results'),
  personInspector: document.getElementById('person-inspector'),
  clearSearchBtn: document.getElementById('clear-search-btn'),
  clearJourneyBtn: document.getElementById('clear-journey-btn'),

  cacheBadge: document.getElementById('cache-badge'),
  geocodeSummary: document.getElementById('geocode-summary'),
  geocodeProgressWrap: document.getElementById('geocode-progress-wrap'),
  geocodeProgressFill: document.getElementById('geocode-progress-fill'),
  geocodeProgressLabel: document.getElementById('geocode-progress-label'),
  geocodeStartBtn: document.getElementById('geocode-start-btn'),
  geocodePauseBtn: document.getElementById('geocode-pause-btn'),
  viewUnmappedBtn: document.getElementById('view-unmapped-btn'),
  unmappedCount: document.getElementById('unmapped-count'),

  exportCacheBtn: document.getElementById('export-cache-btn'),
  importCacheInput: document.getElementById('import-cache-input'),
  clearCacheBtn: document.getElementById('clear-cache-btn'),

  basemapSelect: document.getElementById('basemap-select'),
  fitBoundsBtn: document.getElementById('fit-bounds-btn'),

  unmappedModal: document.getElementById('unmapped-modal'),
  unmappedList: document.getElementById('unmapped-list'),
  closeUnmappedBtn: document.getElementById('close-unmapped-btn'),
  retryFailedBtn: document.getElementById('retry-failed-btn'),
};

// Initialize Leaflet Map
const map = L.map('map', {
  center: [39.5, -35.0],
  zoom: 3,
  worldCopyJump: true,
});

// Dedicated high-z-index panes so Life Journey lines & highlighted pins always sit ABOVE aggregates
const journeyLinePane = map.createPane('journeyLinePane');
journeyLinePane.style.zIndex = 640;
const journeyPane = map.createPane('journeyPane');
journeyPane.style.zIndex = 650;

let currentTileLayer = null;
function setBasemap(key) {
  const cfg = BASEMAPS[key] || BASEMAPS['osm-standard'];
  if (currentTileLayer) {
    map.removeLayer(currentTileLayer);
  }
  const mapEl = document.getElementById('map');
  mapEl.classList.toggle('basemap-grayscale', Boolean(cfg.grayscale));
  currentTileLayer = L.tileLayer(cfg.url, {
    attribution: cfg.attribution,
    maxZoom: cfg.maxZoom,
  }).addTo(map);
}
setBasemap('osm-standard');

const clusterLayer = L.markerClusterGroup({
  chunkedLoading: true,
  chunkInterval: 100,
  chunkDelay: 25,
  spiderfyOnMaxZoom: true,
  spiderfyDistanceMultiplier: 1.65,
  showCoverageOnHover: false,
  maxClusterRadius: 42,
  iconCreateFunction: (cluster) => {
    const count = cluster.getChildCount();
    const sizeCls = count >= 50 ? 'large' : '';
    return L.divIcon({
      html: `<div class="ged-cluster-inner">${count}</div>`,
      className: `ged-cluster ${sizeCls}`,
      iconSize: [38, 38],
    });
  },
});

const flatLayer = L.layerGroup();
const journeyLayer = L.layerGroup().addTo(map);
map.addLayer(clusterLayer);

function renderPopupRelations(person, excludeSpouseId = null) {
  if (!person) return '';
  const rows = [];

  if (person.parents.length > 0) {
    const links = person.parents
      .map(
        (p) =>
          `<button type="button" class="popup-rel-link" data-person-id="${escapeHtml(p.id)}">${escapeHtml(p.fullName)}</button>`
      )
      .join(', ');
    rows.push(`<div class="popup-rel-row"><strong>Parents:</strong> ${links}</div>`);
  }

  const otherSpouses = person.spouses.filter((s) => s.id !== excludeSpouseId);
  if (otherSpouses.length > 0) {
    const links = otherSpouses
      .map(
        (s) =>
          `<button type="button" class="popup-rel-link" data-person-id="${escapeHtml(s.id)}">${escapeHtml(s.fullName)}</button>`
      )
      .join(', ');
    rows.push(`<div class="popup-rel-row"><strong>Spouses:</strong> ${links}</div>`);
  }

  if (person.children.length > 0) {
    const shown = person.children.slice(0, 4);
    const links = shown
      .map(
        (c) =>
          `<button type="button" class="popup-rel-link" data-person-id="${escapeHtml(c.id)}">${escapeHtml(c.fullName)}</button>`
      )
      .join(', ');
    const more = person.children.length > 4 ? ` (+${person.children.length - 4})` : '';
    rows.push(`<div class="popup-rel-row"><strong>Children:</strong> ${links}${more}</div>`);
  }

  if (rows.length === 0) return '';
  return `<div class="popup-relations">${rows.join('')}</div>`;
}

// Popup builder for individual event markers
function buildPopupContent(evt) {
  const badge = `<span class="evt-pill ${evt.type}">${EVENT_LABELS[evt.type]}</span>`;
  const srcLabel = SOURCE_LABELS[evt.coordSource] || evt.coordSource || '';

  let spouseBlock = '';
  if (evt.type === 'MARR' || evt.type === 'DIV') {
    const cls = evt.type === 'DIV' ? 'popup-divorce' : 'popup-spouse';
    const label = evt.type === 'DIV' ? 'Former Spouse' : 'Spouse';
    spouseBlock = `<div class="${cls}">${label}: ${
      evt.spouseId
        ? `<button type="button" class="popup-spouse-link" data-person-id="${escapeHtml(evt.spouseId)}">${escapeHtml(evt.spouseName)}</button>`
        : escapeHtml(evt.spouseName || 'Unknown spouse')
    }</div>`;
  }

  const dateLine = evt.date ? `<div><strong>Date:</strong> ${escapeHtml(evt.date)}</div>` : '';
  const placeLine = evt.place ? `<div><strong>Place:</strong> ${escapeHtml(evt.place)}</div>` : '';
  const person = state.parsed?.people.get(evt.personId);
  const relBlock = renderPopupRelations(person, evt.type === 'MARR' || evt.type === 'DIV' ? evt.spouseId : null);

  return `
    <div class="popup-card">
      <div class="popup-head">
        ${badge}
        <span class="popup-source">${escapeHtml(srcLabel)}</span>
      </div>
      <button type="button" class="popup-person-btn" data-person-id="${escapeHtml(evt.personId)}">${escapeHtml(evt.personName)}</button>
      ${spouseBlock}
      <div class="popup-meta">
        ${dateLine}
        ${placeLine}
      </div>
      ${relBlock}
      <div class="popup-actions">
        <button type="button" class="btn btn-primary btn-xs popup-journey-btn" data-person-id="${escapeHtml(evt.personId)}">
          Show Life Journey
        </button>
      </div>
    </div>
  `;
}

// Wire clicks inside Leaflet popups using event delegation
map.on('popupopen', (e) => {
  const el = e.popup.getElement();
  if (!el) return;
  el.querySelectorAll('[data-person-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pid = btn.getAttribute('data-person-id');
      if (pid) selectPerson(pid, { fitJourney: true });
    });
  });
});

function eventPassesFilters(evt) {
  if (!Number.isFinite(evt.lat) || !Number.isFinite(evt.lng)) return false;
  if (!state.filters[evt.type]) return false;

  if (state.matchingPersonIds !== null) {
    const matchesSearch = state.matchingPersonIds.has(evt.personId);
    const isSelected = evt.personId === state.selectedPersonId;
    if (!matchesSearch && !isSelected) return false;
  }

  const { yearMin, yearMax, includeUndated } = state.filters;
  if (evt.year === null) {
    if (!includeUndated) return false;
  } else {
    if (yearMin !== null && evt.year < yearMin) return false;
    if (yearMax !== null && evt.year > yearMax) return false;
  }
  return true;
}

/**
 * Rebuild visible markers on the active layer (clustered or flat with micro-spiral offset).
 */
function renderMarkers({ fitToBounds = false } = {}) {
  clusterLayer.clearLayers();
  flatLayer.clearLayers();
  state.eventMarkers.clear();

  if (!state.parsed) return;

  const counts = { BIRT: 0, MARR: 0, DIV: 0, DEAT: 0, BURI: 0 };
  const coordCounts = new Map();
  const markersToAdd = [];
  const boundsPts = [];

  for (const evt of state.parsed.events) {
    if (!eventPassesFilters(evt)) continue;
    counts[evt.type]++;

    let lat = evt.lat;
    let lng = evt.lng;

    // When clustering is disabled, spread identical coordinates in a micro-spiral
    // so every individual person's event marker stays clickable.
    if (!state.clusterEnabled) {
      const coordKey = `${lat.toFixed(5)},${lng.toFixed(5)}`;
      const idx = coordCounts.get(coordKey) || 0;
      coordCounts.set(coordKey, idx + 1);
      if (idx > 0) {
        const angle = idx * 2.3999632;
        const radius = 0.00018 * Math.sqrt(idx);
        lat += radius * Math.cos(angle);
        lng += radius * Math.sin(angle);
      }
    }

    const title =
      evt.type === 'MARR'
        ? `${evt.personName} — Married ${evt.spouseName || 'Unknown'}`
        : evt.type === 'DIV'
          ? `${evt.personName} — Divorced ${evt.spouseName || 'Unknown'}`
          : `${evt.personName} — ${EVENT_LABELS[evt.type]}`;

    const marker = L.marker([lat, lng], {
      icon: ICONS[evt.type],
      title,
    });

    marker.bindPopup(() => buildPopupContent(evt), { maxWidth: 310 });
    state.eventMarkers.set(evt.id, marker);
    markersToAdd.push(marker);
    boundsPts.push([lat, lng]);
  }

  if (state.clusterEnabled) {
    if (!map.hasLayer(clusterLayer)) map.addLayer(clusterLayer);
    if (map.hasLayer(flatLayer)) map.removeLayer(flatLayer);
    clusterLayer.addLayers(markersToAdd);
  } else {
    if (map.hasLayer(clusterLayer)) map.removeLayer(clusterLayer);
    if (!map.hasLayer(flatLayer)) map.addLayer(flatLayer);
    for (const m of markersToAdd) flatLayer.addLayer(m);
  }

  dom.countBirt.textContent = counts.BIRT.toLocaleString();
  dom.countMarr.textContent = counts.MARR.toLocaleString();
  dom.countDiv.textContent = counts.DIV.toLocaleString();
  dom.countDeat.textContent = counts.DEAT.toLocaleString();
  dom.countBuri.textContent = counts.BURI.toLocaleString();
  dom.statMapped.textContent = markersToAdd.length.toLocaleString();

  if (fitToBounds && boundsPts.length > 0) {
    const bounds = L.latLngBounds(boundsPts);
    map.fitBounds(bounds, { padding: [45, 45], maxZoom: 12 });
  }
}

function updateGeocodeUI() {
  if (!state.parsed) return;
  dom.cacheBadge.textContent = `${geoCache.size().toLocaleString()} cached`;

  const totalEvents = state.parsed.events.length;
  const mappedEvents = state.parsed.events.filter((e) => Number.isFinite(e.lat) && Number.isFinite(e.lng)).length;
  const remainingPlaces = state.unresolvedGroups.filter((g) => !g.previouslyFailed);
  const failedPlaces = state.unresolvedGroups.filter((g) => g.previouslyFailed);
  const totalUnmapped = state.unresolvedGroups.length;

  dom.unmappedCount.textContent = totalUnmapped.toLocaleString();
  dom.viewUnmappedBtn.disabled = totalUnmapped === 0;

  if (totalUnmapped === 0) {
    dom.geocodeSummary.textContent = `All ${mappedEvents.toLocaleString()} mappable events are resolved (${state.nonPlaceCount} without usable place names).`;
    dom.geocodeStartBtn.disabled = true;
  } else {
    const remEvents = state.unresolvedGroups.reduce((sum, g) => sum + g.events.length, 0);
    dom.geocodeSummary.textContent =
      `${mappedEvents.toLocaleString()} of ${totalEvents.toLocaleString()} events mapped. ` +
      `${remainingPlaces.length.toLocaleString()} unique places queued` +
      (failedPlaces.length ? ` (${failedPlaces.length} failed)` : '') +
      ` covering ${remEvents.toLocaleString()} events.`;
    dom.geocodeStartBtn.disabled = remainingPlaces.length === 0 || geocodeRunner.running;
  }
}

function renderFamilyLinksSection(person) {
  const groups = [];

  if (person.parents.length > 0) {
    groups.push({
      label: 'Parents',
      items: person.parents.map((p) => ({ id: p.id, text: `${p.fullName} (${p.role})` })),
    });
  }
  if (person.spouses.length > 0) {
    groups.push({
      label: 'Spouses',
      items: person.spouses.map((s) => ({ id: s.id, text: s.fullName })),
    });
  }
  if (person.children.length > 0) {
    groups.push({
      label: `Children (${person.children.length})`,
      items: person.children.map((c) => ({ id: c.id, text: c.fullName })),
    });
  }
  if (person.siblings.length > 0) {
    groups.push({
      label: `Siblings (${person.siblings.length})`,
      items: person.siblings.map((s) => ({ id: s.id, text: s.fullName })),
    });
  }

  if (groups.length === 0) return '';

  const html = groups
    .map(
      (g) => `
      <div>
        <div class="rel-group-label">${escapeHtml(g.label)}</div>
        <div class="rel-chips">
          ${g.items
            .map(
              (item) =>
                `<button type="button" class="rel-chip" data-rel-id="${escapeHtml(item.id)}">${escapeHtml(item.text)}</button>`
            )
            .join('')}
        </div>
      </div>`
    )
    .join('');

  return `<div class="family-links">${html}</div>`;
}

/**
 * Draw a person's Birth -> Marriage(s) -> Divorce(s) -> Death -> Burial journey,
 * highlight their individual markers ABOVE aggregate clusters, and populate the Inspector Card.
 */
function selectPerson(personId, { fitJourney = true } = {}) {
  if (!state.parsed) return;
  const person = state.parsed.people.get(personId);
  if (!person) return;

  const prevSelected = state.selectedPersonId;
  state.selectedPersonId = personId;

  // If a search filter is active and newly selected person wasn't in the search set,
  // re-render filtered markers so their underlying events stay accessible too
  if (state.matchingPersonIds !== null && prevSelected !== personId) {
    renderMarkers({ fitToBounds: false });
  }

  journeyLayer.clearLayers();
  dom.clearJourneyBtn.hidden = false;
  document.getElementById('map').classList.add('map-journey-active');

  const personEvents = state.parsed.events
    .filter((e) => e.personId === personId)
    .sort((a, b) => a.sortKey - b.sortKey);

  const mappedEvents = personEvents.filter((e) => Number.isFinite(e.lat) && Number.isFinite(e.lng));

  // Draw journey path + highlighted individual markers ABOVE aggregates on journeyPane
  if (mappedEvents.length > 0) {
    const latLngs = mappedEvents.map((e) => [e.lat, e.lng]);
    if (latLngs.length >= 2) {
      L.polyline(latLngs, {
        pane: 'journeyLinePane',
        color: '#0f172a',
        weight: 3,
        opacity: 0.82,
        dashArray: '7, 6',
      }).addTo(journeyLayer);
    }

    // Offset co-located journey markers slightly so two events in the same city both stay distinct
    const coordUse = new Map();
    const highlightedLatLngs = [];

    mappedEvents.forEach((evt, idx) => {
      let lat = evt.lat;
      let lng = evt.lng;
      const cKey = `${lat.toFixed(5)},${lng.toFixed(5)}`;
      const cIdx = coordUse.get(cKey) || 0;
      coordUse.set(cKey, cIdx + 1);
      if (cIdx > 0) {
        const angle = cIdx * 2.3999632;
        const radius = 0.00035 * Math.sqrt(cIdx);
        lat += radius * Math.cos(angle);
        lng += radius * Math.sin(angle);
      }
      highlightedLatLngs.push([lat, lng]);

      const hlMarker = L.marker([lat, lng], {
        pane: 'journeyPane',
        icon: createHighlightedIcon(evt.type, idx + 1),
        zIndexOffset: 1000 + idx,
        title: `${idx + 1}. ${evt.personName} — ${EVENT_LABELS[evt.type]}`,
      });
      hlMarker.bindPopup(() => buildPopupContent(evt), { maxWidth: 310 });
      hlMarker.addTo(journeyLayer);
      evt._journeyMarker = hlMarker;
    });

    if (fitJourney) {
      if (highlightedLatLngs.length === 1) {
        map.setView(highlightedLatLngs[0], Math.max(map.getZoom(), 9));
      } else {
        map.fitBounds(L.latLngBounds(highlightedLatLngs), { padding: [70, 70], maxZoom: 11 });
      }
    }
  }

  // Render Inspector Card (all recorded events + family relationship links)
  const bYear = person.birth?.date ? `b. ${escapeHtml(person.birth.date)}` : '';
  const dYear = person.death?.date ? `d. ${escapeHtml(person.death.date)}` : '';
  const lifeSummary = [bYear, dYear].filter(Boolean).join(' · ') || 'Dates unknown';

  const inspectorItems = [];
  if (person.birth) {
    const mappedEvt = personEvents.find((e) => e.type === 'BIRT');
    inspectorItems.push({
      type: 'BIRT',
      title: 'Birth',
      date: person.birth.date,
      place: person.birth.place,
      evtId: mappedEvt?.id || null,
      hasCoord: mappedEvt ? Number.isFinite(mappedEvt.lat) && Number.isFinite(mappedEvt.lng) : false,
    });
  }
  person.marriages.forEach((marr, idx) => {
    const mappedEvt = personEvents.find((e) => e.type === 'MARR' && e.famId === marr.famId && e.id.endsWith(`-${idx}`));
    inspectorItems.push({
      type: 'MARR',
      title: `Married ${marr.spouseName || 'Unknown spouse'}`,
      date: marr.date,
      place: marr.place,
      evtId: mappedEvt?.id || null,
      hasCoord: mappedEvt ? Number.isFinite(mappedEvt.lat) && Number.isFinite(mappedEvt.lng) : false,
    });
  });
  person.divorces.forEach((div, idx) => {
    const mappedEvt = personEvents.find((e) => e.type === 'DIV' && e.famId === div.famId && e.id.endsWith(`-${idx}`));
    inspectorItems.push({
      type: 'DIV',
      title: `Divorced ${div.spouseName || 'Unknown spouse'}`,
      date: div.date,
      place: div.place,
      evtId: mappedEvt?.id || null,
      hasCoord: mappedEvt ? Number.isFinite(mappedEvt.lat) && Number.isFinite(mappedEvt.lng) : false,
    });
  });
  if (person.death) {
    const mappedEvt = personEvents.find((e) => e.type === 'DEAT');
    inspectorItems.push({
      type: 'DEAT',
      title: 'Death',
      date: person.death.date,
      place: person.death.place,
      evtId: mappedEvt?.id || null,
      hasCoord: mappedEvt ? Number.isFinite(mappedEvt.lat) && Number.isFinite(mappedEvt.lng) : false,
    });
  }
  if (person.burial) {
    const mappedEvt = personEvents.find((e) => e.type === 'BURI');
    inspectorItems.push({
      type: 'BURI',
      title: 'Burial',
      date: person.burial.date,
      place: person.burial.place,
      evtId: mappedEvt?.id || null,
      hasCoord: mappedEvt ? Number.isFinite(mappedEvt.lat) && Number.isFinite(mappedEvt.lng) : false,
    });
  }

  const eventsHtml = inspectorItems
    .map((item) => {
      const placeDisplay = item.place
        ? item.hasCoord
          ? item.place
          : `${item.place} (unmapped)`
        : item.hasCoord
          ? 'Embedded Coordinates'
          : 'No place recorded in GEDCOM';
      const meta = [item.date, placeDisplay].filter(Boolean).join(' · ');

      return `
        <div class="inspector-evt ${item.hasCoord ? 'clickable' : ''}" ${item.evtId ? `data-evt-id="${escapeHtml(item.evtId)}"` : ''}>
          <span class="evt-pill ${item.type}">${EVENT_LABELS[item.type]}</span>
          <div class="inspector-evt-body">
            <div class="inspector-evt-title">${escapeHtml(item.title)}</div>
            <div class="inspector-evt-meta">${escapeHtml(meta)}</div>
          </div>
        </div>
      `;
    })
    .join('');

  dom.personInspector.innerHTML = `
    <div class="inspector-name">${escapeHtml(person.fullName)}</div>
    <div class="inspector-dates">${lifeSummary}</div>
    <div class="inspector-events">
      ${eventsHtml || '<div class="muted-text">No birth, marriage, divorce, death, or burial records found.</div>'}
    </div>
    ${renderFamilyLinksSection(person)}
  `;
  dom.personInspector.hidden = false;

  dom.personInspector.querySelectorAll('.inspector-evt.clickable').forEach((row) => {
    row.addEventListener('click', () => {
      const evtId = row.getAttribute('data-evt-id');
      const evt = state.parsed.events.find((e) => e.id === evtId);
      if (evt) focusEventMarker(evt);
    });
  });

  dom.personInspector.querySelectorAll('[data-rel-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const relId = btn.getAttribute('data-rel-id');
      if (relId) selectPerson(relId, { fitJourney: true });
    });
  });
}

function focusEventMarker(evt) {
  if (evt._journeyMarker && map.hasLayer(evt._journeyMarker)) {
    map.setView(evt._journeyMarker.getLatLng(), Math.max(map.getZoom(), 11));
    evt._journeyMarker.openPopup();
    return;
  }
  const marker = state.eventMarkers.get(evt.id);
  if (!marker) {
    if (Number.isFinite(evt.lat) && Number.isFinite(evt.lng)) {
      map.setView([evt.lat, evt.lng], 12);
    }
    return;
  }
  if (state.clusterEnabled && map.hasLayer(clusterLayer)) {
    clusterLayer.zoomToShowLayer(marker, () => {
      marker.openPopup();
    });
  } else {
    map.setView(marker.getLatLng(), Math.max(map.getZoom(), 11));
    marker.openPopup();
  }
}

function clearJourney() {
  state.selectedPersonId = null;
  journeyLayer.clearLayers();
  document.getElementById('map').classList.remove('map-journey-active');
  dom.personInspector.hidden = true;
  dom.clearJourneyBtn.hidden = true;
  if (state.matchingPersonIds !== null) {
    renderMarkers({ fitToBounds: false });
  }
}

/**
 * Load and parse GEDCOM text into the application.
 */
async function loadGedcomText(text, fileName) {
  geocodeRunner.stop();
  clearJourney();
  state.searchQuery = '';
  state.matchingPersonIds = null;
  dom.searchInput.value = '';
  dom.searchResults.innerHTML = '';
  dom.searchFilterStatus.hidden = true;
  dom.clearSearchBtn.hidden = true;

  dom.fileTitle.textContent = fileName;
  dom.fileBadge.textContent = 'Parsing...';

  const parsed = parseGedcom(text, fileName);
  state.parsed = parsed;

  dom.statPeople.textContent = parsed.people.size.toLocaleString();
  dom.statFamilies.textContent = parsed.families.size.toLocaleString();

  const { unresolvedGroups, nonPlaceCount } = await resolveEventsLocally(parsed);
  state.unresolvedGroups = unresolvedGroups;
  state.nonPlaceCount = nonPlaceCount;

  dom.fileBadge.textContent = 'Loaded';
  dom.geocodeProgressWrap.hidden = true;

  renderMarkers({ fitToBounds: true });
  updateGeocodeUI();

  // Auto-geocode small queues (e.g. Kennedy GED.ged) right away
  const pendingCount = unresolvedGroups.filter((g) => !g.previouslyFailed).length;
  if (pendingCount > 0 && pendingCount <= 65) {
    startBackgroundGeocoding();
  }
}

async function startBackgroundGeocoding({ retryFailed = false } = {}) {
  if (!state.parsed || state.unresolvedGroups.length === 0) return;
  if (retryFailed) {
    await geoCache.clearFailed();
    for (const g of state.unresolvedGroups) g.previouslyFailed = false;
  }

  dom.geocodeStartBtn.disabled = true;
  dom.geocodePauseBtn.hidden = false;
  dom.geocodeProgressWrap.hidden = false;

  let dirtySinceRender = 0;

  await geocodeRunner.run(state.unresolvedGroups, {
    retryFailed,
    onProgress: ({ processed, total, succeeded, failed, currentPlace }) => {
      const pct = total > 0 ? Math.round((processed / total) * 100) : 100;
      dom.geocodeProgressFill.style.width = `${pct}%`;
      dom.geocodeProgressLabel.textContent = currentPlace
        ? `Geocoding ${processed + 1}/${total}: ${currentPlace}`
        : `Done (${succeeded} mapped, ${failed} unmapped)`;
    },
    onBatchResolved: (resolvedGroup) => {
      state.unresolvedGroups = state.unresolvedGroups.filter((g) => g.key !== resolvedGroup.key);
      dirtySinceRender++;
      if (dirtySinceRender >= (state.parsed.events.length > 500 ? 4 : 1)) {
        dirtySinceRender = 0;
        const shouldFit = state.eventMarkers.size < 5;
        renderMarkers({ fitToBounds: shouldFit });
        updateGeocodeUI();
      }
    },
    onDone: () => {
      dom.geocodePauseBtn.hidden = true;
      renderMarkers({ fitToBounds: false });
      updateGeocodeUI();
      if (dom.unmappedModal.open) renderUnmappedModal();
    },
  });
}

async function loadSample(key) {
  const path = SAMPLE_PATHS[key];
  if (!path) return;
  const label = key === 'kennedy' ? 'Kennedy GED.ged' : 'FTM Barron 2006 07 K.FBK_2023-05-15_2026-10-23.ged';
  dom.fileBadge.textContent = 'Fetching...';
  try {
    const resp = await fetch(path);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const text = await resp.text();
    await loadGedcomText(text, label);
  } catch (err) {
    dom.fileBadge.textContent = 'Error';
    alert(`Could not load sample file: ${err.message}`);
  }
}

function personMatchesQuery(person, q) {
  if (person.fullName.toLowerCase().includes(q)) return true;
  if ((person.birth?.place || '').toLowerCase().includes(q)) return true;
  if ((person.death?.place || '').toLowerCase().includes(q)) return true;
  if ((person.burial?.place || '').toLowerCase().includes(q)) return true;
  if (
    person.marriages.some(
      (m) => (m.place || '').toLowerCase().includes(q) || (m.spouseName || '').toLowerCase().includes(q)
    )
  ) {
    return true;
  }
  if (
    person.divorces.some(
      (d) => (d.place || '').toLowerCase().includes(q) || (d.spouseName || '').toLowerCase().includes(q)
    )
  ) {
    return true;
  }
  return false;
}

// Search logic (filters map markers AND lists matching people)
let searchTimer = null;
function handleSearch() {
  if (!state.parsed) return;
  const q = dom.searchInput.value.trim().toLowerCase();
  state.searchQuery = q;
  dom.searchResults.innerHTML = '';

  if (q.length < 2) {
    const hadFilter = state.matchingPersonIds !== null;
    state.matchingPersonIds = null;
    dom.searchFilterStatus.hidden = true;
    dom.clearSearchBtn.hidden = true;
    if (hadFilter) {
      renderMarkers({ fitToBounds: true });
    }
    return;
  }

  const allMatches = [];
  const matchIds = new Set();
  for (const person of state.parsed.people.values()) {
    if (personMatchesQuery(person, q)) {
      matchIds.add(person.id);
      allMatches.push(person);
    }
  }

  state.matchingPersonIds = matchIds;
  dom.clearSearchBtn.hidden = false;
  renderMarkers({ fitToBounds: matchIds.size > 0 && !state.selectedPersonId });

  dom.searchFilterStatus.textContent = `Map filtered to ${allMatches.length.toLocaleString()} matching ${
    allMatches.length === 1 ? 'person' : 'people'
  } (${state.eventMarkers.size.toLocaleString()} pins)`;
  dom.searchFilterStatus.hidden = false;

  if (allMatches.length === 0) {
    dom.searchResults.innerHTML = `<li class="muted-text" style="padding:4px 2px">No matching people or places.</li>`;
    return;
  }

  for (const person of allMatches.slice(0, 30)) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'search-result-btn';

    const bInfo = person.birth?.date ? `b. ${person.birth.date}` : '';
    const dInfo = person.death?.date ? `d. ${person.death.date}` : '';
    const spouses = person.spouses.map((s) => s.fullName).filter(Boolean);
    const spouseTxt = spouses.length ? `m. ${spouses.join(', ')}` : '';
    const sub = [bInfo, spouseTxt, dInfo].filter(Boolean).join(' · ') || 'No event dates';

    btn.innerHTML = `<strong>${escapeHtml(person.fullName)}</strong><span>${escapeHtml(sub)}</span>`;
    btn.addEventListener('click', () => selectPerson(person.id, { fitJourney: true }));
    li.appendChild(btn);
    dom.searchResults.appendChild(li);
  }
}

function clearSearch() {
  dom.searchInput.value = '';
  state.searchQuery = '';
  state.matchingPersonIds = null;
  dom.searchResults.innerHTML = '';
  dom.searchFilterStatus.hidden = true;
  dom.clearSearchBtn.hidden = true;
  renderMarkers({ fitToBounds: !state.selectedPersonId });
}

function renderUnmappedModal() {
  dom.unmappedList.innerHTML = '';
  if (state.unresolvedGroups.length === 0) {
    dom.unmappedList.innerHTML = `<p class="muted-text">All valid places have been mapped!</p>`;
    return;
  }

  const topGroups = state.unresolvedGroups.slice(0, 150);
  for (const group of topGroups) {
    const row = document.createElement('div');
    row.className = 'unmapped-row';
    const rawList = Array.from(group.rawPlaces).slice(0, 2).join(' | ');

    row.innerHTML = `
      <div class="unmapped-info">
        <strong>${escapeHtml(rawList || group.displayQuery)}</strong>
        <span>${group.events.length} event${group.events.length === 1 ? '' : 's'}${group.previouslyFailed ? ' · lookup failed' : ''}</span>
      </div>
      <input type="text" value="${escapeHtml(group.displayQuery)}" aria-label="Custom geocode query" />
      <button type="button" class="btn btn-primary btn-xs">Lookup</button>
    `;

    const input = row.querySelector('input');
    const btn = row.querySelector('button');
    btn.addEventListener('click', async () => {
      const q = input.value.trim();
      if (!q) return;
      btn.disabled = true;
      btn.textContent = '...';
      const res = await geocodeRunner.geocodeSingle(group, q);
      if (res) {
        state.unresolvedGroups = state.unresolvedGroups.filter((g) => g.key !== group.key);
        renderMarkers({ fitToBounds: false });
        updateGeocodeUI();
        renderUnmappedModal();
      } else {
        btn.disabled = false;
        btn.textContent = 'Not found';
      }
    });

    dom.unmappedList.appendChild(row);
  }
}

// Event Listeners
dom.toggleSidebarBtn.addEventListener('click', () => {
  dom.sidebar.classList.toggle('collapsed');
  setTimeout(() => map.invalidateSize(), 220);
});

dom.loadKennedyBtn.addEventListener('click', () => loadSample('kennedy'));
dom.loadBarronBtn.addEventListener('click', () => loadSample('barron'));

dom.fileInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const text = await file.text();
  await loadGedcomText(text, file.name);
  dom.fileInput.value = '';
});

// Drag & Drop .ged files
let dragCounter = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragCounter++;
  dom.dropOverlay.hidden = false;
});
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragCounter--;
  if (dragCounter <= 0) {
    dragCounter = 0;
    dom.dropOverlay.hidden = true;
  }
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragCounter = 0;
  dom.dropOverlay.hidden = true;
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  const text = await file.text();
  await loadGedcomText(text, file.name);
});

// Filters
dom.clusterToggle.addEventListener('change', () => {
  state.clusterEnabled = dom.clusterToggle.checked;
  renderMarkers({ fitToBounds: false });
});

for (const [el, key] of [
  [dom.filterBirt, 'BIRT'],
  [dom.filterMarr, 'MARR'],
  [dom.filterDiv, 'DIV'],
  [dom.filterDeat, 'DEAT'],
  [dom.filterBuri, 'BURI'],
]) {
  el.addEventListener('change', () => {
    state.filters[key] = el.checked;
    renderMarkers({ fitToBounds: false });
  });
}

function updateYearFilter() {
  const minVal = dom.yearMin.value.trim();
  const maxVal = dom.yearMax.value.trim();
  state.filters.yearMin = minVal ? parseInt(minVal, 10) : null;
  state.filters.yearMax = maxVal ? parseInt(maxVal, 10) : null;
  state.filters.includeUndated = dom.includeUndated.checked;
  renderMarkers({ fitToBounds: false });
}

dom.yearMin.addEventListener('input', updateYearFilter);
dom.yearMax.addEventListener('input', updateYearFilter);
dom.includeUndated.addEventListener('change', updateYearFilter);
dom.yearResetBtn.addEventListener('click', () => {
  dom.yearMin.value = '';
  dom.yearMax.value = '';
  dom.includeUndated.checked = true;
  updateYearFilter();
});

dom.searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(handleSearch, 140);
});

dom.clearSearchBtn.addEventListener('click', clearSearch);
dom.clearJourneyBtn.addEventListener('click', clearJourney);

dom.geocodeStartBtn.addEventListener('click', () => startBackgroundGeocoding());
dom.geocodePauseBtn.addEventListener('click', () => geocodeRunner.stop());

dom.viewUnmappedBtn.addEventListener('click', () => {
  renderUnmappedModal();
  dom.unmappedModal.showModal();
});
dom.closeUnmappedBtn.addEventListener('click', () => dom.unmappedModal.close());
dom.retryFailedBtn.addEventListener('click', () => {
  dom.unmappedModal.close();
  startBackgroundGeocoding({ retryFailed: true });
});

dom.basemapSelect.addEventListener('change', () => setBasemap(dom.basemapSelect.value));
dom.fitBoundsBtn.addEventListener('click', () => {
  const pts = [];
  for (const m of state.eventMarkers.values()) pts.push(m.getLatLng());
  if (pts.length > 0) map.fitBounds(L.latLngBounds(pts), { padding: [45, 45], maxZoom: 12 });
});

// Cache export/import/clear
dom.exportCacheBtn.addEventListener('click', () => {
  const blob = new Blob([geoCache.exportJSON()], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'gedcom-atlas-geocache.json';
  a.click();
  URL.revokeObjectURL(a.href);
});

dom.importCacheInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const count = await geoCache.importJSON(await file.text());
    if (state.parsed) {
      const { unresolvedGroups, nonPlaceCount } = await resolveEventsLocally(state.parsed);
      state.unresolvedGroups = unresolvedGroups;
      state.nonPlaceCount = nonPlaceCount;
      renderMarkers({ fitToBounds: false });
      updateGeocodeUI();
    } else {
      dom.cacheBadge.textContent = `${geoCache.size().toLocaleString()} cached`;
    }
    alert(`Imported ${count} cached places.`);
  } catch (err) {
    alert(`Invalid cache JSON: ${err.message}`);
  }
  dom.importCacheInput.value = '';
});

dom.clearCacheBtn.addEventListener('click', async () => {
  if (!confirm('Clear all cached geocoded coordinates in this browser?')) return;
  await geoCache.clearAll();
  dom.cacheBadge.textContent = '0 cached';
  if (state.parsed) {
    const { unresolvedGroups, nonPlaceCount } = await resolveEventsLocally(state.parsed);
    state.unresolvedGroups = unresolvedGroups;
    state.nonPlaceCount = nonPlaceCount;
    renderMarkers({ fitToBounds: false });
    updateGeocodeUI();
  }
});

// Initialize cache badge and auto-load Kennedy sample on first visit
(async () => {
  await geoCache.readyPromise;
  dom.cacheBadge.textContent = `${geoCache.size().toLocaleString()} cached`;
  loadSample('kennedy');
})();
