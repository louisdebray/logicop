/* Logicop — Organiser un transport (rattaché à l'outil Transport/Déplacement).
   - Paramètres (Beauce Matériel, durées, camions) : réglés par le gestionnaire dans la page Gestion, stockés dans tools.config.fleet.
   - Itinéraires via OpenRouteService, appelé à travers la fonction Supabase « ors-proxy » (clé jamais visible).
   - Optimisation calculée ici : le moins de kilomètres possible, sans passage inutile à Beauce Matériel. */

(function () {
  'use strict';

  const T = window.LogicopTransport;
  const el = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const BM = 'Beauce Matériel';
  const DEPOT_PASS_PENALTY = 2000;   // un passage à BM en cours de journée « coûte » 2 km : à distance égale, on l'évite
  const REVISIT_PENALTY = 1e7;       // repasser chez un client déjà vu : seulement si on ne peut pas faire autrement
  const LATE_PENALTY = 1e6;          // par seconde de retard sur un horaire impératif : à éviter avant tout

  const state = {
    tool: null,
    toolId: null,
    canManage: false,
    fleet: null,
    day: { date: '', truckId: null, start: '08:00', end: '17:30', pause: true, pauseStart: '12:00', pauseEnd: '13:30', avoidHighways: false, avoidTolls: false },
    tasks: [],
    routeMap: null,
    routeLayer: null,
  };

  // ── Sauvegarde locale de la journée en cours (confort uniquement) ─────
  // Propre à chaque compte. À chaque ouverture de l'outil : date du jour, 8h00 → 17h30,
  // pause 12h00 → 13h30 et liste vide ; seul le camion choisi (et ses évitements) est retenu.
  // Si la page est rechargée (F5) ou après un retour arrière, la journée en cours est gardée.
  const dayKey = () => 'logicop_orga_' + state.userId + '_' + state.toolId;
  function saveDay() {
    try {
      const { truckId, avoidHighways, avoidTolls } = state.day;
      localStorage.setItem(dayKey(), JSON.stringify({ day: { truckId, avoidHighways, avoidTolls } }));
      sessionStorage.setItem(dayKey(), JSON.stringify({ day: state.day, tasks: state.tasks }));
    } catch (e) { /* stockage indisponible */ }
  }
  function isReturn() {
    try {
      const nav = performance.getEntriesByType('navigation')[0];
      return !!nav && (nav.type === 'reload' || nav.type === 'back_forward');
    } catch (e) { return false; }
  }
  function loadDay() {
    try {
      // Ancienne sauvegarde commune à tous les comptes : supprimée.
      localStorage.removeItem('logicop_orga_' + state.toolId);
      const prefs = JSON.parse(localStorage.getItem(dayKey()) || 'null');
      if (prefs && prefs.day) {
        const d = prefs.day;
        if (d.truckId) state.day.truckId = d.truckId;
        state.day.avoidHighways = !!d.avoidHighways;
        state.day.avoidTolls = !!d.avoidTolls;
      }
      const raw = isReturn() ? JSON.parse(sessionStorage.getItem(dayKey()) || 'null') : null;
      if (!raw) { sessionStorage.removeItem(dayKey()); return; }
      if (raw.day) Object.assign(state.day, raw.day);
      if (Array.isArray(raw.tasks)) state.tasks = raw.tasks.map((t) => ({ id: t.id || T.uid(), op: t.op === 'pickup' ? 'pickup' : 'deliver', machine: t.machine || '', client: t.client || '', addr: t.addr || null, before: t.before || '', typeId: t.typeId || '' }));
    } catch (e) { /* stockage indisponible */ }
  }

  // ── Formats ───────────────────────────────────────────────────────────
  const toMin = (hhmm) => { const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || ''); return m ? (+m[1]) * 60 + (+m[2]) : 480; };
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
  const machineName = (t, i) => (t.machine || '').trim() || 'Machine ' + (i + 1);

  function currentTruck() {
    return state.fleet.trucks.find((t) => t.id === state.day.truckId) || state.fleet.trucks[0];
  }
  // Place occupée par une machine (1 = camion plein) : échelle du type (sur 10) / places du camion.
  // Sans types paramétrés, une machine compte 5 places (2 par camion standard).
  const typeOf = (task) => state.fleet.types.find((x) => x.id === task.typeId) || null;
  const scaleOf = (task) => (typeOf(task) ? typeOf(task).scale : 5);
  const share = (task) => scaleOf(task) / currentTruck().places;

  // ── 1. Journée ────────────────────────────────────────────────────────
  function renderDay() {
    const sel = el('truckSelect');
    sel.innerHTML = state.fleet.trucks.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('');
    if (!state.fleet.trucks.some((t) => t.id === state.day.truckId)) {
      const t0 = state.fleet.trucks[0];
      state.day.truckId = t0.id;
      state.day.avoidHighways = t0.avoidHighways;
      state.day.avoidTolls = t0.avoidTolls;
    }
    sel.value = state.day.truckId;
    el('dayDate').value = state.day.date;
    el('startTime').value = state.day.start;
    el('endTime').value = state.day.end;
    el('pauseOn').checked = !!state.day.pause;
    el('pauseStart').value = state.day.pauseStart;
    el('pauseEnd').value = state.day.pauseEnd;
    syncPause();
    el('avoidHighways').checked = !!state.day.avoidHighways;
    el('avoidTolls').checked = !!state.day.avoidTolls;

    const hint = el('fleetHint');
    if (!state.fleet.configured) {
      hint.hidden = false;
      hint.innerHTML = state.canManage
        ? `Les camions et l'adresse de ${BM} ne sont pas encore paramétrés : réglez-les dans la page <a href="../pages/gestion.html">Gestion</a> (section « Organisation des transports »).`
        : `Les camions ne sont pas encore paramétrés : demandez à votre gestionnaire. En attendant, le calcul se fait avec un camion de 10 places.`;
    } else if (!state.fleet.types.length) {
      hint.hidden = false;
      hint.innerHTML = state.canManage
        ? `Aucun type de machine n'est paramétré : ajoutez-les dans la page <a href="../pages/gestion.html">Gestion</a>. En attendant, chaque machine compte 5 places sur 10.`
        : `Aucun type de machine n'est paramétré : demandez à votre gestionnaire. En attendant, chaque machine compte 5 places sur 10.`;
    } else hint.hidden = true;
  }
  el('truckSelect').addEventListener('change', (e) => {
    state.day.truckId = e.target.value;
    const t = currentTruck();
    state.day.avoidHighways = t.avoidHighways;
    state.day.avoidTolls = t.avoidTolls;
    el('avoidHighways').checked = t.avoidHighways;
    el('avoidTolls').checked = t.avoidTolls;
    saveDay();
  });
  el('dayDate').addEventListener('change', (e) => { state.day.date = e.target.value; saveDay(); });
  el('startTime').addEventListener('change', (e) => { state.day.start = e.target.value; saveDay(); });
  el('endTime').addEventListener('change', (e) => { state.day.end = e.target.value; saveDay(); });
  function syncPause() {
    el('pauseStart').disabled = el('pauseEnd').disabled = !state.day.pause;
    document.querySelector('.day-grid').classList.toggle('pause-off', !state.day.pause);
  }
  el('pauseOn').addEventListener('change', (e) => { state.day.pause = e.target.checked; syncPause(); saveDay(); });
  el('pauseStart').addEventListener('change', (e) => { state.day.pauseStart = e.target.value; saveDay(); });
  el('pauseEnd').addEventListener('change', (e) => { state.day.pauseEnd = e.target.value; saveDay(); });
  el('avoidHighways').addEventListener('change', (e) => { state.day.avoidHighways = e.target.checked; saveDay(); });
  el('avoidTolls').addEventListener('change', (e) => { state.day.avoidTolls = e.target.checked; saveDay(); });

  // ── 2. Machines ───────────────────────────────────────────────────────
  const normClient = (s) => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  function refreshClientList() {
    const seen = new Map();
    state.tasks.forEach((t) => { const k = normClient(t.client); if (k && !seen.has(k)) seen.set(k, t.client.trim()); });
    el('clientsList').innerHTML = [...seen.values()].map((c) => `<option value="${esc(c)}"></option>`).join('');
  }
  function typeOptions(task) {
    const types = state.fleet.types;
    if (!types.length) return '<option value="">Aucun type</option>';
    const known = types.some((x) => x.id === task.typeId);
    return (known ? '' : '<option value="" selected>— type —</option>')
      + types.map((x) => `<option value="${esc(x.id)}"${x.id === task.typeId ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
  }
  function renderTasks() {
    const body = el('tasksBody');
    body.innerHTML = '';
    refreshClientList();
    if (!state.tasks.length) {
      body.innerHTML = '<tr><td colspan="7" class="hint" style="padding:16px;">Ajoutez une livraison ou une reprise.</td></tr>';
      return;
    }
    state.tasks.forEach((task, i) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><select class="op ${task.op === 'pickup' ? 'op-pickup' : 'op-deliver'}" aria-label="Opération">
          <option value="deliver"${task.op === 'deliver' ? ' selected' : ''}>Livraison</option>
          <option value="pickup"${task.op === 'pickup' ? ' selected' : ''}>Reprise</option></select></td>
        <td><input type="text" class="machine" placeholder="ex : FG25 n° 1234" aria-label="Machine" value="${esc(task.machine || '')}"></td>
        <td><select class="mtype" aria-label="Type de machine">${typeOptions(task)}</select></td>
        <td><input type="text" class="client" list="clientsList" placeholder="ex : Legendre" aria-label="Client" value="${esc(task.client || '')}"></td>
        <td><div class="addr-wrap"><input type="text" class="addr" placeholder="Adresse du client" aria-label="Adresse" autocomplete="off"></div></td>
        <td><div class="before-cell"><span>avant</span><input type="time" class="before" aria-label="Horaire impératif : arrivée avant" value="${esc(task.before || '')}"></div></td>
        <td><button type="button" class="secondary del" title="Supprimer la ligne" aria-label="Supprimer la ligne">✕</button></td>`;
      const opSel = tr.querySelector('.op');
      opSel.addEventListener('change', () => {
        task.op = opSel.value;
        opSel.className = 'op ' + (task.op === 'pickup' ? 'op-pickup' : 'op-deliver');
        saveDay();
      });
      tr.querySelector('.machine').addEventListener('input', (e) => { task.machine = e.target.value; saveDay(); });
      tr.querySelector('.before').addEventListener('change', (e) => { task.before = e.target.value; saveDay(); });
      tr.querySelector('.mtype').addEventListener('change', (e) => { task.typeId = e.target.value; saveDay(); });
      const wrap = tr.querySelector('.addr-wrap'), addrInput = tr.querySelector('.addr');
      const clientInput = tr.querySelector('.client');
      const warnEl = document.createElement('div');
      warnEl.className = 'addr-warn';
      wrap.parentNode.appendChild(warnEl);
      const showWarn = () => {
        warnEl.textContent = task.addr && task.addr.type === 'municipality'
          ? 'Ville seulement : précisez la rue pour un calcul juste.' : '';
      };
      T.attachAddress(wrap, addrInput, task.addr, (r) => { task.addr = r; saveDay(); showWarn(); }, () => state.fleet.depot);
      showWarn();
      clientInput.addEventListener('input', () => { task.client = clientInput.value; saveDay(); });
      clientInput.addEventListener('change', () => {
        task.client = clientInput.value;
        refreshClientList();
        // Client déjà saisi sur une autre ligne : on reprend son adresse (même arrêt).
        const key = normClient(task.client);
        if (!key || task.addr) return;
        const other = state.tasks.find((o) => o !== task && o.addr && normClient(o.client) === key);
        if (other) { task.addr = other.addr; addrInput.value = other.addr.label; wrap.classList.add('ok'); showWarn(); }
        saveDay();
      });
      tr.querySelector('.del').addEventListener('click', () => { state.tasks.splice(i, 1); saveDay(); renderTasks(); });
      body.appendChild(tr);
    });
  }
  function addTask(op) {
    state.tasks.push({ id: T.uid(), op, machine: '', client: '', addr: null, before: '', typeId: '' });
    saveDay();
    renderTasks();
    const inputs = el('tasksBody').querySelectorAll('.machine');
    if (inputs.length) inputs[inputs.length - 1].focus();
  }
  el('btnAddDeliver').addEventListener('click', () => addTask('deliver'));
  el('btnAddPickup').addEventListener('click', () => addTask('pickup'));

  // ── OpenRouteService via la fonction Supabase ─────────────────────────
  async function ors(service, body) {
    const { data, error } = await supabaseClient.functions.invoke('ors-proxy', { body: { service, profile: 'driving-hgv', body } });
    if (error) {
      const ctx = error.context;
      const status = ctx && ctx.status;
      let raw = '';
      try { raw = await ctx.clone().text(); } catch (e) { try { raw = await ctx.text(); } catch (e2) { /* illisible */ } }
      let detail = raw;
      try {
        const j = JSON.parse(raw);
        const e = j.error !== undefined ? j.error : j;
        detail = typeof e === 'string' ? e : (e.message || j.message || JSON.stringify(e));
      } catch (e) { /* texte brut */ }
      let msg;
      if (!status || status === 404) msg = "Le service d'itinéraires n'est pas encore installé (fonction Supabase « ors-proxy »).";
      else if (status === 401 && /Non connect/i.test(detail)) msg = 'Session expirée : déconnectez-vous puis reconnectez-vous à Logicop.';
      else if (status === 401 || status === 403) msg = `Clé OpenRouteService refusée (code ${status}) : vérifiez le secret ORS_API_KEY dans Supabase. Détail : ${detail}`;
      else msg = `Service d'itinéraires (code ${status}) : ${detail || error.message}`;
      const err = new Error(msg);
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
      // instructions: true est nécessaire pour qu'ORS renvoie la durée de chaque étape (segments).
      const base = { coordinates: chunk, instructions: true, radiuses: chunk.map(() => -1) };
      let res;
      try {
        res = await ors('directions', Object.assign({}, base, { options: Object.assign({ vehicle_type: 'hgv' }, avoid.length ? { avoid_features: avoid } : {}) }));
      } catch (e) {
        if (e.status === 401 || e.status === 403 || !e.status || e.status === 404) throw e;
        res = await ors('directions', base);
        usedAvoid = false;
      }
      const feat = (res && res.features && res.features[0]) || {};
      const segs = (feat.properties && feat.properties.segments) || [];
      if (segs.length !== chunk.length - 1) return null;            // détail absent : on utilisera la matrice
      segs.forEach((s) => legs.push({ duration: s.duration || 0, distance: s.distance || 0 }));
      ((feat.geometry && feat.geometry.coordinates) || []).forEach((c) => line.push([c[1], c[0]]));
    }
    return { legs, line, usedAvoid };
  }

  // ── Optimisation de la journée (un camion) ────────────────────────────
  // Les machines sont regroupées en arrêts (même client à la même adresse = un seul arrêt).
  // Règles :
  //  - à Beauce Matériel, on charge autant de livraisons que le camion peut en porter (moins seulement
  //    s'il y a des horaires impératifs, au cas où charger plus ferait arriver trop tard) ;
  //  - on livre toutes les machines chargées avant de faire des reprises (rien ne bloque le déchargement) :
  //    à un arrêt qui a livraison + reprise, la reprise se fait si plus rien d'autre n'est à livrer ;
  //  - on ne revient à Beauce Matériel que lorsque c'est nécessaire (camion vide ou plein de reprises) ;
  //  - un client = un seul passage (sauf s'il a plus de machines que le camion n'en porte) ;
  //  - les horaires impératifs (« avant 10h ») sont respectés en priorité absolue.
  // Les heures sont suivies pendant la recherche (trajets, durées sur place, chargements, pause midi),
  // avec les mêmes règles que l'affichage du planning.
  // Objectif : le moins de kilomètres possible, et à égalité le moins de passages à Beauce Matériel.
  // K > 1 : renvoie aussi les K meilleures tournées (différentes), pour les comparer ensuite sur le vrai trajet.
  function solve({ n, S, C, T: Dur, isDel, stopOf, frac, K = 1, svc, pause, dl }) {
    const EPS = 1e-6;
    const loadOf = (ks) => ks.reduce((s, k) => s + frac[k], 0);
    const deadline = performance.now() + 2500;
    const STOP = {};
    let complete = true, nodes = 0;
    const top = [];                                    // [{ cost, path, sig, late }] triées, au plus K
    const limit = () => (top.length < K ? Infinity : top[top.length - 1].cost);
    const hasDl = dl.some((x) => isFinite(x));

    const tasksAt = new Array(S).fill(0);
    for (let k = 0; k < n; k++) tasksAt[stopOf[k]] |= 1 << k;
    const minIn = [];
    for (let s = 0; s < S; s++) {
      let m = Infinity;
      for (let j = 0; j <= S; j++) if (j !== s + 1) m = Math.min(m, C[j][s + 1]);
      minIn[s] = isFinite(m) ? m : 0;
    }
    const bitsOf = (mask) => { const r = []; for (let k = 0; k < n; k++) if (mask & (1 << k)) r.push(k); return r; };
    const stopsOf = (mask) => { const r = []; for (let s = 0; s < S; s++) if (mask & tasksAt[s]) r.push(s); return r; };
    const bound = (mask) => { let b = 0; for (let s = 0; s < S; s++) if (mask & tasksAt[s]) b += minIn[s]; return b; };
    // Pause midi avant de repartir (même règle que le planning). Renvoie [heure, pause faite].
    const withPause = (t, paused, nextDur) => {
      if (paused || !pause) return [t, paused];
      if (t >= pause.start || (t >= pause.start - 1800 && t + nextDur > pause.start + pause.len)) return [t + pause.len, true];
      return [t, false];
    };
    const path = [];

    function atDepot(cost, t, paused, Dm, Pm, Q, first, V) {
      t += Q.length * svc.unload;
      if (!Dm && !Pm) {
        if (cost < limit()) {
          const full = path.concat([{ depot: true, unload: Q, load: [], end: true }]);
          const sig = full.map((x) => (x.depot ? 'BM' : x.stop)).join('>');
          const same = top.findIndex((x) => x.sig === sig);      // même trajet : on garde le moins cher
          if (same >= 0) { if (top[same].cost <= cost) return; top.splice(same, 1); }
          top.push({ cost, path: full, sig });
          top.sort((x, y) => x.cost - y.cost);
          if (top.length > K) top.pop();
        }
        return;
      }
      if (!first) cost += DEPOT_PASS_PENALTY;
      // Chargements possibles : combinaisons de livraisons qui tiennent sur le plateau. Sans horaire
      // impératif, seulement celles où plus rien ne rentre (un camion plein fait moins de km).
      const dels = bitsOf(Dm);
      const subsets = [];
      (function rec(i, cur, load) {
        if (i === dels.length) {
          if (!cur.length) return;
          const full = !dels.some((k) => !cur.includes(k) && load + frac[k] <= 1 + EPS);
          if (full || hasDl) subsets.push(cur.slice());
          return;
        }
        const k = dels[i];
        if (load + frac[k] <= 1 + EPS) { cur.push(k); rec(i + 1, cur, load + frac[k]); cur.pop(); }
        rec(i + 1, cur, load);
      })(0, [], 0);
      subsets.sort((x, y) => y.length - x.length);
      if (!subsets.length && Pm) subsets.push([]);           // plus de livraison : tour de reprises
      for (const sub of subsets) {
        if (!sub.length && !Pm) continue;
        let Bm = 0;
        sub.forEach((k) => { Bm |= 1 << k; });
        path.push({ depot: true, unload: Q, load: sub, first });
        roam(cost, t + sub.length * svc.load, paused, 0, Dm & ~Bm, Pm, Bm, [], V);
        path.pop();
      }
    }

    // Reprises possibles à l'arrêt s (dans la limite de la place restante).
    function pickAt(s, Pm, Q) {
      let load = loadOf(Q);
      const out = [];
      bitsOf(Pm & tasksAt[s]).forEach((k) => { if (load + frac[k] <= 1 + EPS) { out.push(k); load += frac[k]; } });
      return out;
    }
    // Encore de la place pour au moins une des reprises restantes ?
    const roomFor = (Pm, Q) => { const load = loadOf(Q); return bitsOf(Pm).some((k) => load + frac[k] <= 1 + EPS); };

    function visit(cost, t, paused, pos, s, Dm, Pm, Bm, Q, V) {
      const del = Bm & tasksAt[s];
      const Bm2 = Bm & ~del;
      const picked = Bm2 ? [] : pickAt(s, Pm, Q);
      let Pm2 = Pm;
      picked.forEach((k) => { Pm2 &= ~(1 << k); });
      const [t1, p1] = withPause(t, paused, Dur[pos][s + 1]);
      const arrive = t1 + Dur[pos][s + 1];
      const late = Math.max(0, arrive - dl[s]);
      const delivered = bitsOf(del);
      const t2 = arrive + delivered.length * svc.deliver + picked.length * svc.pickup;
      path.push({ stop: s, delivered, picked, late });
      const extra = ((V & (1 << s)) ? REVISIT_PENALTY : 0) + late * LATE_PENALTY;
      roam(cost + C[pos][s + 1] + extra, t2, p1, s + 1, Dm, Pm2, Bm2, Q.concat(picked), V | (1 << s));
      path.pop();
    }

    function roam(cost, t, paused, pos, Dm, Pm, Bm, Q, V) {
      if ((++nodes & 1023) === 0 && performance.now() > deadline) { complete = false; throw STOP; }
      if (cost + bound(Dm | Pm | Bm) >= limit()) return;
      if (Bm) {
        stopsOf(Bm).sort((a, b) => C[pos][a + 1] - C[pos][b + 1]).forEach((s) => visit(cost, t, paused, pos, s, Dm, Pm, Bm, Q, V));
        return;
      }
      const room = roomFor(Pm, Q);
      if (room) {
        stopsOf(Pm).filter((s) => s + 1 !== pos && pickAt(s, Pm, Q).length).sort((a, b) => C[pos][a + 1] - C[pos][b + 1]).forEach((s) => visit(cost, t, paused, pos, s, Dm, Pm, 0, Q, V));
      }
      // Retour à BM : seulement si le camion est plein de reprises, s'il reste des livraisons à charger,
      // ou si tout est fini (pas de retour « pour rien » avec de la place et des reprises en attente).
      if (pos !== 0 && (!room || Dm || !Pm)) {
        const [t1, p1] = withPause(t, paused, Dur[pos][0]);
        atDepot(cost + C[pos][0], t1 + Dur[pos][0], p1, Dm, Pm, Q, false, V);
      }
    }

    let allD = 0, allP = 0;
    for (let k = 0; k < n; k++) { if (isDel[k]) allD |= 1 << k; else allP |= 1 << k; }
    try { atDepot(0, 0, false, allD, allP, [], true, 0); } catch (e) { if (e !== STOP) throw e; }
    return { path: top.length ? top[0].path : null, top, complete };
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
      if (state.fleet.types.length && !typeOf(t)) problems.push(`ligne ${i + 1} (${machineName(t, i)}) : choisissez le type de machine`);
      else if (share(t) > 1 + 1e-9) problems.push(`ligne ${i + 1} (${machineName(t, i)}) : trop grande pour ${truck.name} (${T.fmtScale(scaleOf(t))} places sur ${truck.places})`);
      if (!t.addr) problems.push(`ligne ${i + 1} (${machineName(t, i)}) : choisissez l'adresse dans la liste proposée`);
    });
    if (problems.length) { setPlanStatus('err', 'À corriger : ' + problems.join(' ; ') + '.'); return; }
    if (tasks.length > 30) { setPlanStatus('err', 'Maximum 30 machines par journée.'); return; }

    // Regroupement en arrêts : même client à la même adresse = un seul arrêt.
    // Deux clients différents restent deux arrêts, même s'ils ont la même adresse (ex. : centre-ville).
    const stops = [], stopOf = [];
    tasks.forEach((t, i) => {
      const key = normClient(t.client) + '|' + t.addr.lat.toFixed(5) + ',' + t.addr.lng.toFixed(5);
      let s = stops.findIndex((x) => x.key === key);
      if (s < 0) { s = stops.length; stops.push({ key, addr: t.addr, clients: [], before: '' }); }
      if (t.before && (!stops[s].before || t.before < stops[s].before)) stops[s].before = t.before;
      const c = (t.client || '').trim();
      if (c && !stops[s].clients.some((x) => normClient(x) === normClient(c))) stops[s].clients.push(c);
      stopOf[i] = s;
    });
    if (stops.length > 24) { setPlanStatus('err', 'Maximum 24 adresses différentes par journée.'); return; }

    const avoid = [];
    if (state.day.avoidHighways) avoid.push('highways');
    if (state.day.avoidTolls) avoid.push('tollways');
    const depot = state.fleet.depot;
    const locs = [[depot.lng, depot.lat]].concat(stops.map((s) => [s.addr.lng, s.addr.lat]));

    btn.disabled = true;
    try {
      setPlanStatus('warn', 'Calcul des distances entre les adresses…');
      let matrix = null, matrixAvoid = !avoid.length;
      if (avoid.length) {
        try {
          matrix = await ors('matrix', { locations: locs, metrics: ['duration', 'distance'], options: { avoid_features: avoid } });
          matrixAvoid = true;
        } catch (e) {
          if (!e.status || e.status === 401 || e.status === 403 || e.status === 404) throw e;
        }
      }
      if (!matrix) matrix = await ors('matrix', { locations: locs, metrics: ['duration', 'distance'] });
      const Dur = matrix.durations || [], Dist = matrix.distances || [];
      const unreachable = [];
      for (let s = 1; s < locs.length; s++) {
        if (Dist[0][s] == null || Dist[s][0] == null) unreachable.push(stopName(stops[s - 1]));
      }
      if (unreachable.length) throw new Error('Adresse introuvable sur le réseau routier : ' + unreachable.join(', ') + '.');
      const C = Dist.map((row) => row.map((v) => (v == null ? 1e9 : v)));

      setPlanStatus('warn', 'Recherche de la tournée la plus courte…');
      await new Promise((r) => setTimeout(r, 30));
      // Si l'option sans autoroute / sans péage n'a pas pu servir au choix de l'ordre, on garde les
      // 5 meilleures tournées et on compare leur vrai trajet (avec l'option) pour retenir la plus courte.
      const compare = avoid.length && !matrixAvoid;
      const d = state.fleet.durations;
      const pLen = (toMin(state.day.pauseEnd) - toMin(state.day.pauseStart)) * 60;
      const Tm = Dur.map((row) => row.map((v) => (v == null ? 1e7 : v)));
      const runSolve = (startMin) => solve({
        n: tasks.length, S: stops.length, C, T: Tm, isDel: tasks.map((t) => t.op === 'deliver'), stopOf, frac: tasks.map(share), K: compare ? 5 : 1,
        svc: { deliver: d.deliver * 60, pickup: d.pickup * 60, load: d.load * 60, unload: d.unloadDepot * 60 },
        pause: state.day.pause && pLen > 0 ? { start: (toMin(state.day.pauseStart) - startMin) * 60, len: pLen } : null,
        dl: stops.map((s) => (s.before ? (toMin(s.before) - startMin) * 60 : Infinity)),
      });
      const maxLate = (path) => path.reduce((m, a) => Math.max(m, a.late || 0), 0);
      // Horaire impératif raté : on avance le début de journée (jamais avant 7h00) et on recalcule.
      const EARLIEST = 7 * 60;
      const wantedStart = toMin(state.day.start);
      let startMin = wantedStart;
      let sol = runSolve(startMin);
      if (!sol.path) throw new Error('Aucune organisation possible avec ce camion.');
      for (let i = 0; i < 4 && maxLate(sol.path) > 0 && startMin > EARLIEST; i++) {
        startMin = Math.max(EARLIEST, startMin - Math.ceil(maxLate(sol.path) / 300) * 5);   // par pas de 5 min
        setPlanStatus('warn', `Horaire impératif : essai avec un début de journée à ${clock(startMin, 0)}…`);
        await new Promise((r) => setTimeout(r, 20));
        sol = runSolve(startMin);
      }
      // Début avancé : on essaie aussi plus tôt (par 10 min, jusqu'à 7h00) et on garde la tournée la plus
      // courte qui tient les horaires ; à kilomètres égaux, le début le plus tardif.
      if (startMin < wantedStart && maxLate(sol.path) === 0) {
        for (let s2 = startMin - 10; s2 >= EARLIEST; s2 -= 10) {
          const alt = runSolve(s2);
          if (alt.path && maxLate(alt.path) === 0 && alt.top[0].cost < sol.top[0].cost - 1) { sol = alt; startMin = s2; }
        }
      }

      const buildPts = (path) => {
        const seq = path.map((a) => (a.depot ? 0 : a.stop + 1));
        const pts = [], ptIdx = [], legOf = [];
        seq.forEach((loc, i) => {
          // Deux arrêts au même endroit (ex. : deux clients à la même adresse) : pas de trajet entre eux.
          const same = i > 0 && locs[loc][0] === locs[seq[i - 1]][0] && locs[loc][1] === locs[seq[i - 1]][1];
          if (!same) { pts.push(locs[loc]); ptIdx.push(loc); legOf[i] = pts.length - 2; } else legOf[i] = -1;
        });
        return { pts, ptIdx, legOf };
      };
      // Part « pénalités » du coût (passages à BM, client revu), à ajouter aux vrais km pour comparer.
      const penalty = (cand) => {
        let m = 0, prev = 0;
        cand.path.forEach((a, i) => { const loc = a.depot ? 0 : a.stop + 1; if (i > 0) m += C[prev][loc]; prev = loc; });
        return cand.cost - m;
      };

      let chosenPath = sol.path, built = buildPts(sol.path), route = null, compared = 0;
      if (compare && sol.top.length > 1) {
        setPlanStatus('warn', `Comparaison de ${sol.top.length} tournées possibles sur le vrai trajet…`);
        let bestReal = Infinity;
        for (const cand of sol.top) {
          const b = buildPts(cand.path);
          const rt = b.pts.length > 1 ? await routeAlong(b.pts, avoid) : { legs: [], line: [], usedAvoid: true };
          if (!rt) continue;
          compared += 1;
          const real = rt.legs.reduce((s, l) => s + l.distance, 0) + penalty(cand);
          if (real < bestReal) { bestReal = real; chosenPath = cand.path; built = b; route = rt; }
        }
      } else {
        setPlanStatus('warn', "Calcul de l'itinéraire détaillé…");
        route = built.pts.length > 1 ? await routeAlong(built.pts, avoid) : { legs: [], line: [], usedAvoid: true };
        if (compare) compared = 1;
      }
      const { pts, ptIdx, legOf } = built;
      if (!route) {
        // Repli : temps et distances de la matrice, tracé en lignes droites.
        route = {
          legs: ptIdx.slice(1).map((loc, i) => ({ duration: (Dur[ptIdx[i]] || [])[loc] || 0, distance: (Dist[ptIdx[i]] || [])[loc] || 0 })),
          line: pts.map((c) => [c[1], c[0]]),
          usedAvoid: matrixAvoid,
          approx: true,
        };
      }

      planStatus.className = 'status';
      renderResult({ truck, frac: tasks.map(share), startMin, wantedStart, tasks, stops, path: chosenPath, legOf, route, complete: sol.complete, matrixAvoid: matrixAvoid || compared > 0, avoid });
    } catch (e) {
      console.error(e);
      setPlanStatus('err', 'Erreur : ' + (e.message || e));
    } finally {
      btn.disabled = false;
    }
  });
  function stopName(s) { return s.clients.length ? s.clients.join(' / ') : s.addr.label; }

  // ── Schéma du camion ──────────────────────────────────────────────────
  // slotsContent[i] = machine sur l'emplacement i (0 = avant, contre la cabine) ou null.
  //   { name, sub, kind: 'del' (à livrer) | 'pick' (reprise), rank (ordre de chargement, facultatif) }
  function truckSvg(slotsContent, places) {
    const X0 = 30, W = 236, CAB = 80, H = 150;
    const total = X0 + W + CAB + 8;
    const parts = [];
    parts.push(`<polygon points="4,112 ${X0},94 ${X0},102 10,116" style="fill:var(--bm-gray)"/>`);
    parts.push(`<rect x="${X0}" y="94" width="${W}" height="10" style="fill:var(--bm-ink)"/>`);
    const cx = X0 + W + 4;
    parts.push(`<path d="M${cx} 104 V44 H${cx + 48} L${cx + CAB - 4} 70 V104 Z" style="fill:var(--bm-ink)"/>`);
    parts.push(`<path d="M${cx + 28} 50 H${cx + 46} L${cx + CAB - 12} 70 H${cx + 28} Z" style="fill:#cfe3ee"/>`);
    [X0 + 36, X0 + 90, cx + 46].forEach((wx) => parts.push(`<circle cx="${wx}" cy="112" r="12" style="fill:#222;stroke:#fff;stroke-width:3"/>`));
    // Machines de la cabine vers la rampe ; largeur proportionnelle à la place occupée.
    let right = X0 + W, used = 0;
    slotsContent.forEach((m) => {
      const bw = Math.min(m.frac, Math.max(0, 1 - used)) * W;
      used += m.frac;
      if (bw <= 0) return;
      const narrow = bw < 52;
      const gap = narrow ? 1.5 : 4;
      const x = right - bw + gap, w = bw - 2 * gap;
      right -= bw;
      const fill = m.kind === 'pick' ? 'var(--ok)' : 'var(--bm-red)';
      const fit = (s, px) => { const maxC = Math.max(3, Math.floor((w - 10) / px)); return s.length > maxC ? s.slice(0, maxC - 1) + '…' : s; };
      parts.push(`<rect x="${x}" y="22" width="${w}" height="68" style="fill:${fill}"><title>${esc(m.name)}</title></rect>`);
      if (narrow) {
        // Très petite machine (ex. 1/10) : texte écrit à la verticale pour rester lisible.
        // Le rang de chargement reste à l'horizontale en haut ; le nom utilise le reste de la hauteur.
        if (m.rank) parts.push(`<text x="${x + w / 2}" y="34" text-anchor="middle" style="fill:#fff;font:800 10px var(--font-body)">${m.rank}${m.rank === 1 ? 'er' : 'e'}</text>`);
        const top = m.rank ? 40 : 24, bottom = 88;
        const maxC = Math.floor((bottom - top) / 6.6);
        let label = m.name;
        if (label.length > maxC) label = label.slice(0, maxC - 1) + '…';
        const tx = x + w / 2, ty = (top + bottom) / 2;
        parts.push(`<text x="${tx}" y="${ty}" text-anchor="middle" dominant-baseline="central" transform="rotate(-90 ${tx} ${ty})" style="fill:#fff;font:700 11px var(--font-body)">${esc(label)}</text>`);
      } else if (w >= 100) {
        if (m.rank) parts.push(`<text x="${x + 6}" y="38" style="fill:#fff;font:800 13px var(--font-body)">${fit(m.rank + (m.rank === 1 ? 'er' : 'e') + ' chargé', 7.5)}</text>`);
        parts.push(`<text x="${x + 6}" y="${m.rank ? 60 : 52}" style="fill:#fff;font:700 16px var(--font-body)">${esc(fit(m.name, 9))}</text>`);
        parts.push(`<text x="${x + 6}" y="${m.rank ? 80 : 74}" style="fill:#fff;font:600 13px var(--font-body)">${esc(fit(m.sub, 7.5))}</text>`);
      } else {
        // Petite machine : texte plus petit, nom sur deux lignes.
        const maxC = Math.max(3, Math.floor((w - 8) / 6.6));
        const words = m.name.split(/\s+/), lines = [''];
        words.forEach((wd) => {
          const cur = lines[lines.length - 1];
          if (!cur) lines[lines.length - 1] = wd;
          else if ((cur + ' ' + wd).length <= maxC) lines[lines.length - 1] = cur + ' ' + wd;
          else lines.push(wd);
        });
        const two = lines.slice(0, 2).map((l, i) => (i === 1 && lines.length > 2 ? l + '…' : l)).map((l) => (l.length > maxC ? l.slice(0, maxC - 1) + '…' : l));
        if (m.rank) parts.push(`<text x="${x + 4}" y="36" style="fill:#fff;font:800 11px var(--font-body)">${m.rank}${m.rank === 1 ? 'er' : 'e'}</text>`);
        two.forEach((l, i) => parts.push(`<text x="${x + 4}" y="${(m.rank ? 53 : 45) + i * 14}" style="fill:#fff;font:700 12px var(--font-body)">${esc(l)}</text>`));
        const short = m.kind === 'pick' ? 'reprise' : m.sub.replace('→ arrêt n° ', '→ n°');
        parts.push(`<text x="${x + 4}" y="84" style="fill:#fff;font:600 11px var(--font-body)">${esc(short.length > maxC + 1 ? short.slice(0, maxC) : short)}</text>`);
      }
    });
    // Place restante : un seul bloc « libre » (sans nombre de places : ça dépend du camion).
    const free = Math.max(0, 1 - used);
    if (free > 0.02) {
      const bw = free * W, x = right - bw + 4, w = bw - 8;
      parts.push(`<rect x="${x}" y="22" width="${w}" height="68" style="fill:none;stroke:var(--line-strong);stroke-width:2;stroke-dasharray:6 5"/>`);
      if (w > 36) parts.push(`<text x="${x + w / 2}" y="61" text-anchor="middle" style="fill:var(--text-dim);font:600 13px var(--font-body)">libre</text>`);
    }
    parts.push(`<text x="${X0}" y="${H - 4}" style="fill:var(--text-dim);font:700 12px var(--font-display);letter-spacing:.06em">◄ RAMPE</text>`);
    parts.push(`<text x="${cx + CAB - 6}" y="${H - 4}" text-anchor="end" style="fill:var(--text-dim);font:700 12px var(--font-display);letter-spacing:.06em">CABINE ►</text>`);
    return `<svg viewBox="0 0 ${total} ${H}" role="img" aria-label="Chargement du camion">${parts.join('')}</svg>`;
  }
  const PAUSE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M4 9h13v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z"/><path d="M17 11h2a2 2 0 0 1 0 4h-2"/><path d="M8 3v3M12 3v3"/></svg>';
  const TRUCK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M2 6h12v10H2z"/><path d="M14 9h4l3 3.5V16h-7"/><circle cx="6" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/></svg>';

  // ── 3. Résultat ───────────────────────────────────────────────────────
  function renderResult(r) {
    const d = state.fleet.durations;
    const startMin = r.startMin, endMin = toMin(state.day.end);
    const names = r.tasks.map(machineName);
    const lateList = [];
    // Numéro de passage de chaque arrêt, et arrêt où chaque machine est livrée
    const visitNo = [], deliveredAt = {};
    let cnt = 0;
    r.path.forEach((a, i) => { if (!a.depot) { visitNo[i] = ++cnt; a.delivered.forEach((k) => { deliveredAt[k] = cnt; }); } });

    const items = [], markers = [];
    let t = 0, driveTotal = 0, distTotal = 0;
    let onboard = [];                                   // contenu du plateau, de l'avant (cabine) vers l'arrière
    const list = (ks) => ks.map((k) => esc(names[k])).join(', ');
    const placeName = (a) => (a.depot ? BM : stopName(r.stops[a.stop]));
    const slotsNow = (ranks) => onboard.map((m) => ({
      frac: r.frac[m.k],
      name: names[m.k],
      sub: m.kind === 'pick' ? 'reprise' : '→ arrêt n° ' + deliveredAt[m.k],
      kind: m.kind,
      rank: ranks ? ranks.get(m.k) : 0,
    }));
    const row = (cls, text, truck) =>
      `<li class="${cls}"><div class="step-row"><div class="step-text">${text}</div><div class="step-truck">${truck}</div></div></li>`;

    // Pause midi : prise à la fin d'une étape, dès que l'heure de début de pause est atteinte
    // (ou un peu avant si le trajet suivant ferait passer toute la plage de pause sur la route).
    const pStart = (toMin(state.day.pauseStart) - startMin) * 60;
    const pLen = (toMin(state.day.pauseEnd) - toMin(state.day.pauseStart)) * 60;
    let paused = !state.day.pause || pLen <= 0;
    function maybePause(nextDur, where) {
      if (paused) return;
      if (t >= pStart || (t >= pStart - 1800 && t + nextDur > pStart + pLen)) {
        const from = t;
        t += pLen;
        paused = true;
        items.push(`<li class="pause"><span class="leg-ico">${PAUSE_ICON}</span><span><b>Pause midi</b> · ${clock(startMin, from)} → ${clock(startMin, t)}
          <span class="hint">(${esc(where)})</span></span></li>`);
      }
    }

    r.path.forEach((a, i) => {
      if (i > 0) {
        const leg0 = r.legOf[i] >= 0 ? (r.route.legs[r.legOf[i]] || { duration: 0 }) : { duration: 0 };
        maybePause(leg0.duration, 'à ' + placeName(r.path[i - 1]));
      }
      // Trajet jusqu'à cette étape
      if (i > 0 && r.legOf[i] >= 0) {
        const leg = r.route.legs[r.legOf[i]] || { duration: 0, distance: 0 };
        const dep = t;
        t += leg.duration; driveTotal += leg.duration; distTotal += leg.distance;
        items.push(`<li class="leg"><span class="leg-ico">${TRUCK_ICON}</span><span><b>Route vers ${esc(placeName(a))}</b>
          · ${km(leg.distance)} · ${dur(leg.duration)} <span class="hint">(${clock(startMin, dep)} → ${clock(startMin, t)})</span></span></li>`);
      }
      if (a.depot) {
        const parts = [];
        if (a.unload.length) parts.push(`<div class="what">Décharger les reprises : ${list(a.unload)}</div>`);
        onboard = onboard.filter((m) => m.kind !== 'pick');
        let ranks = null;
        if (a.load.length) {
          // Ordre de chargement : la machine livrée en dernier est chargée en premier (contre la cabine).
          const next = [];
          for (let j = i + 1; j < r.path.length && !r.path[j].depot; j++) next.push(...r.path[j].delivered);
          const order = next.filter((k) => a.load.includes(k)).reverse();
          parts.push(`<div class="what">Charger dans cet ordre :<ol>${order.map((k) => `<li>${esc(names[k])}</li>`).join('')}</ol></div>`);
          onboard = order.map((k) => ({ k, kind: 'del' }));
          ranks = new Map(order.map((k, j) => [k, j + 1]));
        }
        const arrive = t;
        t += a.unload.length * d.unloadDepot * 60 + a.load.length * d.load * 60;
        const title = i === 0 ? `Départ de ${BM}` : (a.end ? `Retour à ${BM}` : `Passage à ${BM}`);
        const time = i === 0 ? `${clock(startMin, arrive)} → départ ${clock(startMin, t)}`
          : clock(startMin, arrive) + (a.end ? (t > arrive ? ` → terminé ${clock(startMin, t)}` : '') : ` → départ ${clock(startMin, t)}`);
        items.push(row('depot', `<div class="t">${time}</div><div class="where">${title}</div>${parts.join('')}`, truckSvg(slotsNow(ranks), r.truck.places)));
        if (i === 0) markers.push({ lat: state.fleet.depot.lat, lng: state.fleet.depot.lng, label: 'BM', cls: 'depot', html: `<strong>${BM}</strong><br>${esc(state.fleet.depot.label)}` });
      } else {
        const stop = r.stops[a.stop], no = visitNo[i];
        const arrive = t;
        t += a.delivered.length * d.deliver * 60 + a.picked.length * d.pickup * 60;
        onboard = onboard.filter((m) => !a.delivered.includes(m.k)).concat(a.picked.map((k) => ({ k, kind: 'pick' })));
        const lines = [];
        if (a.delivered.length) lines.push(`<div class="what"><span class="op-deliver">Livrer</span> : ${list(a.delivered)}</div>`);
        if (a.picked.length) lines.push(`<div class="what"><span class="op-pickup">Récupérer</span> : ${list(a.picked)}</div>`);
        let dlHtml = '';
        if (stop.before) {
          const lateMin = Math.round(startMin + arrive / 60 - toMin(stop.before));
          if (lateMin > 0) {
            lateList.push(`${stopName(stop)} (arrivée ${clock(startMin, arrive)} au lieu d'avant ${stop.before.replace(':', 'h')})`);
            dlHtml = ` <span class="dl late">avant ${stop.before.replace(':', 'h')} · ${lateMin} min de retard</span>`;
          } else dlHtml = ` <span class="dl ok">avant ${stop.before.replace(':', 'h')} ✓</span>`;
        }
        const text = `<div class="t">${clock(startMin, arrive)} <span class="hint">→ ${clock(startMin, t)}</span>${dlHtml}</div>
          <div class="where">${no}. ${esc(stopName(stop))}</div>${lines.join('')}
          ${stop.clients.length ? `<div class="what hint">${esc(stop.addr.label)}</div>` : ''}`;
        items.push(row(a.delivered.length ? 'deliver' : 'pickup', text, truckSvg(slotsNow(null), r.truck.places)));
        markers.push({ lat: stop.addr.lat, lng: stop.addr.lng, label: String(no), cls: a.delivered.length ? '' : 'pickup',
          html: `<strong>${no}. ${esc(stopName(stop))}</strong><br>${esc(stop.addr.label)}`
            + (a.delivered.length ? `<br>Livrer : ${list(a.delivered)}` : '') + (a.picked.length ? `<br>Récupérer : ${list(a.picked)}` : '')
            + `<br>Arrivée ${clock(startMin, arrive)}` });
      }
    });

    const passes = r.path.filter((a, i) => a.depot && i > 0 && !a.end).length;   // hors départ et retour final
    el('resultSummary').innerHTML = `
      <div><small>Distance</small><b>${km(distTotal)}</b></div>
      <div><small>Conduite</small><b>${dur(driveTotal)}</b></div>
      <div><small>Fin de la journée</small><b>${clock(startMin, t)}</b></div>
      <div><small>Arrêts clients</small><b>${cnt}</b></div>
      <div><small>Passages à ${BM}</small><b>${passes}</b></div>`;

    const warns = [];
    const over = startMin + t / 60 - endMin;
    if (over > 0) warns.push(`La journée dépasse l'heure de fin de ${dur(over * 60)}.`);
    if (startMin < r.wantedStart) {
      warns.push(`Début de journée avancé à ${clock(startMin, 0)} (au lieu de ${clock(r.wantedStart, 0)}) pour respecter les horaires impératifs.`);
    }
    if (lateList.length) warns.push('Horaire impératif impossible à tenir' + (startMin <= 7 * 60 ? ', même en commençant à 07h00' : '') + ' : ' + lateList.join(' ; ') + '.');
    if (!r.matrixAvoid && r.avoid.length) warns.push("L'itinéraire détaillé n'a pas pu être calculé : la tournée a été choisie sans tenir compte des options sans autoroute / sans péage.");
    if (!r.route.usedAvoid && r.avoid.length) warns.push("Les options sans autoroute / sans péage n'ont pas pu être appliquées à l'itinéraire : vérifiez le trajet.");
    if (r.route.approx) warns.push('Itinéraire détaillé indisponible : horaires estimés et tracé simplifié (lignes droites) sur la carte.');
    if (!r.complete) warns.push("Beaucoup de machines : la tournée proposée est très bonne mais n'est pas garantie comme la plus courte possible.");
    const w = el('resultWarn');
    w.className = warns.length ? 'status show warn' : 'status';
    w.innerHTML = warns.map(esc).join('<br>');

    el('timeline').innerHTML = items.join('');
    // Sous-titre de l'impression : camion, date du jour et horaires
    const dt = state.day.date ? new Date(state.day.date + 'T12:00:00') : new Date();
    const dayLabel = dt.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    el('printSub').textContent = `${dayLabel.charAt(0).toUpperCase() + dayLabel.slice(1)} · ${clock(startMin, 0)} → ${clock(startMin, t)} · ${km(distTotal)}`;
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
    state.lastBounds = bounds.length ? bounds : null;
    if (bounds.length) {
      state.routeMap.fitBounds(bounds, { padding: [30, 30] });
      setTimeout(() => { state.routeMap.invalidateSize(); state.routeMap.fitBounds(bounds, { padding: [30, 30] }); }, 250);
    }
  }

  el('btnPrint').addEventListener('click', () => window.print());
  // Impression : la carte change de taille, on la recadre sur la tournée avant et après.
  function refitMap() {
    if (!state.routeMap || !state.lastBounds) return;
    state.routeMap.invalidateSize();
    state.routeMap.fitBounds(state.lastBounds, { padding: [20, 20], animate: false });
  }
  window.addEventListener('beforeprint', refitMap);
  window.addEventListener('afterprint', refitMap);
  if (window.matchMedia) window.matchMedia('print').addEventListener('change', refitMap);

  // ── Init ──────────────────────────────────────────────────────────────
  (async function init() {
    const session = await requireSession('../pages/login.html');
    if (!session) return;
    state.userId = (session.user && session.user.id) || 'anon';
    renderNavAccount('navAccount', '../pages/');
    const profile = await loadCurrentProfile();
    state.canManage = !!(profile && profile.is_gestionnaire);

    state.toolId = new URLSearchParams(location.search).get('tool');
    if (!state.toolId) { el('notFoundStep').hidden = false; return; }
    const { data: tool, error } = await supabaseClient.from('tools').select('*').eq('id', state.toolId).single();
    if (error || !tool) { el('notFoundStep').hidden = false; return; }
    state.tool = tool;
    tool.config = tool.config || {};
    el('backLink').href = 'transport.html?tool=' + encodeURIComponent(tool.id);
    el('backLink').textContent = tool.name || 'Transport/Déplacement';

    state.fleet = T.normalizeFleet(tool.config.fleet);
    loadDay();
    const todayIso = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    if (!state.day.date || state.day.date < todayIso) state.day.date = todayIso;
    renderDay();
    renderTasks();
    el('mainSteps').hidden = false;
  })();
})();
