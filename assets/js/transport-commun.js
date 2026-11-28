/* Logicop — éléments communs à « Organiser un transport » (outil) et à ses paramètres (page admin).
   - Paramètres stockés dans tools.config.fleet de l'outil Transport :
     { depot: {label,lng,lat}, durations: {load,unloadDepot,deliver,pickup},
       types: [{id,name,scale}]            — scale = places occupées sur 10 (ex. 3 = 3/10 d'un camion standard)
       trucks: [{id,name,places,avoidHighways,avoidTolls}] } — places = 10 pour un camion standard
   - Recherche d'adresse (Géoplateforme IGN, repli sur l'API adresse) avec liste de suggestions. */

(function () {
  'use strict';

  const DEFAULT_DURATIONS = { load: 10, unloadDepot: 10, deliver: 20, pickup: 20 };
  // Échelle d'un type : places sur 10, décimales acceptées (virgule ou point), ex. « 3,33 » = un tiers.
  function parseScale(v) {
    const n = Number(String(v == null ? '' : v).replace(',', '.').trim());
    if (!isFinite(n) || n <= 0) return 0;
    return Math.min(10, Math.max(0.1, Math.round(n * 100) / 100));
  }
  const fmtScale = (n) => String(Math.round(n * 100) / 100).replace('.', ',');
  const uid = () => Math.random().toString(36).slice(2, 10);

  // Point de départ provisoire tant que l'adresse de Beauce Matériel n'est pas renseignée : centre de la zone A.
  function defaultDepot() {
    const zones = window.TRANSPORT_ZONES || {};
    const name = Object.keys(zones).find((n) => /-A$/.test(n)) || Object.keys(zones)[0];
    if (!name) return { label: 'Beauce Matériel (adresse à renseigner)', lng: 1.4, lat: 48.5 };
    const pts = zones[name].flat();
    const lngs = pts.map((p) => p[0]), lats = pts.map((p) => p[1]);
    return {
      label: 'Beauce Matériel (adresse à renseigner)',
      lng: (Math.min(...lngs) + Math.max(...lngs)) / 2,
      lat: (Math.min(...lats) + Math.max(...lats)) / 2,
    };
  }

  function normalizeFleet(f) {
    f = f || {};
    const trucks = Array.isArray(f.trucks) && f.trucks.length
      ? f.trucks.map((t) => {
          return {
            id: t.id || uid(),
            name: t.name || 'Camion',
            places: Math.max(1, Math.floor(Number(t.places) || 10)),
            avoidHighways: !!t.avoidHighways,
            avoidTolls: !!t.avoidTolls,
          };
        })
      : [{ id: uid(), name: 'Camion 1', places: 10, avoidHighways: false, avoidTolls: false }];
    // Types de machines (l'ancien format, une simple liste de noms, est ignoré).
    const types = Array.isArray(f.types)
      ? f.types.filter((x) => x && typeof x === 'object' && x.name)
          .map((x) => ({ id: x.id || uid(), name: String(x.name), scale: parseScale(x.scale) || 5 }))
      : [];
    return {
      configured: !!(f.trucks && f.trucks.length),
      depot: f.depot && isFinite(f.depot.lat) && isFinite(f.depot.lng) ? f.depot : defaultDepot(),
      durations: Object.assign({}, DEFAULT_DURATIONS, f.durations || {}),
      types,
      trucks,
    };
  }
  // Version enregistrée (sans les champs calculés).
  function fleetToSave(f) {
    return {
      depot: f.depot,
      durations: f.durations,
      types: f.types.map((x) => ({ id: x.id, name: x.name, scale: x.scale })),
      trucks: f.trucks.map((t) => ({ id: t.id, name: t.name, places: t.places, avoidHighways: t.avoidHighways, avoidTolls: t.avoidTolls })),
    };
  }

  async function geocode(q, near) {
    const nearQs = near && isFinite(near.lat) ? `&lat=${near.lat.toFixed(4)}&lon=${near.lng.toFixed(4)}` : '';
    const urls = [
      'https://data.geopf.fr/geocodage/search?limit=6' + nearQs + '&q=' + encodeURIComponent(q),
      'https://api-adresse.data.gouv.fr/search/?limit=6' + nearQs + '&q=' + encodeURIComponent(q),
    ];
    for (const url of urls) {
      try {
        const r = await fetch(url);
        if (!r.ok) continue;
        const j = await r.json();
        return (j.features || []).map((ft) => ({ label: ft.properties.label, type: ft.properties.type || '', lng: ft.geometry.coordinates[0], lat: ft.geometry.coordinates[1] }));
      } catch (e) { /* source suivante */ }
    }
    return [];
  }

  // Champ adresse avec suggestions. onPick(null) quand le texte est modifié sans choisir.
  // La liste est posée par-dessus la page (position fixe, rattachée à <body>) : elle n'est jamais
  // coupée par le cadre d'une section, même sur la dernière ligne, et défile si elle est longue.
  function attachAddress(wrap, input, initial, onPick, getNear) {
    input.value = initial ? initial.label : '';
    wrap.classList.toggle('ok', !!initial);
    let timer = null, list = null;
    const place = () => {
      if (!list) return;
      const r = input.getBoundingClientRect();
      const below = window.innerHeight - r.bottom - 8, above = r.top - 8;
      const up = below < 160 && above > below;
      const maxH = Math.max(120, Math.min(280, up ? above : below));
      Object.assign(list.style, {
        position: 'fixed', left: r.left + 'px', width: r.width + 'px', right: 'auto', zIndex: 3000,
        maxHeight: maxH + 'px', overflowY: 'auto',
        top: up ? 'auto' : r.bottom + 'px', bottom: up ? (window.innerHeight - r.top) + 'px' : 'auto',
      });
    };
    const onMove = (e) => { if (list && !(e.target && list.contains && list.contains(e.target))) place(); };
    const close = () => {
      if (!list) return;
      list.remove(); list = null;
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
    const pick = (r) => { input.value = r.label; wrap.classList.add('ok'); close(); onPick(r); };
    input.addEventListener('input', () => {
      wrap.classList.remove('ok');
      onPick(null);
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 3) { close(); return; }
      timer = setTimeout(async () => {
        const res = await geocode(q, getNear ? getNear() : null);
        if (input.value.trim() !== q) return;
        close();
        if (!res.length) return;
        list = document.createElement('div');
        list.className = 'addr-list';
        res.forEach((r) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = r.label;
          b.addEventListener('mousedown', (e) => e.preventDefault());
          b.addEventListener('click', () => pick(r));
          list.appendChild(b);
        });
        document.body.appendChild(list);
        place();
        window.addEventListener('scroll', onMove, true);
        window.addEventListener('resize', onMove);
      }, 300);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && list && list.firstChild) { e.preventDefault(); list.firstChild.click(); }
      if (e.key === 'Escape') close();
    });
    input.addEventListener('blur', (e) => {
      if (list && list.contains(e.relatedTarget)) return;
      setTimeout(() => { if (list && !list.contains(document.activeElement)) close(); }, 150);
    });
  }

  window.LogicopTransport = { normalizeFleet, fleetToSave, defaultDepot, geocode, attachAddress, uid, parseScale, fmtScale };
})();
