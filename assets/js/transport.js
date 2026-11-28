/* Logicop — Prix de transport. Géocode une ville via l'API adresse.data.gouv.fr,
   puis détermine la zone (polygone KML) et affiche le tarif configuré par l'admin. */

(function () {
  'use strict';

  const el = (id) => document.getElementById(id);

  const toolTitle = el('toolTitle');
  const toolBrandLogo = el('toolBrandLogo');
  const toolDesc = el('toolDesc');
  const notFoundStep = el('notFoundStep');
  const mainSteps = el('mainSteps');
  const searchInput = el('searchInput');
  const resultCard = el('resultCard');
  const resultVille = el('resultVille');
  const resultZone = el('resultZone');
  const searchStatus = el('searchStatus');

  const adminPanel = el('adminPanel');
  const zonesBody = el('zonesBody');
  const btnSaveConfig = el('btnSaveConfig');
  const saveStatus = el('saveStatus');

  const state = {
    tool: null,
    polygons: null,
    prices: {},
    pricesTech: {},
    isAdmin: false,
  };

  // ── Point-in-polygon (ray casting) ─────────────────────────────────
  function pointInPolygon(lng, lat, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i][0], yi = poly[i][1];
      const xj = poly[j][0], yj = poly[j][1];
      if ((yi > lat) !== (yj > lat) && lng < (xj - xi) * (lat - yi) / (yj - yi) + xi) {
        inside = !inside;
      }
    }
    return inside;
  }

  function polyArea(poly) {
    let area = 0;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      area += (poly[j][0] + poly[i][0]) * (poly[j][1] - poly[i][1]);
    }
    return Math.abs(area / 2);
  }

  const CITY_ZONES = [
    { zone: 'Lucé - Luisant', cities: ['lucé', 'luce', 'luisant'] },
    { zone: 'Chartres Agglo', cities: ['chartres', 'mainvilliers', 'lèves', 'leves', 'le coudray', 'champhol'] },
  ];

  function normalize(s) { return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase(); }

  function findCityZone(cityName) {
    const n = normalize(cityName);
    for (const cz of CITY_ZONES) {
      if (cz.cities.some((c) => n === normalize(c))) return cz.zone;
    }
    return null;
  }

  function findZone(lng, lat, city) {
    const cityZone = findCityZone(city || '');
    if (cityZone) return cityZone;

    if (!state.polygons) return null;
    let best = null;
    let bestArea = Infinity;
    for (const [zoneName, polys] of Object.entries(state.polygons)) {
      for (const poly of polys) {
        if (pointInPolygon(lng, lat, poly)) {
          const area = polyArea(poly);
          if (area < bestArea) { bestArea = area; best = zoneName; }
        }
      }
    }
    return best;
  }


  // ── Carte interactive (Leaflet) ────────────────────────────────────
  // Zones dessinées à partir des mêmes contours que ceux qui servent à trouver la zone.
  const map = { leaflet: null, layers: {}, marker: null, labels: [] };
  const PIN_SVG = '<svg viewBox="0 0 34 44" aria-hidden="true"><path d="M17 1C8.2 1 1 8 1 16.7 1 28.5 17 43 17 43s16-14.5 16-26.3C33 8 25.8 1 17 1z" fill="#c30d26" stroke="#2a2a2a" stroke-width="2"/><circle cx="17" cy="16.5" r="5.5" fill="#fff"/></svg>';

  // « Zone 4-D » -> « Zone D » à l'affichage ; le nom complet reste la clé des tarifs enregistrés.
  function displayZone(name) {
    const m = String(name || '').match(/^Zone\s*\d+\s*-\s*([A-Z])$/i);
    return m ? 'Zone ' + m[1].toUpperCase() : name;
  }
  function zoneLetter(name) {
    const m = String(name || '').match(/-\s*([A-Z])$/i);
    return m ? m[1].toUpperCase() : '';
  }
  function priceHtml(v) { return `<b class="map-price">${escHtml(fmtPrice(v))}</b>`; }

  function fmtPrice(v) { return (v !== undefined && v !== '') ? v + ' €' : 'non configuré'; }
  function escHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  function initMap() {
    const box = el('zonesMap');
    if (!box || !window.L || !state.polygons) return;
    const L = window.L;
    map.leaflet = L.map(box, { scrollWheelZoom: true, zoomControl: true });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }).addTo(map.leaflet);

    // Les plus grandes zones d'abord, pour que les plus petites restent cliquables par-dessus.
    const entries = Object.entries(state.polygons)
      .map(([name, polys]) => ({ name, polys, area: Math.max(...polys.map(polyArea)) }))
      .sort((a, b) => b.area - a.area);
    const all = [];
    entries.forEach((z, i) => {
      const t = entries.length > 1 ? i / (entries.length - 1) : 1;      // 0 = la plus grande, 1 = la plus petite
      const latlngs = z.polys.map((poly) => poly.map(([lng, lat]) => [lat, lng]));
      latlngs.forEach((ring) => ring.forEach((p) => all.push(p)));
      const layer = L.polygon(latlngs, {
        color: '#2a2a2a', weight: 1, opacity: 0.5,
        fillColor: '#c30d26', fillOpacity: 0.015 + 0.01 * t,   // zones concentriques : voiles très légers qui se cumulent
      }).addTo(map.leaflet);
      layer.bindTooltip(
        `<strong>${escHtml(displayZone(z.name))}</strong><br>Transport PL : ${priceHtml(state.prices[z.name])}<br>Déplacement tech. : ${priceHtml(state.pricesTech[z.name])}`,
        { sticky: true, className: 'zone-tip' }
      );
      map.layers[z.name] = layer;
    });
    // Lettre de chaque zone, posée en ligne au milieu de son anneau, au-dessus du centre.
    const pts = (z) => z.polys.flat();
    const inner = entries[entries.length - 1];
    const cLng = (Math.min(...pts(inner).map((p) => p[0])) + Math.max(...pts(inner).map((p) => p[0]))) / 2;
    const cLat = (Math.min(...pts(inner).map((p) => p[1])) + Math.max(...pts(inner).map((p) => p[1]))) / 2;
    const radLat = (z) => Math.max(...pts(z).map((p) => p[1])) - cLat;
    const byInner = entries.slice().reverse();                     // A (centre) -> L (extérieur)
    byInner.forEach((z, i) => {
      const letter = zoneLetter(z.name);
      if (!letter) return;
      let lat = cLat, lng = cLng;
      if (i > 0) {
        const prev = byInner[i - 1];
        lat = cLat + (radLat(z) + radLat(prev)) / 2;              // en ligne, au-dessus du centre
      }
      map.labels.push(L.marker([lat, lng], {
        interactive: false, keyboard: false,
        icon: L.divIcon({ className: 'zone-label', html: escHtml(letter), iconSize: [24, 24], iconAnchor: [12, 12] })
      }).addTo(map.leaflet));
    });
    map.leaflet.on('zoomend', layoutLabels);

    if (all.length) map.leaflet.fitBounds(all, { padding: [12, 12] });
    layoutLabels();
  }

  // En dézoomant fort, une lettre qui toucherait une autre est masquée ; elle revient en zoomant.
  function layoutLabels() {
    if (!map.leaflet) return;
    const shown = [];
    map.labels.forEach((m) => {                                     // A d'abord : elle reste toujours visible
      const p = map.leaflet.latLngToContainerPoint(m.getLatLng());
      const show = shown.every((q) => Math.hypot(q.x - p.x, q.y - p.y) >= 26);
      const node = m.getElement();
      if (node) node.style.display = show ? '' : 'none';
      if (show) shown.push(p);
    });
  }


  function showOnMap(label, lng, lat, zone) {
    if (!map.leaflet) return;
    const L = window.L;
    Object.entries(map.layers).forEach(([name, layer]) => {
      const base = layer.options.baseFill === undefined ? (layer.options.baseFill = layer.options.fillOpacity) : layer.options.baseFill;
      layer.setStyle(name === zone
        ? { weight: 3, opacity: 1, color: '#c30d26', fillOpacity: 0.16 }
        : { weight: 1, opacity: 0.5, color: '#2a2a2a', fillOpacity: base });
    });
    if (zone && map.layers[zone]) map.layers[zone].bringToFront();
    if (map.marker) map.marker.remove();
    const icon = L.divIcon({ className: 'bm-pin', html: PIN_SVG, iconSize: [34, 44], iconAnchor: [17, 43], popupAnchor: [0, -40] });
    const zoneLine = zone
      ? `${escHtml(displayZone(zone))}<br>Transport PL : ${priceHtml(state.prices[zone])}<br>Déplacement tech. : ${priceHtml(state.pricesTech[zone])}`
      : 'Hors zone de livraison';
    map.marker = L.marker([lat, lng], { icon, zIndexOffset: 1000, keyboard: false, title: label })
      .addTo(map.leaflet)
      .bindPopup(`<strong>${escHtml(label)}</strong><br>${zoneLine}`);
    map.leaflet.invalidateSize();
    map.leaflet.flyTo([lat, lng], 11, { duration: 0.8 });
    map.marker.openPopup();
  }

  // ── Géocodage via API adresse.data.gouv.fr ─────────────────────────
  let debounceTimer = null;

  searchInput.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    const q = searchInput.value.trim();
    if (q.length < 2) { resultCard.hidden = true; searchStatus.textContent = ''; return; }
    debounceTimer = setTimeout(() => geocodeAndFind(q), 300);
  });

  function showResult(label, city, lng, lat) {
    const zone = findZone(lng, lat, city);
    if (!zone) {
      searchStatus.className = 'status show warn';
      searchStatus.textContent = `${label} — cette adresse ne se situe dans aucune zone de livraison.`;
      showOnMap(label, lng, lat, null);
      return;
    }
    const pricePL = state.prices[zone];
    const priceTech = state.pricesTech[zone];
    resultVille.textContent = label;
    resultZone.textContent = displayZone(zone);
    el('resultPrixPL').textContent = (pricePL !== undefined && pricePL !== '') ? pricePL + ' €' : 'Non configuré';
    el('resultPrixTech').textContent = (priceTech !== undefined && priceTech !== '') ? priceTech + ' €' : 'Non configuré';
    resultCard.hidden = false;
    searchStatus.textContent = '';
    searchStatus.className = 'status';
    showOnMap(label, lng, lat, zone);
  }

  async function geocodeAndFind(query) {
    resultCard.hidden = true;
    searchStatus.className = 'status show';
    searchStatus.textContent = 'Recherche en cours…';
    try {
      const isPostalCode = /^\d{5}$/.test(query.trim());

      if (isPostalCode) {
        const resp = await fetch(`https://geo.api.gouv.fr/communes?codePostal=${query.trim()}&fields=nom,centre&format=json`);
        const communes = await resp.json();
        if (communes.length === 0) {
          searchStatus.className = 'status show warn';
          searchStatus.textContent = 'Aucune commune trouvée pour ce code postal.';
          return;
        }
        if (communes.length === 1) {
          const c = communes[0];
          const [lng, lat] = c.centre.coordinates;
          showResult(`${c.nom} (${query.trim()})`, c.nom, lng, lat);
          return;
        }
        searchStatus.textContent = '';
        searchStatus.className = 'status';
        resultsList.innerHTML = '';
        searchResults.hidden = false;
        resultCard.hidden = true;
        communes.sort((a, b) => a.nom.localeCompare(b.nom));
        communes.forEach((c) => {
          const btn = document.createElement('button');
          btn.className = 'secondary';
          btn.style.margin = '3px';
          btn.textContent = c.nom;
          btn.addEventListener('click', () => {
            searchResults.hidden = true;
            const [lng, lat] = c.centre.coordinates;
            showResult(`${c.nom} (${query.trim()})`, c.nom, lng, lat);
          });
          resultsList.appendChild(btn);
        });
        return;
      }

      const resp = await fetch(`https://api-adresse.data.gouv.fr/search/?q=${encodeURIComponent(query)}&limit=1&type=municipality`);
      const data = await resp.json();
      if (!data.features || !data.features.length) {
        const resp2 = await fetch(`https://api-adresse.data.gouv.fr/search/?q=${encodeURIComponent(query)}&limit=1`);
        const data2 = await resp2.json();
        if (!data2.features || !data2.features.length) {
          searchStatus.className = 'status show warn';
          searchStatus.textContent = 'Aucune ville trouvée pour cette recherche.';
          return;
        }
        const f = data2.features[0];
        showResult(f.properties.label, f.properties.city || '', f.geometry.coordinates[0], f.geometry.coordinates[1]);
        return;
      }
      const feature = data.features[0];
      const [lng, lat] = feature.geometry.coordinates;
      const label = feature.properties.label;
      const city = feature.properties.city || feature.properties.name || '';
      searchResults.hidden = true;
      showResult(label, city, lng, lat);
    } catch (err) {
      console.error(err);
      searchStatus.className = 'status show err';
      searchStatus.textContent = 'Erreur lors de la recherche : ' + err.message;
    }
  }


  // ── Admin : tarifs par zone ────────────────────────────────────────
  function renderZonePrices() {
    zonesBody.innerHTML = '';
    const polyZones = Object.keys(state.polygons || {}).sort((a, b) => (parseInt(a.match(/\d+/)) || 0) - (parseInt(b.match(/\d+/)) || 0));
    const cityZoneNames = CITY_ZONES.map((cz) => cz.zone);
    const zoneNames = [...cityZoneNames, ...polyZones];
    zoneNames.forEach((name) => {
      const tr = document.createElement('tr');
      const tdName = document.createElement('td');
      tdName.textContent = displayZone(name);
      tdName.style.fontWeight = '600';

      const tdPL = document.createElement('td');
      const inputPL = document.createElement('input');
      inputPL.type = 'text';
      inputPL.value = state.prices[name] || '';
      inputPL.placeholder = '0';
      inputPL.addEventListener('input', () => { state.prices[name] = inputPL.value.trim(); });
      tdPL.appendChild(inputPL);

      const tdTech = document.createElement('td');
      const inputTech = document.createElement('input');
      inputTech.type = 'text';
      inputTech.value = state.pricesTech[name] || '';
      inputTech.placeholder = '0';
      inputTech.addEventListener('input', () => { state.pricesTech[name] = inputTech.value.trim(); });
      tdTech.appendChild(inputTech);

      tr.append(tdName, tdPL, tdTech);
      zonesBody.appendChild(tr);
    });
  }

  function showSaveStatus(type, msg) {
    saveStatus.className = 'status show ' + type;
    saveStatus.textContent = msg;
  }

  btnSaveConfig.addEventListener('click', async () => {
    // Relecture de la config actuelle : ne pas effacer l'organisation des transports enregistrée entre-temps.
    const { data: fresh } = await supabaseClient.from('tools').select('config').eq('id', state.tool.id).single();
    const config = { ...((fresh && fresh.config) || state.tool.config), prices: state.prices, pricesTech: state.pricesTech };
    const { error } = await supabaseClient.from('tools')
      .update({ config, updated_at: new Date().toISOString() })
      .eq('id', state.tool.id);
    if (error) { showSaveStatus('err', 'Erreur : ' + error.message); return; }
    state.tool.config = config;
    showSaveStatus('ok', 'Tarifs enregistrés.');
  });

  // ── Init ────────────────────────────────────────────────────────────
  (async function init() {
    const session = await requireSession('../pages/login.html');
    if (!session) return;
    renderNavAccount('navAccount', '../pages/');

    const profile = await loadCurrentProfile();
    state.isAdmin = !!(profile && profile.is_admin);

    const toolId = new URLSearchParams(location.search).get('tool');
    if (!toolId) { notFoundStep.hidden = false; return; }

    const { data: tool, error } = await supabaseClient.from('tools').select('*').eq('id', toolId).single();
    if (error || !tool) { notFoundStep.hidden = false; return; }

    state.tool = tool;
    toolTitle.textContent = tool.name;
    toolDesc.textContent = tool.description || '';


    state.prices = tool.config.prices || {};
    state.pricesTech = tool.config.pricesTech || {};

    state.polygons = window.TRANSPORT_ZONES || null;
    if (!state.polygons) {
      const s = el('searchStatus');
      s.className = 'status show err';
      s.textContent = 'Erreur : données de zones non chargées.';
    }

    if (state.isAdmin) {
      adminPanel.hidden = false;
      renderZonePrices();
    }

    mainSteps.hidden = false;
    initMap();   // après l'affichage : la carte a besoin de sa vraie taille
  })();
})();
