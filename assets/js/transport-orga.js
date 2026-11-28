/* Logicop — Organiser un transport (rattaché à l'outil Tarifs Transport).
   - Paramètres (dépôt, durées, types de machines, camions) stockés dans tools.config.fleet.
   - Itinéraires via OpenRouteService, appelé à travers la fonction Supabase « ors-proxy »
     (la clé ORS n'apparaît jamais dans le site).
   - L'optimisation (ordre des arrêts, retours au dépôt, chargement) est calculée ici. */

(function () {
  'use strict';

  const el = (id) => document.getElementById(id);
  const uid = () => Math.random().toString(36).slice(2, 10);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const EPS = 1e-9;

  const DEFAULT_TYPES = ['Chariot ≤ 3,5 t', 'Chariot 4 à 5 t', 'Chariot > 5 t', 'Nacelle', 'Mini-pelle', 'Transpalette / gerbeur'];
  const DEFAULT_DURATIONS = { load: 10, unloadDepot: 10, deliver: 20, pickup: 20 };

  const state = {
    tool: null,
    toolId: null,
    canEdit: false,
    fleet: null,
    day: { truckId: null, start: '07:30', end: '17:30', avoidHighways: false, avoidTolls: false },
    tasks: [],
    routeMap: null,
  };

  // ── Valeurs par défaut ────────────────────────────────────────────────
  function defaultDepot() {
    const zones = window.TRANSPORT_ZONES || {};
    const name = Object.keys(zones).find((n) => /-A$/.test(n)) || Object.keys(zones)[0];
    if (!name) return { label: 'Dépôt', lng: 1.4, lat: 48.5 };
    const pts = zones[name].flat();
    const lngs = pts.map((p) => p[0]), lats = pts.map((p) => p[1]);
    return {
      label: 'Dépôt (centre de la zone A, à préciser)',
      lng: (Math.min(...lngs) + Math.max(...lngs)) / 2,
      lat: (Math.min(...lats) + Math.max(...lats)) / 2,
    };
  }

  function normalizeFleet(f) {
    f = f || {};
    return {
      depot: f.depot && isFinite(f.depot.lat) && isFinite(f.depot.lng) ? f.depot : defaultDepot(),
      types: Array.isArray(f.types) && f.types.length ? f.types.slice() : DEFAULT_TYPES.slice(),
      trucks: Array.isArray(f.trucks) && f.trucks.length
        ? f.trucks.map((t) => ({ id: t.id || uid(), name: t.name || 'Camion', caps: t.caps || {}, avoidHighways: !!t.avoidHighways, avoidTolls: !!t.avoidTolls }))
        : [{ id: uid(), name: 'Camion 1', caps: { 'Chariot ≤ 3,5 t': 2, 'Chariot 4 à 5 t': 1 }, avoidHighways: false, avoidTolls: false }],
      durations: Object.assign({}, DEFAULT_DURATIONS, f.durations || {}),
    };
  }

  // ── Sauvegarde locale de la journée en cours (confort uniquement) ─────
  const dayKey = () => 'logicop_orga_' + state.toolId;
  function saveDay() {
    try { localStorage.setItem(dayKey(), JSON.stringify({ day: state.day, tasks: state.tasks })); } catch (e) { /* stockage indisponible */ }
  }
  function loadDay() {
    try {
      const raw = JSON.parse(localStorage.getItem(dayKey()) || 'null');
      if (raw && raw.day) Object.assign(state.day, raw.day);
      if (raw && Array.isArray(raw.tasks)) state.tasks = raw.tasks;
    } catch (e) { /* stockage indisponible */ }
  }

  // ── Géocodage (Géoplateforme IGN, repli sur l'API adresse) ────────────
  async function geocode(q) {
    // Les adresses proches du dépôt passent en premier.
    const dp = (state.fleet && state.fleet.depot) || defaultDepot();
    const near = `&lat=${dp.lat.toFixed(4)}&lon=${dp.lng.toFixed(4)}`;
    const urls = [
      'https://data.geopf.fr/geocodage/search?limit=6' + near + '&q=' + encodeURIComponent(q),
      'https://api-adresse.data.gouv.fr/search/?limit=6' + near + '&q=' + encodeURIComponent(q),
    ];
    for (const url of urls) {
      try {
        const r = await fetch(url);
        if (!r.ok) continue;
        const j = await r.json();
        return (j.features || []).map((f) => ({ label: f.properties.label, lng: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] }));
      } catch (e) { /* on essaie la source suivante */ }
    }
    return [];
  }

  // Champ adresse avec suggestions. onPick(null) quand le texte est modifié sans choix.
  function attachAddress(wrap, input, initial, onPick) {
    input.value = initial ? initial.label : '';
    wrap.classList.toggle('ok', !!initial);
    let timer = null, list = null;
    const close = () => { if (list) { list.remove(); list = null; } };
    const pick = (r) => { input.value = r.label; wrap.classList.add('ok'); close(); onPick(r); };
    input.addEventListener('input', () => {
      wrap.classList.remove('ok');
      onPick(null);
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 3) { close(); return; }
      timer = setTimeout(async () => {
        const res = await geocode(q);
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
        wrap.appendChild(list);
      }, 300);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && list && list.firstChild) { e.preventDefault(); list.firstChild.click(); }
      if (e.key === 'Escape') close();
    });
    wrap.addEventListener('focusout', (e) => { if (!wrap.contains(e.relatedTarget)) setTimeout(close, 120); });
  }

  // ── Formats ───────────────────────────────────────────────────────────
  const toMin = (hhmm) => { const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || ''); return m ? (+m[1]) * 60 + (+m[2]) : 450; };
  function clock(startMin, sec) {
    const m = Math.round(startMin + sec / 60);
    return String(Math.floor(m / 60) % 24).padStart(2, '0') + 'h' + String(m % 60).padStart(2, '0');
  }
  function dur(sec) {
    const m = Math.round(sec / 60);
    if (m < 60) return m + ' min';
    return Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0');
  }
  const km = (m) => (m / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 0 }) + ' km';

  function currentTruck() {
    return state.fleet.trucks.find((t) => t.id === state.day.truckId) || state.fleet.trucks[0];
  }
  // Part du plateau occupée par une machine de ce type (1 = camion plein), ou null si impossible.
  function share(truck, type) {
    const n = Number(truck.caps[type]) || 0;
    return n > 0 ? 1 / n : null;
  }
  function machineName(t, i) { return (t.machine || '').trim() || (t.type ? t.type : 'Machine ' + (i + 1)); }

  // ── 1. Journée ────────────────────────────────────────────────────────
  function renderDay() {
    const sel = el('truckSelect');
    sel.innerHTML = state.fleet.trucks.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('');
    if (!state.fleet.trucks.some((t) => t.id === state.day.truckId)) state.day.truckId = state.fleet.trucks[0].id;
    sel.value = state.day.truckId;
    el('startTime').value = state.day.start;
    el('endTime').value = state.day.end;
    el('avoidHighways').checked = !!state.day.avoidHighways;
    el('avoidTolls').checked = !!state.day.avoidTolls;
    renderCapsHint();
  }
  function renderCapsHint() {
    const t = currentTruck();
    const parts = state.fleet.types.filter((ty) => Number(t.caps[ty]) > 0).map((ty) => `${t.caps[ty]} × ${esc(ty)}`);
    el('truckCapsHint').innerHTML = parts.length
      ? `<b>${esc(t.name)}</b> peut porter : ${parts.join(' <i>ou</i> ')}.`
      : `<b>${esc(t.name)}</b> n'a encore aucune capacité renseignée : complétez les paramètres en bas de page.`;
  }
  el('truckSelect').addEventListener('change', (e) => {
    state.day.truckId = e.target.value;
    const t = currentTruck();
    state.day.avoidHighways = t.avoidHighways;
    state.day.avoidTolls = t.avoidTolls;
    el('avoidHighways').checked = t.avoidHighways;
    el('avoidTolls').checked = t.avoidTolls;
    renderCapsHint();
    saveDay();
  });
  el('startTime').addEventListener('change', (e) => { state.day.start = e.target.value; saveDay(); });
  el('endTime').addEventListener('change', (e) => { state.day.end = e.target.value; saveDay(); });
  el('avoidHighways').addEventListener('change', (e) => { state.day.avoidHighways = e.target.checked; saveDay(); });
  el('avoidTolls').addEventListener('change', (e) => { state.day.avoidTolls = e.target.checked; saveDay(); });

  // ── 2. Machines ───────────────────────────────────────────────────────
  function renderTasks() {
    const body = el('tasksBody');
    body.innerHTML = '';
    if (!state.tasks.length) {
      body.innerHTML = '<tr><td colspan="5" class="hint" style="padding:16px;">Ajoutez une livraison ou une reprise.</td></tr>';
      return;
    }
    state.tasks.forEach((task, i) => {
      const tr = document.createElement('tr');
      const typeOpts = ['<option value="">— type —</option>']
        .concat(state.fleet.types.map((ty) => `<option${ty === task.type ? ' selected' : ''}>${esc(ty)}</option>`));
      if (task.type && !state.fleet.types.includes(task.type)) typeOpts.push(`<option selected>${esc(task.type)}</option>`);
      tr.innerHTML = `
        <td><select class="op ${task.op === 'pickup' ? 'op-pickup' : 'op-deliver'}" aria-label="Opération">
          <option value="deliver"${task.op === 'deliver' ? ' selected' : ''}>Livraison</option>
          <option value="pickup"${task.op === 'pickup' ? ' selected' : ''}>Reprise</option></select></td>
        <td><input type="text" class="machine" placeholder="ex : FG25 n° 1234" aria-label="Machine" value="${esc(task.machine || '')}"></td>
        <td><select class="type" aria-label="Type de machine">${typeOpts.join('')}</select></td>
        <td><div class="addr-wrap"><input type="text" class="addr" placeholder="Adresse du client" aria-label="Adresse" autocomplete="off"></div></td>
        <td><button type="button" class="secondary del" title="Supprimer la ligne" aria-label="Supprimer la ligne">✕</button></td>`;
      const opSel = tr.querySelector('.op');
      opSel.addEventListener('change', () => {
        task.op = opSel.value;
        opSel.className = 'op ' + (task.op === 'pickup' ? 'op-pickup' : 'op-deliver');
        saveDay();
      });
      tr.querySelector('.machine').addEventListener('input', (e) => { task.machine = e.target.value; saveDay(); });
      tr.querySelector('.type').addEventListener('change', (e) => { task.type = e.target.value; saveDay(); });
      attachAddress(tr.querySelector('.addr-wrap'), tr.querySelector('.addr'), task.addr, (r) => { task.addr = r; saveDay(); });
      tr.querySelector('.del').addEventListener('click', () => { state.tasks.splice(i, 1); saveDay(); renderTasks(); });
      body.appendChild(tr);
    });
  }
  function addTask(op) {
    state.tasks.push({ id: uid(), op, machine: '', type: '', addr: null });
    saveDay();
    renderTasks();
    const inputs = el('tasksBody').querySelectorAll('.machine');
    if (inputs.length) inputs[inputs.length - 1].focus();
  }
  el('btnAddDeliver').addEventListener('click', () => addTask('deliver'));
  el('btnAddPickup').addEventListener('click', () => addTask('pickup'));

  // ── 4. Paramètres ─────────────────────────────────────────────────────
  function renderParams() {
    const f = state.fleet;
    const ro = !state.canEdit;
    el('paramsReadonly').hidden = !ro;
    ['durLoad', 'durUnloadDepot', 'durDeliver', 'durPickup'].forEach((id) => { el(id).disabled = ro; });
    el('durLoad').value = f.durations.load;
    el('durUnloadDepot').value = f.durations.unloadDepot;
    el('durDeliver').value = f.durations.deliver;
    el('durPickup').value = f.durations.pickup;
    el('depotInput').disabled = ro;
    ['newTypeInput', 'btnAddType', 'btnAddTruck', 'btnSaveParams'].forEach((id) => { el(id).disabled = ro; });

    el('typesList').innerHTML = f.types.map((ty, i) =>
      `<span class="type-chip">${esc(ty)}${ro ? '' : ` <button type="button" class="secondary" data-del-type="${i}" aria-label="Supprimer ${esc(ty)}">✕</button>`}</span>`).join('');
    el('typesList').querySelectorAll('[data-del-type]').forEach((b) => b.addEventListener('click', () => {
      f.types.splice(+b.dataset.delType, 1);
      renderParams(); renderTasks();
    }));

    const list = el('trucksList');
    list.innerHTML = '';
    f.trucks.forEach((t, ti) => {
      const card = document.createElement('div');
      card.className = 'truck-card';
      card.innerHTML = `
        <div class="row">
          <div class="field grow"><label>Nom du camion</label><input type="text" class="t-name" value="${esc(t.name)}"${ro ? ' disabled' : ''}></div>
          <div class="field"><button type="button" class="danger t-del"${ro || f.trucks.length < 2 ? ' disabled' : ''}>Supprimer</button></div>
        </div>
        <div class="opts">
          <label><input type="checkbox" class="t-hw"${t.avoidHighways ? ' checked' : ''}${ro ? ' disabled' : ''}> Sans autoroute par défaut</label>
          <label><input type="checkbox" class="t-toll"${t.avoidTolls ? ' checked' : ''}${ro ? ' disabled' : ''}> Sans péage par défaut</label>
        </div>
        <table><thead><tr><th>Type de machine</th><th style="width:170px;">Nombre max. si seul type</th></tr></thead>
        <tbody>${f.types.map((ty) => `<tr><td>${esc(ty)}</td><td class="num-cell"><input type="number" min="0" step="1" data-type="${esc(ty)}" value="${Number(t.caps[ty]) || 0}"${ro ? ' disabled' : ''}></td></tr>`).join('')}</tbody></table>`;
      card.querySelector('.t-name').addEventListener('input', (e) => { t.name = e.target.value; });
      card.querySelector('.t-hw').addEventListener('change', (e) => { t.avoidHighways = e.target.checked; });
      card.querySelector('.t-toll').addEventListener('change', (e) => { t.avoidTolls = e.target.checked; });
      card.querySelectorAll('input[data-type]').forEach((inp) => inp.addEventListener('input', () => {
        t.caps[inp.dataset.type] = Math.max(0, Math.floor(Number(inp.value) || 0));
        renderCapsHint();
      }));
      card.querySelector('.t-del').addEventListener('click', () => { f.trucks.splice(ti, 1); renderParams(); renderDay(); });
      list.appendChild(card);
    });
  }
  el('btnAddType').addEventListener('click', () => {
    const v = el('newTypeInput').value.trim();
    if (!v || state.fleet.types.includes(v)) return;
    state.fleet.types.push(v);
    el('newTypeInput').value = '';
    renderParams(); renderTasks();
  });
  el('btnAddTruck').addEventListener('click', () => {
    state.fleet.trucks.push({ id: uid(), name: 'Camion ' + (state.fleet.trucks.length + 1), caps: {}, avoidHighways: false, avoidTolls: false });
    renderParams(); renderDay();
  });
  ['durLoad', 'durUnloadDepot', 'durDeliver', 'durPickup'].forEach((id) => el(id).addEventListener('input', () => {
    const key = { durLoad: 'load', durUnloadDepot: 'unloadDepot', durDeliver: 'deliver', durPickup: 'pickup' }[id];
    state.fleet.durations[key] = Math.max(0, Number(el(id).value) || 0);
  }));
  el('btnSaveParams').addEventListener('click', async () => {
    const st = el('paramsStatus');
    const config = Object.assign({}, state.tool.config, { fleet: state.fleet });
    const { error } = await supabaseClient.from('tools').update({ config, updated_at: new Date().toISOString() }).eq('id', state.tool.id);
    st.className = 'status show ' + (error ? 'err' : 'ok');
    st.textContent = error ? 'Erreur : ' + error.message : 'Paramètres enregistrés.';
    if (!error) { state.tool.config = config; renderDay(); }
  });

  // ── OpenRouteService via la fonction Supabase ─────────────────────────
  async function ors(service, body) {
    const { data, error } = await supabaseClient.functions.invoke('ors-proxy', { body: { service, profile: 'driving-hgv', body } });
    if (error) {
      const status = error.context && error.context.status;
      let msg = '';
      try {
        const j = await error.context.json();
        msg = (j.error && (j.error.message || j.error)) || j.message || '';
      } catch (e) { /* pas de corps lisible */ }
      if (!status || status === 404) msg = msg || "Le service d'itinéraires n'est pas encore installé (fonction Supabase « ors-proxy »).";
      const err = new Error(typeof msg === 'string' && msg ? msg : (error.message || 'Erreur du service d\'itinéraires'));
      err.status = status;
      throw err;
    }
    return typeof data === 'string' ? JSON.parse(data) : data;
  }

  // Durées et distances réelles le long d'une suite de points (avec les options d'évitement).
  async function routeAlong(points, avoid) {
    const legs = [], line = [];
    let usedAvoid = true;
    for (let i = 0; i < points.length - 1; i += 49) {
      const chunk = points.slice(i, i + 50);
      const base = { coordinates: chunk, instructions: false, radiuses: chunk.map(() => -1) };
      let res;
      try {
        res = await ors('directions', Object.assign({}, base, { options: Object.assign({ vehicle_type: 'hgv' }, avoid.length ? { avoid_features: avoid } : {}) }));
      } catch (e) {
        if (e.status === 401 || e.status === 403 || !e.status || e.status === 404) throw e;
        res = await ors('directions', base);
        usedAvoid = false;
      }
      const feat = res.features[0];
      feat.properties.segments.forEach((s) => legs.push({ duration: s.duration || 0, distance: s.distance || 0 }));
      feat.geometry.coordinates.forEach((c) => line.push([c[1], c[0]]));
    }
    return { legs, line, usedAvoid };
  }

  // ── Optimisation de la journée (un camion) ────────────────────────────
  // Règles : on charge au dépôt les livraisons d'un tour ; on livre toutes les machines chargées
  // avant de faire des reprises (la dernière chargée doit pouvoir sortir en premier) ; on revient
  // au dépôt décharger les reprises et recharger. Objectif : retour au dépôt le plus tôt possible.
  function solve(input) {
    const { n, D, isDel, frac, svc, loadSec, unloadSec } = input;
    const deadline = performance.now() + 2500;
    const STOP = {};
    let best = Infinity, bestPath = null, complete = true, nodes = 0;

    const minIn = [];
    for (let k = 0; k < n; k++) {
      let m = Infinity;
      for (let j = 0; j <= n; j++) if (j !== k + 1) m = Math.min(m, D[j][k + 1]);
      minIn[k] = (isFinite(m) ? m : 0) + svc[k];
    }
    // Minimum de temps restant (estimation qui ne surestime jamais) pour élaguer la recherche.
    const bound = (Dm, Pm, Bm) => {
      let s = 0;
      for (let k = 0; k < n; k++) {
        const b = 1 << k;
        if (Dm & b) s += minIn[k] + loadSec;
        else if (Pm & b) s += minIn[k] + unloadSec;
        else if (Bm & b) s += minIn[k];
      }
      return s;
    };
    const bitsOf = (mask) => { const r = []; for (let k = 0; k < n; k++) if (mask & (1 << k)) r.push(k); return r; };
    const path = [];

    function atDepot(t, Dm, Pm, Q) {
      t += Q.length * unloadSec;
      if (!Dm && !Pm) {
        if (t < best) { best = t; bestPath = path.concat([{ depot: true, unload: Q, load: [], end: true }]); }
        return;
      }
      // Combinaisons de livraisons qui tiennent sur le plateau (les plus remplies d'abord).
      const dels = bitsOf(Dm), subsets = [];
      (function rec(i, cur, load) {
        if (i === dels.length) { subsets.push(cur.slice()); return; }
        const k = dels[i];
        if (load + frac[k] <= 1 + EPS) { cur.push(k); rec(i + 1, cur, load + frac[k]); cur.pop(); }
        rec(i + 1, cur, load);
      })(0, [], 0);
      subsets.sort((a, b) => b.length - a.length);
      for (const S of subsets) {
        if (!S.length && !Pm) continue;
        let Bm = 0;
        S.forEach((k) => { Bm |= 1 << k; });
        path.push({ depot: true, unload: Q, load: S });
        roam(t + S.length * loadSec, 0, Dm & ~Bm, Pm, Bm, []);
        path.pop();
      }
    }

    function roam(t, pos, Dm, Pm, Bm, Q) {
      if ((++nodes & 1023) === 0 && performance.now() > deadline) { complete = false; throw STOP; }
      if (t + bound(Dm, Pm, Bm) >= best) return;
      if (Bm) {
        const next = bitsOf(Bm).sort((a, b) => D[pos][a + 1] - D[pos][b + 1]);
        for (const k of next) {
          path.push({ stop: k });
          roam(t + D[pos][k + 1] + svc[k], k + 1, Dm, Pm, Bm & ~(1 << k), Q);
          path.pop();
        }
        return;
      }
      const load = Q.reduce((s, k) => s + frac[k], 0);
      const next = bitsOf(Pm).filter((k) => load + frac[k] <= 1 + EPS).sort((a, b) => D[pos][a + 1] - D[pos][b + 1]);
      for (const k of next) {
        path.push({ stop: k });
        roam(t + D[pos][k + 1] + svc[k], k + 1, Dm, Pm & ~(1 << k), 0, Q.concat([k]));
        path.pop();
      }
      if (pos !== 0) atDepot(t + D[pos][0], Dm, Pm, Q);
    }

    let allD = 0, allP = 0;
    for (let k = 0; k < n; k++) { if (isDel[k]) allD |= 1 << k; else allP |= 1 << k; }
    try { atDepot(0, allD, allP, []); } catch (e) { if (e !== STOP) throw e; }
    return { path: bestPath, complete };
  }

  // ── Lancer le calcul ──────────────────────────────────────────────────
  const planStatus = el('planStatus');
  function setPlanStatus(type, msg) { planStatus.className = 'status show ' + type; planStatus.textContent = msg; }

  el('btnPlan').addEventListener('click', async () => {
    const btn = el('btnPlan');
    const truck = currentTruck();
    const tasks = state.tasks;
    if (!tasks.length) { setPlanStatus('warn', 'Ajoutez au moins une livraison ou une reprise.'); return; }
    const problems = [];
    tasks.forEach((t, i) => {
      const name = machineName(t, i);
      if (!t.type) problems.push(`ligne ${i + 1} : choisissez le type de machine`);
      else if (!share(truck, t.type)) problems.push(`ligne ${i + 1} : ${truck.name} ne peut pas transporter « ${t.type} » (${name})`);
      if (!t.addr) problems.push(`ligne ${i + 1} : choisissez l'adresse dans la liste proposée`);
    });
    if (problems.length) { setPlanStatus('err', 'À corriger : ' + problems.join(' ; ') + '.'); return; }
    if (tasks.length > 24) { setPlanStatus('err', 'Maximum 24 machines par journée.'); return; }

    const avoid = [];
    if (state.day.avoidHighways) avoid.push('highways');
    if (state.day.avoidTolls) avoid.push('tollways');
    const depot = state.fleet.depot;
    const locs = [[depot.lng, depot.lat]].concat(tasks.map((t) => [t.addr.lng, t.addr.lat]));
    const d = state.fleet.durations;

    btn.disabled = true;
    try {
      setPlanStatus('warn', 'Calcul des temps de trajet entre les adresses…');
      let matrix = null, matrixAvoid = !avoid.length;
      if (avoid.length) {
        try {
          matrix = await ors('matrix', { locations: locs, metrics: ['duration'], options: { avoid_features: avoid } });
          matrixAvoid = true;
        } catch (e) {
          if (!e.status || e.status === 401 || e.status === 403 || e.status === 404) throw e;
        }
      }
      if (!matrix) matrix = await ors('matrix', { locations: locs, metrics: ['duration'] });
      const D = matrix.durations;
      const unreachable = [];
      for (let k = 1; k < locs.length; k++) if (D[0][k] == null || D[k][0] == null) unreachable.push(machineName(tasks[k - 1], k - 1) + ' (' + tasks[k - 1].addr.label + ')');
      if (unreachable.length) throw new Error('Adresse introuvable sur le réseau routier : ' + unreachable.join(', ') + '.');
      for (let i = 0; i < D.length; i++) for (let j = 0; j < D.length; j++) if (D[i][j] == null) D[i][j] = 1e7;

      setPlanStatus('warn', 'Recherche de la meilleure organisation…');
      await new Promise((r) => setTimeout(r, 30));
      const sol = solve({
        n: tasks.length,
        D,
        isDel: tasks.map((t) => t.op === 'deliver'),
        frac: tasks.map((t) => share(truck, t.type)),
        svc: tasks.map((t) => (t.op === 'deliver' ? d.deliver : d.pickup) * 60),
        loadSec: d.load * 60,
        unloadSec: d.unloadDepot * 60,
      });
      if (!sol.path) throw new Error("Aucune organisation possible avec ce camion. Vérifiez ses capacités dans les paramètres.");

      setPlanStatus('warn', "Calcul de l'itinéraire détaillé…");
      const seq = sol.path.map((a) => (a.depot ? 0 : a.stop + 1));
      const pts = [], legOf = [];
      seq.forEach((loc, i) => {
        if (i === 0 || loc !== seq[i - 1]) { pts.push(locs[loc]); legOf[i] = pts.length - 2; } else legOf[i] = -1;
      });
      const route = pts.length > 1 ? await routeAlong(pts, avoid) : { legs: [], line: [], usedAvoid: true };

      planStatus.className = 'status';
      renderResult({ truck, tasks, path: sol.path, legOf, route, complete: sol.complete, matrixAvoid, avoid });
    } catch (e) {
      console.error(e);
      setPlanStatus('err', 'Erreur : ' + (e.message || e));
    } finally {
      btn.disabled = false;
    }
  });

  // ── 3. Résultat ───────────────────────────────────────────────────────
  function renderResult(r) {
    const d = state.fleet.durations;
    const startMin = toMin(state.day.start), endMin = toMin(state.day.end);
    const names = r.tasks.map(machineName);
    const items = [];
    const markers = [];
    let t = 0, driveTotal = 0, distTotal = 0, stopNum = 0;

    r.path.forEach((a, i) => {
      let driveHtml = '';
      if (i > 0 && r.legOf[i] >= 0) {
        const leg = r.route.legs[r.legOf[i]] || { duration: 0, distance: 0 };
        t += leg.duration; driveTotal += leg.duration; distTotal += leg.distance;
        driveHtml = `<p class="drive">Trajet ${dur(leg.duration)} · ${km(leg.distance)}</p>`;
      }
      if (a.depot) {
        const parts = [];
        if (a.unload.length) parts.push(`<div class="what">Décharger les reprises : ${a.unload.map((k) => esc(names[k])).join(', ')}</div>`);
        if (a.load.length) {
          // Ordre de chargement : la machine livrée en dernier est chargée en premier (au fond).
          const order = r.path.slice(i + 1).filter((x) => !x.depot && a.load.includes(x.stop)).map((x) => x.stop).reverse();
          parts.push(`<div class="what">Charger dans cet ordre (la première chargée va au fond, elle sera livrée en dernier) :
            <ol>${order.map((k) => `<li>${esc(names[k])} <span class="hint">(${esc(r.tasks[k].type)})</span></li>`).join('')}</ol></div>`);
        }
        const arrive = t;
        t += a.unload.length * d.unloadDepot * 60 + a.load.length * d.load * 60;
        const title = i === 0 ? 'Départ du dépôt' : (a.end ? 'Retour au dépôt' : 'Passage au dépôt');
        const time = i === 0 ? `${clock(startMin, arrive)} → départ ${clock(startMin, t)}`
          : clock(startMin, arrive) + (a.end ? (t > arrive ? ` → terminé ${clock(startMin, t)}` : '') : ` → départ ${clock(startMin, t)}`);
        items.push(`<li class="depot">${driveHtml}<div class="t">${time}</div><div class="where">${title}</div>${parts.join('')}</li>`);
        if (i === 0) markers.push({ lat: state.fleet.depot.lat, lng: state.fleet.depot.lng, label: 'D', cls: 'depot', html: `<strong>Dépôt</strong><br>${esc(state.fleet.depot.label)}` });
      } else {
        const k = a.stop, task = r.tasks[k], del = task.op === 'deliver';
        stopNum += 1;
        const arrive = t;
        t += (del ? d.deliver : d.pickup) * 60;
        items.push(`<li class="${del ? 'deliver' : 'pickup'}">${driveHtml}<div class="t">${clock(startMin, arrive)} <span class="hint">→ ${clock(startMin, t)}</span></div>
          <div class="where">${stopNum}. ${del ? '<span class="op-deliver">Livrer</span>' : '<span class="op-pickup">Récupérer</span>'} ${esc(names[k])} <span class="hint">(${esc(task.type)})</span></div>
          <div class="what">${esc(task.addr.label)}</div></li>`);
        markers.push({ lat: task.addr.lat, lng: task.addr.lng, label: String(stopNum), cls: del ? '' : 'pickup',
          html: `<strong>${stopNum}. ${del ? 'Livrer' : 'Récupérer'}</strong><br>${esc(names[k])}<br>${esc(task.addr.label)}<br>Arrivée ${clock(startMin, arrive)}` });
      }
    });

    const trips = r.path.filter((a) => a.depot && !a.end).length;
    el('resultSummary').innerHTML = `
      <div><small>Fin de la journée</small><b>${clock(startMin, t)}</b></div>
      <div><small>Conduite</small><b>${dur(driveTotal)}</b></div>
      <div><small>Distance</small><b>${km(distTotal)}</b></div>
      <div><small>Tours depuis le dépôt</small><b>${trips}</b></div>`;

    const warns = [];
    const over = startMin + t / 60 - endMin;
    if (over > 0) warns.push(`La journée dépasse l'heure de fin de ${dur(over * 60)} : retirez une machine ou prévoyez un deuxième camion.`);
    if (!r.matrixAvoid && r.avoid.length) warns.push("L'ordre des arrêts a été calculé sans tenir compte des options d'évitement (non prises en charge pour ce calcul) ; les horaires affichés, eux, en tiennent compte.");
    if (!r.route.usedAvoid && r.avoid.length) warns.push("Les options sans autoroute / sans péage n'ont pas pu être appliquées à l'itinéraire : vérifiez le trajet.");
    if (!r.complete) warns.push("Beaucoup de machines : l'organisation proposée est très bonne mais n'est pas garantie comme la meilleure possible.");
    const w = el('resultWarn');
    w.className = warns.length ? 'status show warn' : 'status';
    w.innerHTML = warns.map(esc).join('<br>');

    el('timeline').innerHTML = items.join('');
    el('resultStep').hidden = false;
    drawRoute(r.route.line, markers);
    el('resultStep').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function drawRoute(line, markers) {
    const L = window.L;
    if (!L) return;
    if (!state.routeMap) {
      state.routeMap = L.map(el('routeMap'), { scrollWheelZoom: true });
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 18, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      }).addTo(state.routeMap);
      state.routeLayer = L.layerGroup().addTo(state.routeMap);
    }
    state.routeMap.invalidateSize();
    state.routeLayer.clearLayers();
    const bounds = [];
    if (line.length) {
      L.polyline(line, { color: '#c30d26', weight: 5, opacity: 0.85 }).addTo(state.routeLayer);
      line.forEach((p) => bounds.push(p));
    }
    // Plusieurs arrêts à la même adresse : un seul repère avec les numéros cumulés.
    const byPlace = new Map();
    markers.forEach((m) => {
      const key = m.lat.toFixed(5) + ',' + m.lng.toFixed(5);
      if (byPlace.has(key)) { const o = byPlace.get(key); o.label += '·' + m.label; o.html += '<hr>' + m.html; }
      else byPlace.set(key, Object.assign({}, m));
    });
    byPlace.forEach((m) => {
      const w = Math.max(26, 10 + m.label.length * 8);
      L.marker([m.lat, m.lng], {
        icon: L.divIcon({ className: '', html: `<div class="stop-num ${m.cls}" style="width:${w}px">${esc(m.label)}</div>`, iconSize: [w, 26], iconAnchor: [w / 2, 13] }),
        zIndexOffset: m.cls === 'depot' ? 1000 : 0,
      }).bindPopup(m.html).addTo(state.routeLayer);
      bounds.push([m.lat, m.lng]);
    });
    if (bounds.length) {
      state.routeMap.fitBounds(bounds, { padding: [30, 30] });
      setTimeout(() => { state.routeMap.invalidateSize(); state.routeMap.fitBounds(bounds, { padding: [30, 30] }); }, 250);
    }
  }

  el('btnPrint').addEventListener('click', () => window.print());

  // ── Init ──────────────────────────────────────────────────────────────
  (async function init() {
    const session = await requireSession('../pages/login.html');
    if (!session) return;
    renderNavAccount('navAccount', '../pages/');
    const profile = await loadCurrentProfile();
    state.canEdit = !!(profile && (profile.is_admin || profile.is_gestionnaire));

    state.toolId = new URLSearchParams(location.search).get('tool');
    if (!state.toolId) { el('notFoundStep').hidden = false; return; }
    const { data: tool, error } = await supabaseClient.from('tools').select('*').eq('id', state.toolId).single();
    if (error || !tool) { el('notFoundStep').hidden = false; return; }
    state.tool = tool;
    tool.config = tool.config || {};
    el('backLink').href = 'transport.html?tool=' + encodeURIComponent(tool.id);
    el('backLink').textContent = tool.name || 'Tarifs transport';

    state.fleet = normalizeFleet(tool.config.fleet);
    loadDay();
    if (!state.day.truckId) {
      const t0 = state.fleet.trucks[0];
      state.day.truckId = t0.id;
      state.day.avoidHighways = t0.avoidHighways;
      state.day.avoidTolls = t0.avoidTolls;
    }
    attachAddress(el('depotWrap'), el('depotInput'), state.fleet.depot, (r) => { if (r) state.fleet.depot = r; });
    if (!tool.config.fleet && state.canEdit) el('paramsDetails').open = true;

    renderDay();
    renderTasks();
    renderParams();
    el('mainSteps').hidden = false;
  })();
})();
