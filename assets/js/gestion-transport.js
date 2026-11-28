/* Logicop — Page Gestion : paramètres de « Organiser un transport »
   (adresse de Beauce Matériel, durées, camions), enregistrés dans tools.config.fleet de l'outil Transport. */

(function () {
  'use strict';

  const T = window.LogicopTransport;
  const el = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const DUR_FIELDS = { fleetDurLoad: 'load', fleetDurUnloadDepot: 'unloadDepot', fleetDurDeliver: 'deliver', fleetDurPickup: 'pickup' };

  const state = { tools: [], toolId: null, fleet: null, depotBound: false };

  function setStatus(type, msg) {
    const s = el('fleetStatus');
    s.className = 'status show ' + type;
    s.textContent = msg;
  }

  function renderTrucks() {
    const body = el('fleetTrucksBody');
    body.innerHTML = '';
    state.fleet.trucks.forEach((t, i) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><input type="text" class="t-name" value="${esc(t.name)}" aria-label="Nom du camion"></td>
        <td class="num-cell"><input type="number" class="t-max" min="1" step="1" value="${t.places}" aria-label="Nombre de places du camion"></td>
        <td style="text-align:center;"><input type="checkbox" class="t-hw"${t.avoidHighways ? ' checked' : ''} aria-label="Sans autoroute par défaut"></td>
        <td style="text-align:center;"><input type="checkbox" class="t-toll"${t.avoidTolls ? ' checked' : ''} aria-label="Sans péage par défaut"></td>
        <td><button type="button" class="danger t-del"${state.fleet.trucks.length < 2 ? ' disabled' : ''}>Supprimer</button></td>`;
      tr.querySelector('.t-name').addEventListener('input', (e) => { t.name = e.target.value; });
      tr.querySelector('.t-max').addEventListener('input', (e) => { t.places = Math.max(1, Math.floor(Number(e.target.value) || 10)); });
      tr.querySelector('.t-hw').addEventListener('change', (e) => { t.avoidHighways = e.target.checked; });
      tr.querySelector('.t-toll').addEventListener('change', (e) => { t.avoidTolls = e.target.checked; });
      tr.querySelector('.t-del').addEventListener('click', () => { state.fleet.trucks.splice(i, 1); renderTrucks(); });
      body.appendChild(tr);
    });
  }

  function renderTypes() {
    const body = el('fleetTypesBody');
    body.innerHTML = '';
    el('fleetTypesEmpty').hidden = state.fleet.types.length > 0;
    state.fleet.types.forEach((ty, i) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><input type="text" class="ty-name" value="${esc(ty.name)}" placeholder="ex : Chariot 2,5 t" aria-label="Nom du type"></td>
        <td><div class="scale-cell"><input type="text" inputmode="decimal" class="ty-scale" value="${T.fmtScale(ty.scale)}" aria-label="Échelle : places sur 10"><span>/ 10</span></div></td>
        <td><button type="button" class="danger ty-del">Supprimer</button></td>`;
      tr.querySelector('.ty-name').addEventListener('input', (e) => { ty.name = e.target.value; });
      tr.querySelector('.ty-scale').addEventListener('change', (e) => {
        const v = T.parseScale(e.target.value);
        if (v) ty.scale = v;
        e.target.value = T.fmtScale(ty.scale);          // valeur invalide : on remet la précédente
      });
      tr.querySelector('.ty-del').addEventListener('click', () => { state.fleet.types.splice(i, 1); renderTypes(); });
      body.appendChild(tr);
    });
  }
  el('btnFleetAddType').addEventListener('click', () => {
    state.fleet.types.push({ id: T.uid(), name: '', scale: 5 });
    renderTypes();
    const inputs = el('fleetTypesBody').querySelectorAll('.ty-name');
    if (inputs.length) inputs[inputs.length - 1].focus();
  });

  function loadTool(toolId) {
    const tool = state.tools.find((t) => t.id === toolId);
    state.toolId = toolId;
    state.fleet = T.normalizeFleet((tool.config || {}).fleet);
    // Champ adresse : branché une seule fois, il écrit toujours dans la flotte affichée.
    const input = el('fleetDepotInput');
    if (!state.depotBound) {
      T.attachAddress(el('fleetDepotWrap'), input, null, (r) => { if (r) state.fleet.depot = r; }, () => state.fleet.depot);
      state.depotBound = true;
    }
    const known = (tool.config || {}).fleet && (tool.config.fleet.depot);
    input.value = known ? state.fleet.depot.label : '';
    el('fleetDepotWrap').classList.toggle('ok', !!known);
    Object.entries(DUR_FIELDS).forEach(([id, key]) => { el(id).value = state.fleet.durations[key]; });
    renderTypes();
    renderTrucks();
    el('fleetStatus').className = 'status';
  }

  Object.entries(DUR_FIELDS).forEach(([id, key]) => el(id).addEventListener('input', () => {
    state.fleet.durations[key] = Math.max(0, Number(el(id).value) || 0);
  }));
  el('fleetTool').addEventListener('change', (e) => loadTool(e.target.value));
  el('btnFleetAddTruck').addEventListener('click', () => {
    state.fleet.trucks.push({ id: T.uid(), name: 'Camion ' + (state.fleet.trucks.length + 1), places: 10, avoidHighways: false, avoidTolls: false });
    renderTrucks();
  });

  el('btnFleetSave').addEventListener('click', async () => {
    if (!el('fleetDepotWrap').classList.contains('ok')) {
      setStatus('warn', "Choisissez l'adresse de Beauce Matériel dans la liste proposée avant d'enregistrer.");
      return;
    }
    if (state.fleet.trucks.some((t) => !t.name.trim())) { setStatus('warn', 'Donnez un nom à chaque camion.'); return; }
    state.fleet.types = state.fleet.types.filter((x) => x.name.trim());     // lignes de type laissées vides : ignorées
    state.fleet.types.forEach((x) => { x.name = x.name.trim(); });
    renderTypes();
    const btn = el('btnFleetSave');
    btn.disabled = true;
    // On relit la config actuelle pour ne pas écraser les tarifs modifiés entre-temps.
    const { data: fresh, error: e1 } = await supabaseClient.from('tools').select('config').eq('id', state.toolId).single();
    if (e1) { setStatus('err', 'Erreur : ' + e1.message); btn.disabled = false; return; }
    const config = Object.assign({}, fresh.config || {}, { fleet: T.fleetToSave(state.fleet) });
    const { error } = await supabaseClient.from('tools').update({ config, updated_at: new Date().toISOString() }).eq('id', state.toolId);
    btn.disabled = false;
    if (error) { setStatus('err', 'Erreur : ' + error.message); return; }
    const tool = state.tools.find((t) => t.id === state.toolId);
    tool.config = config;
    setStatus('ok', 'Paramètres enregistrés.');
  });

  (async function init() {
    const session = await requireSession('login.html');
    if (!session) return;
    const profile = await loadCurrentProfile();
    if (!profile || !(profile.is_gestionnaire || profile.is_admin)) return;

    const { data, error } = await supabaseClient.from('tools').select('id, name, config').order('name');
    if (error) { console.error(error); return; }
    state.tools = (data || []).filter((t) => (t.config || {}).appType === 'transport');
    if (!state.tools.length) return;                                  // pas d'outil transport : section masquée

    el('fleetTool').innerHTML = state.tools.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('');
    el('fleetToolRow').hidden = state.tools.length < 2;
    el('fleetStep').hidden = false;
    el('fleetForm').hidden = false;
    loadTool(state.tools[0].id);
  })();
})();
