(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v === null || v === undefined ? "" : v)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const S = {
    status: null,
    targets: [],
    targetId: null,
    scope: null,
    toolTargetId: null,
    toolName: null,
    toolResult: null,
    suites: [],
    suite: null,
    runs: [],
    report: null,
    selectedReportCase: null,
    audit: null,
    auditScope: null,
    selectedAuditTool: null,
    models: {},
    modelsLoading: false,
    roles: { host: { profile: "", model: "" }, judge: { profile: "", model: "" }, generator: { profile: "", model: "" } },
    modelFilters: { host: "", judge: "", generator: "" },
    savingRoles: false,
    bootStage: "",
    probing: "",
    liveTimer: null,
    live: null,
    lastCalls: {},
    activeCall: null,
    editCase: null,
    view: "cockpit",
  };

  async function api(path, opts = {}) {
    const init = { method: opts.method || "GET", headers: {} };
    if (opts.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    const res = await fetch(path, init);
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) {
      const detail = data && (data.detail || data.error);
      throw new Error(typeof detail === "string" ? detail : `Request failed (${res.status})`);
    }
    return data;
  }

  function toast(msg, ms = 3600) {
    const wrap = $("toasts");
    if (!wrap) return;
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    wrap.appendChild(el);
    window.setTimeout(() => el.remove(), ms);
  }

  const verdictClass = (v) => (v === "pass" ? "pass" : v === "fail" ? "fail" : "warn");
  const verdictLabel = (v) => (v === "pass" ? "pass" : v === "fail" ? "fail" : "needs work");
  const currentTarget = () => S.targets.find((t) => t.id === S.targetId) || null;
  const isFleet = () => S.scope === "fleet";
  const scopeTargets = () => (isFleet() ? S.targets.slice() : (currentTarget() ? [currentTarget()] : []));
  const scopeTargetIds = () => scopeTargets().map((t) => t.id);
  const scopeNames = () => scopeTargets().map((t) => t.name);
  const profileList = () => ((S.status && S.status.profiles) || []);
  function modelsFor(p, info) {
    const list = (info && info.models && info.models.length) ? info.models : (p && p.model ? [p.model] : []);
    return list.slice();
  }
  function resolveRole(role) {
    const ready = profileList().filter((p) => p.ready);
    if (!ready.length) return { profile: "", model: "", profileLabel: "", list: [] };
    const saved = role || {};
    let pid = saved.profile || "";
    if (!ready.some((p) => p.id === pid)) pid = ready[0].id;
    const info = ready.find((p) => p.id === pid) || ready[0];
    const list = modelsFor(info, S.models[pid]);
    let model = saved.model || info.model || "";
    if (!list.includes(model)) model = list[0] || "";
    return { profile: pid, model, profileLabel: info.label, list };
  }
  const roles = () => ({ host: resolveRole(S.roles.host), judge: resolveRole(S.roles.judge), generator: resolveRole(S.roles.generator) });

  /* ---------------------------------------------------------------- */
  /* Models and status                                                 */
  /* ---------------------------------------------------------------- */
  async function loadModels(refresh) {
    try {
      const data = await api(`/api/models${refresh ? "?refresh=1" : ""}`);
      S.models = data.models || {};
    } catch (e) {
      S.models = {};
    }
  }

  function initRoles() {
    const defs = (S.status && S.status.roles) || {};
    ["host", "judge", "generator"].forEach((key) => {
      if (!S.roles[key]) S.roles[key] = { profile: "", model: "" };
      const def = defs[key] || {};
      if (!S.roles[key].profile && def.profile) S.roles[key].profile = def.profile;
      if (!S.roles[key].model && def.model) S.roles[key].model = def.model;
      if (!S.roles[key].profile) S.roles[key].profile = "openai";
    });
  }

  function renderModels() {
    initRoles();
    updateModelLabels();
    if (S.view === "models") renderModelsPage();
  }

  function updateModelLabels() {
    const st = S.status || {};
    const r = rolesSafe();
    const profiles = st.profiles || [];
    const ready = profiles.filter((p) => p.ready).length;
    const pill = $("modelPill");
    const ok = Boolean(r.judge && r.judge.model);
    if (pill) {
      pill.className = `model-pill ${ok ? "ok" : "warn"}${S.modelsLoading ? " loading" : ""}`;
      pill.title = "Open model settings";
      pill.setAttribute("aria-label", "Open model settings");
    }
    const pillText = $("modelPillText");
    if (pillText) {
      if (S.modelsLoading) pillText.textContent = "Models · loading lists…";
      else if (ready) pillText.textContent = `Models · ${ready}/${profiles.length} ready`;
      else pillText.textContent = "Models · setup needed";
    }
    updateHubModels();
  }

  function updateHubModels() {
    const r = rolesSafe();
    const set = (id, chipId, label, model) => {
      const el = $(id);
      if (el) el.textContent = model || "not set";
      const chip = $(chipId);
      if (chip) chip.title = model ? `${label} model: ${model}` : `${label} model not set`;
    };
    set("hubHost", "lcHostChip", "Host", r.host && r.host.model);
    set("hubJudge", "lcJudgeChip", "Judge", r.judge && r.judge.model);
  }

  function rolesSafe() {
    try { return roles(); } catch (e) {
      const empty = { profile: "", model: "", profileLabel: "", list: [] };
      return { host: empty, judge: empty, generator: empty };
    }
  }

  let rolesSaveTimer = null;
  const ROLE_META = {
    host: ["Host model", "Runs the agent and calls MCP tools"],
    judge: ["Judge model", "Scores DeepEval metrics and writes the reasons"],
    generator: ["Case generator", "Writes draft test cases from the server tools"],
  };

  function roleModelOptions(key) {
    const r = rolesSafe()[key] || {};
    const list = (r.list || []).slice();
    const filter = (S.modelFilters[key] || "").trim().toLowerCase();
    const current = r.model || "";
    let shown = filter ? list.filter((m) => m.toLowerCase().includes(filter)) : list;
    if (current && !shown.includes(current)) shown = [current, ...shown];
    if (!shown.length) return `<option value="">No model matches the filter</option>`;
    return shown.map((m) => `<option value="${esc(m)}"${m === current ? " selected" : ""}>${esc(m)}</option>`).join("");
  }

  function parseModelList(text) {
    const raw = String(text || "").trim();
    if (!raw) return [];
    const out = [];
    const push = (v) => {
      const clean = String(v || "").trim().replace(/^["']+|["']+$/g, "").trim();
      if (!clean || clean.length > 120) return;
      if (/^(deployment|deployment name|name|creator|model|model version|version)$/i.test(clean)) return;
      if (clean.includes(" ") && !/[\\/]/.test(clean)) return;
      if (!out.includes(clean)) out.push(clean);
    };
    if (raw.startsWith("[") || raw.startsWith("{")) {
      try {
        const walk = (node) => {
          if (typeof node === "string") { push(node); return; }
          if (Array.isArray(node)) { node.forEach(walk); return; }
          if (node && typeof node === "object") {
            for (const k of ["deploymentName", "deployment_name", "deployment", "name", "id", "model"]) {
              if (typeof node[k] === "string") { push(node[k]); return; }
            }
            Object.values(node).forEach(walk);
          }
        };
        const data = JSON.parse(raw);
        const rows = Array.isArray(data) ? data : (data.deployments || data.data || data.value || data.models || data.items || data);
        walk(rows);
        if (out.length) return out;
      } catch (e) { /* fall through to text parsing */ }
    }
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const split = (line) => line.includes("\t") ? line.split("\t") : line.includes("|") ? line.split("|") : line.includes(",") ? line.split(",") : line.split(/\s{2,}/);
    const looksLikeId = (c) => /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/.test(c) && c.length >= 3 && c.length <= 120 && /[A-Za-z]/.test(c);
    let depCol = -1;
    for (const line of lines) {
      const cells = split(line).map((c) => c.trim());
      if (depCol < 0 && /deployment/i.test(line) && /name/i.test(line)) {
        const idx = cells.findIndex((c) => /deployment/i.test(c) && /name/i.test(c));
        if (idx >= 0) { depCol = idx; continue; }
      }
      if (cells.length <= 1) {
        push(line);
        continue;
      }
      let pick = "";
      if (depCol >= 0 && cells[depCol]) pick = cells[depCol];
      if (!pick) {
        const cands = cells.filter((c) => looksLikeId(c));
        pick = cands.length ? cands[cands.length - 1] : "";
      }
      if (pick) push(pick);
    }
    return out;
  }

  function roleCard(key) {
    const meta = ROLE_META[key] || [key, ""];
    const r = rolesSafe()[key] || { list: [] };
    const profiles = profileList();
    const list = r.list || [];
    const readyProfiles = profiles.filter((p) => p.ready);
    if (!readyProfiles.length) {
      return `<div class="mrole-card"><div class="mrole-head"><span class="p-kicker">${esc(meta[0])}</span><em>${esc(meta[1])}</em></div><div class="mrole-empty">No ready provider. Add an API key in the provider cards below.</div></div>`;
    }
    const providerOpts = profiles.filter((p) => p.ready || p.id === r.profile).map((p) =>
      `<option value="${esc(p.id)}"${p.id === r.profile ? " selected" : ""}>${esc(p.label)}${p.ready ? "" : " · not ready"}</option>`
    ).join("");
    const chosen = profiles.find((p) => p.id === r.profile) || {};
    return `<div class="mrole-card">
      <div class="mrole-head"><span class="p-kicker">${esc(meta[0])}</span><em>${esc(meta[1])}</em></div>
      <div class="mrole-fields">
        <label class="mfield"><span>Provider</span><select data-role-profile="${key}">${providerOpts}</select></label>
        <label class="mfield mfield-model"><span>Model <em>${list.length} available</em></span>
          ${list.length > 8 ? `<input type="text" class="mfilter" data-role-filter="${key}" value="${esc(S.modelFilters[key] || "")}" placeholder="Filter ${list.length} models…" autocomplete="off" spellcheck="false">` : ""}
          <select data-role-model="${key}" id="roleModel-${key}">${roleModelOptions(key)}</select>
        </label>
      </div>
      <div class="mrole-status"><span class="status-dot${chosen.ready ? "" : " idle"}"></span>${chosen.ready ? `Uses ${esc(chosen.label)} · ${esc(r.model || "no model")}` : esc(chosen.problem || "Provider is not ready.")}</div>
    </div>`;
  }

  function renderRolesPanel() {
    const box = $("rolesPanel");
    if (!box) return;
    box.innerHTML = `<div class="ev-panel-head">
        <div><span class="p-kicker">Roles</span><h3>Pick a model for each role</h3><p>Host runs the task with the MCP tools. Judge scores the result with DeepEval. Generator writes draft cases. Each choice saves to .env when you pick it.</p></div>
        <span class="chip blue">saved to .env</span>
      </div>
      <div class="mroles">${roleCard("host")}${roleCard("judge")}${roleCard("generator")}</div>
      <div class="mroles-foot"><span class="mp-note">Host and judge models must support tool calling. Use Refresh model lists after you change a key or add a deployment.</span><button class="btn btn-small btn-ghost" type="button" id="saveRolesBtn">Save role choices</button></div>`;
  }

  async function saveRoles(silent) {
    if (S.savingRoles) return;
    const r = roles();
    if (!r.host.profile) return;
    const body = {
      host: { profile: r.host.profile, model: r.host.model },
      judge: { profile: r.judge.profile, model: r.judge.model },
      generator: { profile: r.generator.profile, model: r.generator.model },
    };
    S.savingRoles = true;
    try {
      const res = await api("/api/settings/roles", { method: "POST", body });
      if (res.status) S.status = res.status;
      updateModelLabels();
      if (!silent) toast("Role choices saved to .env.", 2600);
    } catch (e) {
      toast(e.message, 5000);
    } finally {
      S.savingRoles = false;
    }
  }

  function queueSaveRoles() {
    window.clearTimeout(rolesSaveTimer);
    rolesSaveTimer = window.setTimeout(() => saveRoles(true), 450);
  }

  function providerStatusChip(p) {
    if (p.ready) return `<span class="mprov-state ok"><span class="status-dot"></span>ready</span>`;
    return `<span class="mprov-state warn"><span class="status-dot"></span>${esc(p.hasKey ? "setup needed" : "no key")}</span>`;
  }

  function providerCard(p) {
    const info = (S.models || {})[p.id] || {};
    const count = (info.models || []).length;
    const extra = (p.extraModels || []).join("\n");
    const isAzure = p.provider === "azure";
    const keyPlaceholder = p.hasKey ? "•••••• saved · type to replace" : "Paste API key";
    const listNote = info.ok ? `${count} models loaded` : (info.error || "Model list not loaded yet");
    const listNoteTitle = esc(listNote);
    const commonKey = `<label class="mfield mfield-wide"><span>API key <em>${p.hasKey ? "saved in .env" : "missing"}</em></span><input type="password" data-profile-field="apiKey" value="" placeholder="${esc(keyPlaceholder)}" autocomplete="new-password" spellcheck="false"></label>`;
    let fields = "";
    if (isAzure) {
      fields = `
        <label class="mfield"><span>Endpoint</span><input type="text" data-profile-field="endpoint" value="${esc(p.endpoint || "")}" placeholder="https://your-host" spellcheck="false"></label>
        <label class="mfield"><span>Deployment <em>default model</em></span><input type="text" data-profile-field="deployment" value="${esc(p.deployment || "")}" placeholder="deployment name" spellcheck="false"></label>
        <label class="mfield"><span>API version</span><input type="text" data-profile-field="apiVersion" value="${esc(p.apiVersion || "")}" placeholder="2024-02-15-preview" spellcheck="false"></label>
        <label class="mfield"><span>Default model <em>optional</em></span><input type="text" data-profile-field="model" value="${esc(p.model || "")}" placeholder="same as deployment" spellcheck="false"></label>
        <label class="mfield mfield-wide"><span>More deployments / models <em>one per line; write name@api-version to use a different API version</em></span><textarea data-profile-field="extraModels" rows="4" placeholder="Paste deployment names one per line, or paste rows from the Azure deployments page.&#10;gpt-4o-mini-2024-07-18&#10;gpt-5-2025-08-07@2025-04-01-preview">${esc(extra)}</textarea></label>
        <label class="mfield mfield-wide"><span>Import deployment list from a file <em>optional · .txt .csv .tsv .json</em></span><input type="file" class="mfile-input" data-import-models="${esc(p.id)}" accept=".txt,.csv,.tsv,.json,text/plain,text/csv,application/json"></label>
        ${commonKey}`;
    } else {
      fields = `
        <label class="mfield"><span>Base URL</span><input type="text" data-profile-field="baseUrl" value="${esc(p.baseUrl || "")}" placeholder="https://api.openai.com/v1" spellcheck="false"></label>
        <label class="mfield"><span>Default model</span><input type="text" data-profile-field="model" value="${esc(p.model || "")}" placeholder="model name" spellcheck="false"></label>
        <label class="mfield mfield-wide"><span>Extra models <em>one per line, or paste a table</em></span><textarea data-profile-field="extraModels" rows="3" placeholder="Add model ids that the provider list does not show">${esc(extra)}</textarea></label>
        <label class="mfield mfield-wide"><span>Import model list from a file <em>optional · .txt .csv .tsv .json</em></span><input type="file" class="mfile-input" data-import-models="${esc(p.id)}" accept=".txt,.csv,.tsv,.json,text/plain,text/csv,application/json"></label>
        ${commonKey}`;
    }
    return `<section class="panel ev-panel-pad mprov-card" data-profile-card="${esc(p.id)}">
      <div class="mprov-head">
        <div class="mprov-title"><span class="mprov-label">${esc(p.label)}</span><code>${esc(p.id)}</code>${p.custom ? `<span class="chip">added provider</span>` : `<span class="chip">built in</span>`}</div>
        <div class="mprov-right">${providerStatusChip(p)}<span class="mprov-count" title="${listNoteTitle}">${esc(listNote)}</span></div>
      </div>
      ${p.problem ? `<div class="mprov-problem">${esc(p.problem)}</div>` : ""}
      <div class="mprov-fields">${fields}</div>
      <div class="mprov-foot">
        ${p.custom ? `<button class="btn btn-small btn-ghost mprov-remove" type="button" data-remove-provider="${esc(p.id)}">Remove provider</button>` : ""}
        <span class="mprov-hint">${isAzure ? "Azure uses the deployment name in the URL. Only deployments that exist on the gateway and are allowed for your key work. A plain name uses the API version above. Write name@api-version (for example gpt-5-2025-08-07@2025-04-01-preview) to use another version for that deployment. When you change the deployment or API version, the old name stays in the model list. Paste more deployment names above or import a file." : "Keys are stored in .env on this server. The browser never sees a saved key."}</span>
        <button class="btn btn-small btn-primary" type="button" data-save-profile="${esc(p.id)}">Save ${esc(p.label)}</button>
      </div>
    </section>`;
  }

  function renderProviders() {
    const box = $("modelsProviders");
    if (!box) return;
    const profiles = profileList();
    if (!profiles.length) { box.innerHTML = `<section class="panel ev-panel-pad"><div class="empty-panel">Loading model profiles…</div></section>`; return; }
    box.innerHTML = `<div class="mprov-heading"><span class="p-kicker">Providers and keys</span><h3>Each provider is one profile</h3><p>Change a key, base URL, default model or extra model list. Press Save on that provider. Added providers work with any OpenAI-compatible endpoint.</p></div>` + profiles.map(providerCard).join("");
  }

  function renderAddProvider() {
    const box = $("addProviderPanel");
    if (!box) return;
    box.innerHTML = `<div class="ev-panel-head">
        <div><span class="p-kicker">Add provider</span><h3>Connect a new OpenAI-compatible provider</h3><p>Give it a name, a base URL and a default model. The new provider appears in every role list and in the provider cards above.</p></div>
      </div>
      <form class="madd-form" id="addProviderForm" autocomplete="off">
        <label class="mfield"><span>Provider name</span><input id="addProvLabel" type="text" placeholder="For example: LiteLLM gateway" spellcheck="false"></label>
        <label class="mfield"><span>Base URL</span><input id="addProvBase" type="text" placeholder="https://your-host/v1" spellcheck="false"></label>
        <label class="mfield"><span>Default model</span><input id="addProvModel" type="text" placeholder="model name" spellcheck="false"></label>
        <label class="mfield"><span>API key <em>optional</em></span><input id="addProvKey" type="password" placeholder="Saved to .env" autocomplete="new-password" spellcheck="false"></label>
        <div class="madd-actions"><button class="btn btn-primary" type="submit" id="addProvBtn">Add provider</button></div>
      </form>`;
  }

  function renderModelsPage() {
    if (S.view !== "models") return;
    const st = S.status || {};
    const profiles = st.profiles || [];
    const ready = profiles.filter((p) => p.ready).length;
    const lists = Object.values(S.models || {}).filter((x) => x && x.ok).length;
    const meta = $("modelsMeta");
    if (meta) {
      meta.innerHTML = `<span class="chip blue"><b>profiles</b> ${ready} of ${profiles.length} ready</span><span class="chip"><b>model lists</b> ${lists} of ${profiles.length} loaded</span><span class="chip"><b>keys</b> stored in .env</span>`;
    }
    renderRolesPanel();
    renderProviders();
    renderAddProvider();
  }

  async function saveProfile(pid, btn) {
    const card = document.querySelector(`[data-profile-card="${pid}"]`);
    if (!card) return;
    const body = {};
    card.querySelectorAll("[data-profile-field]").forEach((el) => {
      const key = el.dataset.profileField;
      const val = el.value.trim();
      if (key === "apiKey") { if (val) body.apiKey = val; return; }
      if (key === "extraModels") { body[key] = parseModelList(val); return; }
      body[key] = val;
    });
    const old = btn ? btn.textContent : "";
    if (btn) { btn.disabled = true; btn.textContent = "Saving…"; }
    try {
      const res = await api(`/api/settings/profiles/${pid}`, { method: "POST", body });
      if (res.status) S.status = res.status;
      delete S.models[pid];
      S.modelsLoading = true;
      updateModelLabels();
      await loadModels(false);
      S.modelsLoading = false;
      renderModels();
      if (S.view === "models") renderModelsPage();
      toast(`${pid} saved. Model list refreshed.`, 3200);
    } catch (e) {
      S.modelsLoading = false;
      updateModelLabels();
      toast(e.message, 6500);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = old; }
    }
  }

  async function addProvider() {
    const label = ($("addProvLabel") || {}).value ? $("addProvLabel").value.trim() : "";
    const baseUrl = ($("addProvBase") || {}).value ? $("addProvBase").value.trim() : "";
    const model = ($("addProvModel") || {}).value ? $("addProvModel").value.trim() : "";
    const apiKey = ($("addProvKey") || {}).value ? $("addProvKey").value.trim() : "";
    if (!label || !baseUrl || !model) { toast("Fill the provider name, base URL and default model.", 3500); return; }
    const btn = $("addProvBtn");
    const old = btn ? btn.textContent : "";
    if (btn) { btn.disabled = true; btn.textContent = "Adding…"; }
    try {
      const res = await api("/api/settings/providers", { method: "POST", body: { label, baseUrl, model, apiKey } });
      if (res.status) S.status = res.status;
      S.modelsLoading = true;
      updateModelLabels();
      await loadModels(false);
      S.modelsLoading = false;
      renderModels();
      if (S.view === "models") renderModelsPage();
      toast(`${label} added as a provider. Pick it in a role list.`, 3800);
    } catch (e) {
      S.modelsLoading = false;
      updateModelLabels();
      toast(e.message, 6500);
      if (btn) { btn.disabled = false; btn.textContent = old; }
    }
  }

  async function removeProvider(pid) {
    const p = profileList().find((x) => x.id === pid);
    if (!p) return;
    if (!window.confirm(`Remove provider ${p.label}?\n\nIts key is removed from .env. Roles that used it switch to OpenAI.`)) return;
    try {
      const res = await api(`/api/settings/providers/${pid}`, { method: "DELETE" });
      if (res.status) S.status = res.status;
      ["host", "judge", "generator"].forEach((k) => { if (S.roles[k] && S.roles[k].profile === pid) S.roles[k] = { profile: "openai", model: "" }; });
      delete S.models[pid];
      await loadModels(false);
      renderModels();
      if (S.view === "models") renderModelsPage();
      toast(`${p.label} removed.`, 3200);
    } catch (e) {
      toast(e.message, 5000);
    }
  }

  async function refreshModelLists(btn) {
    const old = btn ? btn.textContent : "";
    if (btn) { btn.disabled = true; btn.textContent = "Loading…"; }
    S.modelsLoading = true;
    updateModelLabels();
    try {
      await loadModels(true);
      renderModels();
      toast("Model lists refreshed.", 2600);
    } catch (e) {
      toast(e.message, 4000);
    } finally {
      S.modelsLoading = false;
      updateModelLabels();
      if (btn) { btn.disabled = false; btn.textContent = old; }
      if (S.view === "models") renderModelsPage();
    }
  }

  function onRoleChange(target) {
    const pKey = target.dataset.roleProfile;
    const mKey = target.dataset.roleModel;
    if (pKey) {
      S.roles[pKey] = { profile: target.value, model: "" };
      S.modelFilters[pKey] = "";
      const fresh = rolesSafe()[pKey] || {};
      S.roles[pKey].model = fresh.model || "";
      renderRolesPanel();
      updateModelLabels();
      queueSaveRoles();
      return;
    }
    if (mKey) {
      if (!target.value) return;
      const resolved = rolesSafe()[mKey] || {};
      S.roles[mKey] = { profile: resolved.profile || (S.roles[mKey] || {}).profile || "", model: target.value };
      renderRolesPanel();
      updateModelLabels();
      queueSaveRoles();
    }
  }

  function onRoleFilter(input) {
    const key = input.dataset.roleFilter;
    S.modelFilters[key] = input.value;
    const sel = document.querySelector(`[data-role-model="${key}"]`);
    if (sel) sel.innerHTML = roleModelOptions(key);
  }

  function renderTopStats() {
    const tools = S.targets.reduce((n, t) => n + ((t.probe && t.probe.toolCount) || 0), 0);
    const cases = S.suites.reduce((n, s) => n + ((s.cases || []).length), 0);
    const score = S.report && S.report.overall !== undefined ? Number(S.report.overall).toFixed(2) : "–";
    $("topStats").innerHTML = `<span><b>${S.targets.length}</b> servers</span><span><b>${tools}</b> tools</span><span><b>${cases}</b> cases</span><span><b>${score}</b> score</span>`;
  }

  /* ---------------------------------------------------------------- */
  /* Cockpit: left column                                              */
  /* ---------------------------------------------------------------- */
  function renderSuite() {
    const target = currentTarget();
    const fleet = isFleet();
    const suite = S.suite;
    const scopeEl = $("suiteScope");
    if (scopeEl) {
      const serverChips = S.targets.map((t) => {
        const ok = t.probe && t.probe.ok;
        const on = !fleet && t.id === S.targetId;
        return `<button type="button" class="scope-chip${on ? " selected" : ""}" data-scope="${esc(t.id)}" aria-pressed="${on}" title="Suite for ${esc(t.name)} only"><span class="status-dot${ok ? "" : " idle"}"></span>${esc(t.name)}<em>${ok ? (t.probe.toolCount || 0) + " tools" : "offline"}</em></button>`;
      }).join("");
      const fleetChip = S.targets.length
        ? `<button type="button" class="scope-chip fleet${fleet ? " selected" : ""}" data-scope="fleet" aria-pressed="${fleet}" title="One suite that can use tools from every connected server">All servers<em>${S.targets.length} connected</em></button>`
        : "";
      scopeEl.innerHTML = serverChips + fleetChip;
    }
    const noteEl = $("suiteScopeNote");
    if (noteEl) {
      if (!S.targets.length) noteEl.textContent = "Connect an MCP server in the live view to create a suite.";
      else if (fleet) noteEl.innerHTML = `<b>Fleet suite:</b> every case can call tools from all ${S.targets.length} connected servers. Auto-generate writes cases that need more than one server.`;
      else if (target) noteEl.innerHTML = `<b>${esc(target.name)} suite:</b> cases use only this server's tools. Pick <b>All servers</b> to test a prompt that needs more than one server.`;
      else noteEl.textContent = "";
    }
    const promptNote = $("promptScopeNote");
    if (promptNote) {
      if (!S.targets.length) promptNote.textContent = "no server connected";
      else if (fleet) promptNote.textContent = `runs on all ${S.targets.length} servers`;
      else promptNote.textContent = target ? `runs on ${target.name}` : "no server connected";
    }
    const alertEl = $("promptScopeAlert");
    if (alertEl) {
      if (S.targets.length > 1 && !fleet) {
        alertEl.hidden = false;
        alertEl.className = "scope-alert warn";
        alertEl.innerHTML = `<b>Runs on ${esc(target ? target.name : "one server")} only.</b> ${S.targets.length} servers are connected. Tools from the other servers are not in this run. <button type="button" class="link-btn" data-use-fleet>Use all ${S.targets.length} servers</button>`;
      } else if (fleet) {
        alertEl.hidden = false;
        alertEl.className = "scope-alert ok";
        alertEl.innerHTML = `<b>Fleet scope:</b> the agent can call tools from all ${S.targets.length} servers: ${scopeNames().map(esc).join(" + ")}.`;
      } else {
        alertEl.hidden = true;
        alertEl.innerHTML = "";
      }
    }
    $("suiteTitle").textContent = suite
      ? suite.name
      : (fleet ? (S.targets.length ? "No fleet suite yet" : "Connect servers first") : (target ? "No suite yet" : "Connect a server first"));
    const cases = suite ? suite.cases || [] : [];
    const ready = cases.filter((c) => c.status === "ready");
    const drafts = cases.filter((c) => c.status !== "ready");
    const singles = ready.filter((c) => c.kind === "single").length;
    $("suiteTags").innerHTML = suite
      ? `<span class="chip blue">${cases.length} cases</span><span class="chip">${singles} single</span><span class="chip">${ready.length - singles} multi-turn</span>${fleet ? `<span class="chip">${scopeNames().length} servers</span>` : ""}`
      : "";
    if (!cases.length) {
      const emptyMsg = fleet
        ? (S.targets.length
          ? "The fleet suite is empty. Write a prompt above and press <b>Save to suite</b>, or press <b>Auto-generate cases</b>. The generator reads tools from all connected servers. New cases are drafts until you review them."
          : "Connect at least one MCP server in the live view. Then write a prompt or auto-generate cases for the fleet.")
        : (target
          ? "This suite is empty. Write a prompt above and press <b>Save to suite</b>, or press <b>Auto-generate cases</b>. The generator reads only this server's real tools. New cases are drafts until you review them."
          : "Connect an MCP server in the live view. Then write a prompt or auto-generate cases from its real tools.");
      $("caseList").innerHTML = `<div class="case-empty">${emptyMsg}</div>`;
    } else {
      $("caseList").innerHTML = cases.map((c, i) => {
        const status = c.status === "ready" ? (c.lastVerdict || "") : "draft";
        const score = c.lastScore !== undefined && c.lastScore !== null ? Number(c.lastScore).toFixed(2) : "";
        const promptLine = (c.kind === "multi" ? (c.turns || []).join(" · ") : c.prompt) || "";
        const badge = c.status === "ready"
          ? (c.lastVerdict ? `<span class="verdict ${verdictClass(c.lastVerdict)}">${verdictLabel(c.lastVerdict)}</span>` : `<span class="chip">ready</span>`)
          : `<span class="draft-tag">draft</span>`;
        return `<button class="case-row" type="button" data-case-id="${esc(c.id)}">
          <span class="cr-id">${c.status === "ready" ? "R" + (ready.indexOf(c) + 1) : "D" + (drafts.indexOf(c) + 1)}</span>
          <span class="cr-main"><span class="cr-title">${esc(c.title)}</span><span class="cr-prompt"><em>${c.kind === "multi" ? "multi" : "single"}</em> · ${esc(promptLine)}</span></span>
          ${badge}
          <span class="cr-score">${score}</span>
        </button>`;
      }).join("");
    }
    const draftRow = $("draftRow");
    if (drafts.length) {
      draftRow.hidden = false;
      $("draftText").innerHTML = `<b>${drafts.length} generated case${drafts.length > 1 ? "s" : ""} wait${drafts.length > 1 ? "" : "s"} for your review</b>`;
      $("reviewDraftBtn").textContent = drafts.length > 1 ? "Review drafts" : "Review draft";
      $("reviewDraftBtn").dataset.caseId = drafts[0].id;
    } else {
      draftRow.hidden = true;
    }
    $("suiteMeta").innerHTML = ready.length
      ? `Ready cases: <b>${ready.length}</b> · drafts: <b>${drafts.length}</b>${drafts.length ? " · drafts never run on their own" : ""} · DeepEval scoring runs when you press <b>Run evaluation</b>.`
      : `No reviewed cases yet. Drafts: <b>${drafts.length}</b>. Auto-generate writes questions only; DeepEval scores them after you accept and press <b>Run evaluation</b>.`;
    $("hubCases").textContent = String(cases.length);
    const canScope = fleet ? S.targets.length > 0 : !!target;
    $("runBtn").disabled = !(canScope && ready.length);
    $("generateBtn").disabled = !canScope;
    $("hubScore").textContent = S.report && S.report.overall !== undefined ? Number(S.report.overall).toFixed(2) : "–";
  }

  function caseModal(c) {
    S.editCase = c ? JSON.parse(JSON.stringify(c)) : null;
    const modal = $("caseModal");
    const scrim = $("caseScrim");
    if (!c) {
      modal.classList.remove("open");
      modal.setAttribute("aria-hidden", "true");
      scrim.hidden = true;
      return;
    }
    const isDraft = c.status !== "ready";
    modal.innerHTML = `<div class="cm-head">
        <div><span class="p-kicker">${isDraft ? "Review draft" : "Case"}</span><h3>${esc(c.title)}</h3></div>
        <button class="how-close" type="button" data-close-case aria-label="Close">✕</button>
      </div>
      <div class="cm-row"><label for="cmKind">Kind</label>
        <select id="cmKind"><option value="single"${c.kind === "single" ? " selected" : ""}>Single-turn (one user message)</option><option value="multi"${c.kind === "multi" ? " selected" : ""}>Multi-turn (scripted user turns)</option></select>
      </div>
      <div class="cm-row"><label for="cmPrompt">User prompt</label><textarea id="cmPrompt" placeholder="One user message">${esc(c.prompt || "")}</textarea></div>
      <div class="cm-row"><label for="cmTurns">User turns for multi-turn <em style="font-weight:400;color:var(--muted)">one per line</em></label><textarea id="cmTurns" placeholder="Needed only for multi-turn">${esc((c.turns || []).join("\n"))}</textarea></div>
      <div class="cm-row"><label for="cmExpected">Expected answer (optional)</label><input id="cmExpected" type="text" value="${esc(c.expected_output || "")}"></div>
      <div class="cm-row"><label for="cmTools">Expected tools (optional, comma separated)</label><input id="cmTools" type="text" value="${esc((c.expected_tools || []).join(", "))}"></div>
      <div class="cm-meta">${c.generatedBy ? `Generated by ${esc(c.generatedBy)}` : "Created by hand"}${c.lastRunId ? ` · last run ${esc(c.lastRunId)}` : ""}</div>
      <div class="cm-actions">
        <button class="btn btn-small btn-ghost left" type="button" data-case-delete>Delete</button>
        <button class="btn btn-small btn-ghost" type="button" data-close-case>Cancel</button>
        <button class="btn btn-small btn-ghost" type="button" data-case-save>Save draft</button>
        <button class="btn btn-small btn-primary" type="button" data-case-accept>${isDraft ? "Accept into suite" : "Save changes"}</button>
      </div>`;
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    scrim.hidden = false;
  }

  function readCaseForm() {
    const c = S.editCase;
    const kind = $("cmKind").value;
    const prompt = $("cmPrompt").value.trim();
    const turns = $("cmTurns").value.split("\n").map((t) => t.trim()).filter(Boolean);
    const expected_tools = $("cmTools").value.split(",").map((t) => t.trim()).filter(Boolean);
    return {
      ...c, kind, prompt: kind === "single" ? (prompt || turns[0] || "") : prompt,
      turns: kind === "multi" ? turns : [],
      expected_output: $("cmExpected").value.trim(),
      expected_tools,
    };
  }

  function fmtElapsed(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return `${s} s`;
    return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  }

  const PHASE_ORDER = ["starting", "agent", "judge", "scoring"];
  const PHASE_LABEL = { starting: "Starting", agent: "Agent and MCP tools", judge: "DeepEval judge", scoring: "Score and report", report: "Writing report" };

  function clearLiveTimer() {
    if (S.liveTimer) { window.clearInterval(S.liveTimer); S.liveTimer = null; }
  }

  function startLiveTimer() {
    clearLiveTimer();
    S.liveTimer = window.setInterval(() => {
      const el = $("rpElapsed");
      if (el && S.live && S.live.status === "running") el.textContent = fmtElapsed(Date.now() - (S.live.startedAt || Date.now()));
    }, 500);
  }

  function renderRunningRun() {
    const live = S.live;
    const runner = $("rpRunner");
    if (!runner || !live) return;
    const phase = live.phase || "starting";
    const phaseIdx = Math.max(0, phase === "report" ? PHASE_ORDER.length : PHASE_ORDER.indexOf(phase));
    const total = live.caseTotal || 0;
    const cur = live.caseIndex || (total ? 1 : 0);
    const done = live.casesDone || 0;
    const calls = (live.calls || []).length;
    const fracByPhase = { starting: 0.06, agent: Math.min(0.55, 0.18 + 0.07 * calls), judge: 0.68, scoring: 0.86, report: 0.97 };
    const frac = fracByPhase[phase] !== undefined ? fracByPhase[phase] : 0.1;
    const pct = total ? Math.max(4, Math.min(98, Math.round(((done + frac) / total) * 100))) : 50;
    const steps = [["starting", "Start"], ["agent", "Agent + MCP tools"], ["judge", "DeepEval judge"], ["scoring", "Score + report"]];
    // Build once, then update in place, so the progress bar and steps animate smoothly.
    if (!runner.querySelector(".rp-run-head")) {
      runner.innerHTML = `<div class="rp-run-head">
          <span class="rp-orbit" aria-hidden="true"></span>
          <div class="rp-run-titles"><b data-rr="step"></b><span data-rr="note"></span></div>
          <button class="rp-stop" type="button" data-stop-run>Stop</button>
          <span class="rp-elapsed" id="rpElapsed" title="Elapsed time"></span>
        </div>
        <div class="rp-progress" role="progressbar" aria-label="Run progress" aria-valuemin="0" aria-valuemax="100"><i></i></div>
        <div class="rp-run-meta"><span>Case <b data-rr="cur"></b> of <b data-rr="total"></b></span><span><b data-rr="calls"></b> <span data-rr="callWord"></span></span><span class="rp-phase" data-rr="phase"></span></div>
        <ol class="rp-steps" aria-label="Run steps">${steps.map(([key, label]) => `<li data-step="${key}"><i aria-hidden="true"></i>${esc(label)}</li>`).join("")}</ol>`;
    }
    const setText = (key, text) => { const el = runner.querySelector(`[data-rr="${key}"]`); if (el && el.textContent !== text) el.textContent = text; };
    const stopBtn = runner.querySelector("[data-stop-run]");
    if (stopBtn) {
      stopBtn.disabled = Boolean(live.stopping);
      stopBtn.textContent = live.stopping ? "Stopping…" : "Stop";
    }
    setText("step", live.step || "Starting run…");
    setText("note", live.note || "Working on the live server.");
    const noteEl = runner.querySelector('[data-rr="note"]');
    if (noteEl) noteEl.classList.toggle("err", /^Case error/i.test(live.note || ""));
    setText("cur", String(cur || "–"));
    setText("total", String(total || "?"));
    setText("calls", String(calls));
    setText("callWord", calls === 1 ? "tool call" : "tool calls");
    setText("phase", PHASE_LABEL[phase] || phase);
    const elapsed = runner.querySelector("#rpElapsed");
    if (elapsed) elapsed.textContent = fmtElapsed(Date.now() - (live.startedAt || Date.now()));
    const bar = runner.querySelector(".rp-progress");
    if (bar) {
      bar.setAttribute("aria-valuenow", String(pct));
      const fill = bar.querySelector("i");
      if (fill) fill.style.width = `${pct}%`;
    }
    runner.querySelectorAll(".rp-steps li").forEach((li, i) => {
      const state = i < phaseIdx ? "done" : i === phaseIdx ? "active" : "";
      if (li.className !== state) li.className = state;
    });
  }

  function firstLine(text, max) {
    const s = String(text || "").replace(/\s+/g, " ").trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }

  function runProblems(rep) {
    const out = [];
    if (!rep) return out;
    if (rep.error) out.push({ title: "Run", text: rep.error });
    (rep.cases || []).forEach((c) => {
      if (c.error) out.push({ title: c.title || "Case", text: c.error });
      (c.metrics || []).forEach((m) => {
        if (m.error) out.push({ title: `${c.title || "Case"} · ${metricLabel(m.metric)}`, text: m.error });
      });
    });
    return out;
  }

  function renderLatestRun() {
    const rep = S.report;
    const live = S.live;
    const panel = $("runPanel");
    const runner = $("rpRunner");
    const running = Boolean(live && live.status === "running");
    if (panel) panel.classList.toggle("running", running);
    if (runner) runner.hidden = !running;
    ["rpValue", "rpSide", "rpMetrics", "rpFoot"].forEach((id) => {
      const el = $(id);
      if (el) el.hidden = running;
    });
    if (running) {
      $("runStatus").innerHTML = `<span class="rp-live-dot" aria-hidden="true"></span>running`;
      window.requestAnimationFrame(drawMap);
      renderRunningRun();
      renderLiveRun();
      return;
    }
    if (!rep) {
      $("runStatus").textContent = "no run yet";
      $("rpValue").textContent = "–";
      $("rpSide").textContent = "Connect a server, prepare cases, then press Run evaluation. DeepEval scores each case with the judge model.";
      $("rpMetrics").innerHTML = "";
      $("rpFoot").innerHTML = `<button class="link-btn" type="button" data-goto="report">Open report →</button>`;
      return;
    }
    const problems = runProblems(rep);
    const scoredCases = (rep.cases || []).filter((c) => c.score !== null && c.score !== undefined && !c.error);
    $("runStatus").textContent = `${rep.id} · ${rep.suiteName || ""}`;
    $("rpValue").textContent = scoredCases.length ? Number(rep.overall || 0).toFixed(2) : "–";
    const side = [];
    if (rep.status === "cancelled") {
      side.push(`<span class="verdict warn">stopped</span> Stopped by user · ${scoredCases.length} of ${(rep.cases || []).length} case${(rep.cases || []).length === 1 ? "" : "s"} scored`);
    } else if (scoredCases.length) {
      side.push(`<span class="verdict ${verdictClass(rep.failedCases ? "fail" : "pass")}">${rep.failedCases ? "needs work" : "pass"}</span> ${rep.passedCases} pass · ${rep.failedCases} fail · judge ${esc(rep.judge.model)}`);
    } else {
      side.push(`<span class="verdict fail">not scored</span> No case got a DeepEval score. Judge model: ${esc(rep.judge.model)}.`);
    }
    if (problems.length) {
      side.push(`<div class="rp-error" role="alert"><b>${problems.length === 1 ? "Run error" : `${problems.length} run errors`}</b><span>${esc(firstLine(problems[0].text, 340))}</span>${problems.length > 1 ? `<em>Also: ${esc(problems.slice(1, 3).map((p) => p.title).join(", "))}</em>` : ""}<button class="link-btn" type="button" data-goto="report">See case detail →</button></div>`);
    }
    $("rpSide").innerHTML = side.join("");
    const metricHtml = (rep.metrics || []).map((m) =>
      `<div class="rp-metric"><span>${esc(m.metric.replace("Metric", ""))}</span><b>${Number(m.avg).toFixed(2)}</b><div class="rp-track"><i style="width:${Math.round(m.avg * 100)}%"></i></div></div>`
    ).join("");
    $("rpMetrics").innerHTML = metricHtml || (problems.length ? `<div class="rp-metrics-empty">DeepEval did not return a metric score. Open the report to read the full error and the case detail.</div>` : "");
    const h = rep.health || {};
    $("rpFoot").innerHTML = `<span>calls <b>${h.ok || 0} / ${h.calls || 0} ok</b></span><span>p50 <b>${h.p50Ms || 0} ms</b> · p95 <b>${h.p95Ms || 0} ms</b></span><span>${(rep.durationMs / 1000).toFixed(1)} s</span><button class="link-btn" type="button" data-goto="report">Open report →</button>`;
  }

  /* ---------------------------------------------------------------- */
  /* Cockpit: live view (ring, calls, probe)                           */
  /* ---------------------------------------------------------------- */
  function serverLiveHtml(t) {
    const call = S.lastCalls[t.id];
    const active = Boolean(S.live && S.live.status === "running" && S.live.activeServer === t.id);
    const p = t.probe || {};
    if (call) {
      return `<span class="lc-srv-state${active ? " on" : ""}">${active ? "tool call" : "last call"}</span><code>${esc(call.name)}</code><span class="${call.ok ? "ok" : "err"}">${call.ok ? "ok" : "failed"} · ${call.ms} ms</span>`;
    }
    if (!p.ok) return `<span class="err">probe failed</span>`;
    return `<span>ready</span><span class="dotsep">·</span><span>${t.transport === "sse" ? "SSE" : "Streamable HTTP"}</span>`;
  }

  function syncActive() {
    const liveOn = Boolean(S.live && S.live.status === "running");
    const id = liveOn && S.live.activeServer ? S.live.activeServer : null;
    document.querySelectorAll("#lcWires .wire-path").forEach((p) => p.classList.toggle("active", p.dataset.wire === id));
    document.querySelectorAll("#lcServers .lc-srv").forEach((n) => {
      n.classList.toggle("calling", n.dataset.node === id);
      const t = S.targets.find((x) => x.id === n.dataset.node);
      const line = n.querySelector(".lc-srv-live");
      if (t && line) line.innerHTML = serverLiveHtml(t);
    });
    const chip = $("lcCallChip");
    const text = $("lcCallText");
    const ac = S.activeCall;
    if (chip && text) {
      chip.hidden = !ac;
      if (ac) {
        text.textContent = `${ac.server || "server"} · ${ac.name} · ${ac.ok ? "ok" : "failed"} · ${ac.ms} ms`;
        chip.title = text.textContent;
        chip.classList.toggle("on", Boolean(id));
      }
    }
  }

  function renderRing() {
    const wrap = $("lcServers");
    if (!wrap) return;
    wrap.innerHTML = "";
    if (!S.targets.length) {
      wrap.innerHTML = `<div class="lc-srv-empty">No MCP server connected yet. Add one above. Each server shows here with its last tool call.</div>`;
    }
    S.targets.forEach((t) => {
      const ok = t.probe && t.probe.ok;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `lc-srv${t.id === S.targetId ? " selected" : ""}${isFleet() ? " in-scope" : ""}`;
      btn.dataset.node = t.id;
      btn.setAttribute("aria-pressed", String(t.id === S.targetId));
      btn.setAttribute("aria-label", `${t.name} · ${ok ? (t.probe.toolCount || 0) + " tools" : "not connected"}`);
      btn.innerHTML = `<span class="lc-srv-main"><span class="lc-srv-top"><span class="status-dot${ok ? "" : " idle"}"></span><span class="lc-srv-name">${esc(t.name)}</span><span class="lc-srv-tools">${ok ? (t.probe.toolCount || 0) + " tools" : "not connected"}</span></span><span class="lc-srv-live"></span></span>`;
      wrap.appendChild(btn);
    });
    syncActive();
    window.requestAnimationFrame(drawMap);
  }

  function elbowPath(x0, y0, xr, y1, x1) {
    const dy = y1 - y0;
    const r = Math.max(0, Math.min(12, Math.abs(dy) / 2, Math.max(0, x1 - xr) / 2, Math.max(0, xr - x0) / 2));
    if (Math.abs(dy) < 0.6) return `M ${x0.toFixed(1)} ${y0.toFixed(1)} H ${x1.toFixed(1)}`;
    const sy = dy > 0 ? 1 : -1;
    return `M ${x0.toFixed(1)} ${y0.toFixed(1)} H ${(xr - r).toFixed(1)} Q ${xr.toFixed(1)} ${y0.toFixed(1)} ${xr.toFixed(1)} ${(y0 + sy * r).toFixed(1)} V ${(y1 - sy * r).toFixed(1)} Q ${xr.toFixed(1)} ${y1.toFixed(1)} ${(xr + r).toFixed(1)} ${y1.toFixed(1)} H ${x1.toFixed(1)}`;
  }

  function drawMap() {
    const map = $("lcMap");
    const svg = $("lcWires");
    if (!map || !svg) return;
    const m = map.getBoundingClientRect();
    if (!m.width || !m.height) { svg.innerHTML = ""; return; }
    svg.setAttribute("viewBox", `0 0 ${m.width.toFixed(1)} ${m.height.toFixed(1)}`);
    const hub = map.querySelector(".lc-hub");
    const nodes = Array.from(map.querySelectorAll(".lc-srv"));
    const defs = `<defs><marker id="mapArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M 0 1 L 9 5 L 0 9 z" fill="#7fc8ff"/></marker></defs>`;
    if (!hub || !nodes.length) { svg.innerHTML = defs; return; }
    const hr = hub.getBoundingClientRect();
    const hx = hr.right - m.left;
    const hy = hr.top - m.top + hr.height / 2;
    const rects = nodes.map((n) => n.getBoundingClientRect());
    const minLeft = Math.min(...rects.map((r) => r.left)) - m.left;
    const railX = hx + Math.max(14, Math.min(36, (minLeft - hx) * 0.45));
    let out = defs;
    nodes.forEach((n, i) => {
      const r = rects[i];
      const ny = r.top - m.top + r.height / 2;
      const nx = r.left - m.left - 3;
      out += `<path class="wire-path" data-wire="${esc(n.dataset.node)}" d="${elbowPath(hx, hy, railX, ny, nx)}" marker-end="url(#mapArrow)"/>`;
    });
    svg.innerHTML = out;
    syncActive();
  }

  let mapRaf = 0;
  const scheduleMap = () => {
    window.cancelAnimationFrame(mapRaf);
    mapRaf = window.requestAnimationFrame(drawMap);
  };
  window.addEventListener("resize", scheduleMap);
  if (window.ResizeObserver) {
    const mapObserver = new ResizeObserver(scheduleMap);
    ["lcRing", "lcMap", "lcServers", "lcBody"].forEach((id) => { const el = $(id); if (el) mapObserver.observe(el); });
  }
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(scheduleMap).catch(() => {});

  function renderLiveChrome() {
    const t = currentTarget();
    const fleet = isFleet();
    $("lcCount").innerHTML = `<b>${S.targets.length}</b> connected · <b>${fleet ? S.targets.length : (t ? 1 : 0)}</b> ${fleet ? "in fleet scope" : "suite target"}`;
    const removeBtn = $("removeTargetBtn");
    if (removeBtn) removeBtn.hidden = !S.targets.length;
    const removeBtn2 = $("removeTargetBtn2");
    if (removeBtn2) removeBtn2.hidden = !S.targets.length;
    $("ringNote").textContent = fleet
      ? `${S.targets.length} servers in this run · every case can call tools from any of them`
      : (t
        ? `${t.url} · ${t.transport === "sse" ? "SSE" : "Streamable HTTP"}${t.probe && t.probe.ok ? "" : " · probe failed"}`
        : "no server connected yet");
    renderLiveRun();
    renderLiveLoader();
    const probe = $("lcProbe");
    if (!t) { probe.innerHTML = ""; return; }
    const p = t.probe || {};
    if (!p.ok) {
      probe.innerHTML = `<b>${esc(t.name)}</b><span class="sep">·</span><span>probe failed: ${esc((p.error || "").slice(0, 160))}</span>`;
      return;
    }
    const tm = p.timings || {};
    probe.innerHTML = [
      `<b>${esc(t.name)}</b>`,
      `<span><span class="ck">✓</span> initialize ${tm.initMs} ms</span>`,
      `<span><span class="ck">✓</span> tools/list ${tm.listMs} ms</span>`,
      `<span>${p.toolCount} tools${p.resourceCount ? ` · ${p.resourceCount} resources` : ""}${p.promptCount ? ` · ${p.promptCount} prompts` : ""}</span>`,
      `<span>schemas ${p.validSchemas} / ${p.toolCount}</span>`,
      `<span>${p.schemaTokens} schema tok</span>`,
    ].join('<span class="sep">·</span>');
  }

  function renderLiveRun() {
    const chip = $("lcRunChip");
    const ring = $("lcRing");
    const live = S.live;
    const running = Boolean(live && live.status === "running");
    if (ring) ring.classList.toggle("running", running);
    if (!chip) return;
    chip.hidden = !running;
    if (running) {
      const total = live.caseTotal || 0;
      const cur = live.caseIndex || 1;
      const label = PHASE_LABEL[live.phase || "starting"] || "Running";
      const text = $("lcRunText");
      if (text) text.textContent = `Running · case ${cur}${total ? "/" + total : ""} · ${label}`;
    }
  }

  function renderLiveLoader() {
    const box = $("lcBoot");
    const ring = $("lcRing");
    if (!box) return;
    const msg = S.probing || S.bootStage || "";
    box.hidden = !msg;
    if (msg) {
      const title = $("lcBootTitle");
      const step = $("lcBootStep");
      if (title) title.textContent = S.probing ? "Probing MCP server…" : "Looking into your servers…";
      if (step) step.textContent = msg;
    }
    if (ring) ring.classList.toggle("booting", Boolean(msg));
  }

  function renderTicker() {
    const ticker = $("lcTicker");
    const detail = $("lcDetail");
    const calls = (S.live && S.live.calls) || [];
    if (!calls.length) {
      const sev = S.live && S.live.lastEvent;
      ticker.innerHTML = sev ? `<span class="lc-ticker-label">${esc(sev)}</span>` : "";
      detail.innerHTML = S.live && S.live.note
        ? `<div class="ld-head"><span class="ld-label">call detail</span><span>${esc(S.live.note)}</span></div>`
        : "";
      if (!calls.length && !(S.live && S.live.note)) detail.innerHTML = "";
      return;
    }
    const sel = S.live.selectedCall || 0;
    const showSrv = S.targets.length > 1;
    ticker.innerHTML = `<span class="lc-ticker-label">latest</span>` + calls.slice(0, 5).map((ev, i) =>
      `<button type="button" class="tk${i === 0 ? " new" : ""}${i === sel ? " sel" : ""}" data-event="${i}">${showSrv && ev.server ? `<em class="tk-srv">${esc(ev.server)}</em>` : ""}${esc(ev.name)} ${ev.ms} ms <i>${ev.ok ? "✓" : "retry"}</i></button>`
    ).join("");
    const ev = calls[sel] || calls[0];
    const t = currentTarget();
    detail.innerHTML = `<div class="ld-head"><span class="ld-label">call detail</span><b class="ld-server">${esc(ev.server || (t ? t.name : ""))}</b><code>${esc(ev.name)}</code><span class="ld-meta${ev.ok ? "" : " err"}">${ev.ok ? "ok" : "retry"} · ${ev.ms} ms</span></div>
      <div class="ld-grid">
        <div><span class="ld-k">arguments</span><pre>${esc(JSON.stringify(ev.args || {}, null, 2))}</pre></div>
        <div><span class="ld-k">result</span><pre>${esc(ev.result || "")}</pre></div>
      </div>`;
  }

  function pulseTarget(serverId, ms) {
    if (!S.live) return;
    const id = serverId && S.targets.some((t) => t.id === serverId) ? serverId : S.targetId;
    S.live.activeServer = id || null;
    window.clearTimeout(S.live.pulseTimer);
    const wait = Math.max(1400, Math.min(6000, Number(ms) || 0) + 900);
    S.live.pulseTimer = window.setTimeout(() => {
      if (!S.live) return;
      S.live.activeServer = null;
      syncActive();
    }, wait);
    syncActive();
  }

  /* ---------------------------------------------------------------- */
  /* Run stream                                                        */
  /* ---------------------------------------------------------------- */
  function attachRun(runId, meta) {
    const t = currentTarget();
    clearLiveTimer();
    if (S.live) window.clearTimeout(S.live.pulseTimer);
    S.lastCalls = {};
    S.activeCall = null;
    S.live = {
      id: runId, status: "running", calls: [], selectedCall: 0, note: meta || "Starting run…",
      events: [], caseIndex: 0, caseTotal: 0, casesDone: 0,
      phase: "starting", step: "Starting run…", startedAt: Date.now(), stopping: false,
    };
    $("hubCalls").textContent = "0";
    $("runStatus").textContent = "running";
    $("runBtn").disabled = true;
    startLiveTimer();
    renderLatestRun();
    renderTicker();
    renderLiveRun();
    renderRing();
    const es = new EventSource(`/api/eval/runs/${runId}/events`);
    let closed = false;
    const finish = async () => {
      if (closed) return;
      closed = true;
      try { es.close(); } catch (e) { /* ignore */ }
      await refreshAfterRun(runId);
    };
    es.onmessage = (e) => {
      try { handleRunEvent(JSON.parse(e.data)); } catch (err) { /* ignore bad event */ }
    };
    es.addEventListener("end", finish);
    es.onerror = () => { window.setTimeout(() => { if (!closed && S.live && S.live.status === "running") finish(); }, 700); };
    if (!t) return;
    void t;
  }

  function handleRunEvent(ev) {
    if (!S.live) return;
    S.live.events.push(ev);
    switch (ev.type) {
      case "run_start": {
        const names = ev.servers || (ev.target ? String(ev.target).split(" + ") : []);
        const fleet = ev.scope === "fleet" || names.length > 1;
        S.live.caseTotal = ev.cases;
        S.live.phase = "agent";
        S.live.step = fleet ? `Fleet run · ${names.length} servers` : "Preparing cases";
        S.live.note = fleet
          ? `Fleet run across ${names.join(" + ")} · ${ev.cases} case${ev.cases > 1 ? "s" : ""}`
          : `${ev.cases} case${ev.cases > 1 ? "s" : ""} on ${ev.target || "server"}…`;
        $("hubCases").textContent = String(ev.cases);
        break;
      }
      case "case_started":
        S.live.caseIndex = ev.index + 1;
        S.live.phase = "agent";
        S.live.step = `Case ${ev.index + 1} of ${ev.total} · agent working`;
        S.live.note = `Case ${ev.index + 1}/${ev.total}: ${ev.title}`;
        $("runStatus").textContent = `running ${ev.index + 1}/${ev.total}`;
        break;
      case "mcp_call": {
        const tgt = S.targets.find((x) => x.id === ev.serverId) || S.targets.find((x) => x.name === ev.server) || currentTarget();
        const serverName = (tgt && tgt.name) || ev.server || "";
        const call = { name: ev.name, ms: ev.ms, ok: ev.ok, args: ev.args, result: ev.result, server: serverName };
        S.live.calls.unshift(call);
        S.live.selectedCall = 0;
        S.live.phase = "agent";
        S.live.step = `Case ${S.live.caseIndex || 1} of ${S.live.caseTotal || 1} · calling MCP tools`;
        S.live.note = `${serverName ? serverName + " · " : ""}${ev.name} ${ev.ok ? "ok" : "failed"}`;
        $("hubCalls").textContent = String(S.live.calls.length);
        const sid = tgt ? tgt.id : "";
        if (sid) S.lastCalls[sid] = call;
        S.activeCall = { server: serverName, name: ev.name, ok: ev.ok, ms: ev.ms };
        pulseTarget(sid || ev.serverId, ev.ms);
        renderTicker();
        break;
      }
      case "judging":
        S.live.phase = "judge";
        S.live.step = `Case ${S.live.caseIndex || 1} of ${S.live.caseTotal || 1} · DeepEval judge`;
        S.live.note = `Judging: ${ev.title}…`;
        break;
      case "metric_result":
        S.live.phase = "scoring";
        S.live.step = `DeepEval ${String(ev.metric || "").replace("Metric", "")}`;
        S.live.note = `${ev.metric}: ${ev.error ? "error" : Number(ev.score).toFixed(2) + (ev.passed ? " pass" : " fail")}`;
        break;
      case "case_error":
        S.live.step = `Case ${S.live.caseIndex || 1} of ${S.live.caseTotal || 1} · case failed`;
        S.live.note = `Case error: ${ev.error}`;
        break;
      case "case_done":
        S.live.casesDone = Math.min(S.live.caseTotal || (S.live.casesDone || 0) + 1, (S.live.casesDone || 0) + 1);
        S.live.note = `Case finished: ${ev.verdict || "done"}${ev.score !== undefined && ev.score !== null ? " · " + Number(ev.score).toFixed(2) : ""}`;
        break;
      case "stopping":
        S.live.stopping = true;
        S.live.step = "Stopping the run…";
        S.live.note = "Waiting for the current step to end…";
        break;
      case "case_cancelled":
        S.live.note = "Stopped during: " + (ev.title || "case");
        break;
      case "run_end":
        S.live.phase = "report";
        if (ev.status === "done") {
          S.live.step = "Loading the report…";
        } else if (ev.status === "cancelled") {
          S.live.step = "Run stopped";
          S.live.note = "Stopped by user. Saving completed cases…";
          S.live.status = "cancelled";
        } else {
          S.live.step = "Run stopped";
          S.live.status = "error";
          toast(ev.error || "Run failed.", 6000);
        }
        break;
      default:
        break;
    }
    renderLatestRun();
    renderLiveRun();
  }

  async function stopRun() {
    if (!S.live || S.live.status !== "running" || S.live.stopping) return;
    S.live.stopping = true;
    S.live.step = "Stopping the run…";
    S.live.note = "Waiting for the current step to end…";
    renderLatestRun();
    renderLiveRun();
    try {
      await api(`/api/eval/runs/${S.live.id}/cancel`, { method: "POST" });
    } catch (e) {
      if (S.live) {
        S.live.stopping = false;
        toast(e.message, 5000);
      }
      renderLatestRun();
    }
  }

  async function refreshAfterRun(runId) {
    clearLiveTimer();
    try {
      if (S.live) S.live.status = S.live.status === "error" ? "error" : "done";
      const state = await api(`/api/eval/runs/${runId}`);
      if (state.result) {
        S.report = state.result;
        S.selectedReportCase = (state.result.cases[0] || {}).id || null;
        if (S.live) window.clearTimeout(S.live.pulseTimer);
        S.live = null;
      } else {
        if (S.live) window.clearTimeout(S.live.pulseTimer);
        S.live = null;
        if (state.error) toast(state.error, 6000);
      }
      await loadSuites();
      const keepReport = S.report;
      await loadRunsForScope();
      if (keepReport && (isFleet() ? keepReport.scope === "fleet" : keepReport.scope !== "fleet")) S.report = keepReport;
      const probs = runProblems(S.report);
      if (probs.length) toast(`${probs.length === 1 ? "Run error" : `${probs.length} run errors`}: ${firstLine(probs[0].text, 260)}`, 9000);
    } catch (e) {
      toast(e.message, 6000);
      S.live = null;
    }
    renderAll();
  }

  /* ---------------------------------------------------------------- */
  /* Report page                                                       */
  /* ---------------------------------------------------------------- */
  function metricLabel(name) {
    return ({ MCPUseMetric: "MCP Use", MultiTurnMCPUseMetric: "Multi-turn MCP Use", MCPTaskCompletionMetric: "MCP Task Completion" })[name] || name;
  }

  function renderReport() {
    const shell = $("reportShell");
    const rep = S.report;
    if (!rep) {
      shell.innerHTML = `<section class="panel rep-empty">No report yet. Connect a server, prepare at least one case, and press <b>Run evaluation</b> in the cockpit.</section>`;
      return;
    }
    const overall = Number(rep.overall || 0);
    const dash = (overall * 301.6).toFixed(1);
    const passed = rep.passedCases || 0, failed = rep.failedCases || 0;
    const targets = (rep.targets && rep.targets.length)
      ? rep.targets
      : [{ name: rep.targetName || "server", url: rep.targetUrl || "", transport: rep.transport || "http" }];
    const multiTargets = targets.length > 1;
    const metricTiles = (rep.metrics || []).map((m) => `
      <div class="panel hero-metric">
        <span class="hm-label">${esc(metricLabel(m.metric))}</span>
        <div class="hm-value-row"><span class="hm-value">${Number(m.avg).toFixed(2)}</span><span class="hm-outof">avg</span></div>
        <div class="hm-bar"><i style="width:${Math.round(m.avg * 100)}%"></i></div>
        <div class="hm-sub">${esc(m.metric)} · ${m.total} case${m.total > 1 ? "s" : ""}</div>
        <div class="hm-foot"><span class="verdict pass">${m.passed} pass</span>${m.total > m.passed ? `<span class="verdict fail">${m.total - m.passed} fail</span>` : ""}</div>
      </div>`).join("");
    const rows = (rep.cases || []).map((c, i) => {
      const rawCalls = (c.trace && c.trace.calls) || [];
      const seenTools = new Map();
      rawCalls.forEach((x) => {
        const label = x.serverName && multiTargets ? `${x.serverName} / ${x.name}` : x.name;
        if (!seenTools.has(label)) seenTools.set(label, x.name);
      });
      const uniq = [...seenTools.keys()];
      return `<tr class="${c.id === S.selectedReportCase ? "selected" : ""}" data-report-case="${esc(c.id)}">
        <td><div class="ct-id">C${i + 1}</div><div class="ct-title">${esc(c.title)}</div></td>
        <td>${c.kind === "multi" ? "multi-turn" : "single-turn"}</td>
        <td><span class="ct-score">${c.score !== null && c.score !== undefined ? Number(c.score).toFixed(2) : "–"}</span></td>
        <td><span class="verdict ${verdictClass(c.verdict)}">${verdictLabel(c.verdict)}</span></td>
        <td><div class="ct-tools">${uniq.length ? uniq.slice(0, 4).map((n) => `<code>${esc(n)}</code>`).join("") : "<span class='muted'>none</span>"}</div></td>
      </tr>`;
    }).join("");

    const findings = buildFindings(rep);
    const h = rep.health || {};
    const probe = h.probe || {};
    const maxLat = Math.max(1, h.p95Ms || 0, h.p50Ms || 0);
    const perTool = (h.perTool || []).slice(0, 8);
    const usage = (rep.usage || {}).prompt_tokens || 0;
    const usageOut = (rep.usage || {}).completion_tokens || 0;
    const caseRows = rep.cases || [];
    const allMetricRows = caseRows.flatMap((c) => (c.metrics || []).map((m) => ({ ...m, caseKind: c.kind })));
    const usedMetricNames = [...new Set(allMetricRows.map((m) => m.metric))];
    const metricNamesForRow = usedMetricNames.length ? usedMetricNames : (rep.metrics || []).map((m) => m.metric);
    const scoredCount = caseRows.filter((c) => c.score !== null && c.score !== undefined && !c.error).length;
    const errorCases = caseRows.filter((c) => c.error).length;
    const COVERAGE = [
      ["MCPUseMetric", "MCP Use (single-turn)", "Were the right MCP tools called, with correct arguments?"],
      ["MultiTurnMCPUseMetric", "MCP Use (multi-turn)", "Same check across each user task in the conversation."],
      ["MCPTaskCompletionMetric", "MCP Task Completion (multi-turn)", "Was each user task done with the MCP tools and resources?"],
    ];
    const coverRows = COVERAGE.map(([key, label, what]) => {
      const rows = allMetricRows.filter((m) => m.metric === key);
      const good = rows.filter((m) => !m.error);
      const bad = rows.filter((m) => m.error);
      const needsMulti = key !== "MCPUseMetric";
      const applicable = caseRows.some((c) => (needsMulti ? c.kind === "multi" : c.kind !== "multi"));
      let state = "not used in this run";
      if (rows.length) {
        if (good.length) {
          const avg = good.reduce((n, m) => n + Number(m.score || 0), 0) / good.length;
          state = `${good.length} scored · avg ${avg.toFixed(2)}${bad.length ? ` · ${bad.length} error` : ""}`;
        } else {
          state = `${bad.length} error`;
        }
      } else if (applicable) {
        state = errorCases ? "not scored (case error)" : "not scored";
      }
      return `<div class="de-check${good.length ? " on" : ""}"><b>${esc(label)}</b><span>${esc(what)}</span><em>${esc(state)}</em></div>`;
    }).join("");

    shell.innerHTML = `
      <section class="panel report-head">
        <div>
          <span class="p-kicker">Run report</span>
          <h1>${esc(rep.suiteName || "Evaluation")}</h1>
          <p>Real agent tasks scored with DeepEval MCP metrics ${multiTargets ? "across every server in this fleet" : "against the live MCP server"}, plus direct checks against each server.</p>
          <div class="report-meta">
            ${multiTargets ? `<span class="chip blue"><b>fleet</b> ${targets.length} servers together</span>` : `<span class="chip"><b>transport</b> ${rep.transport === "sse" ? "SSE" : "Streamable HTTP"}</span>`}
            ${targets.map((t) => `<span class="chip"><b>${multiTargets ? "server" : "target"}</b> ${esc(t.name)} · ${esc(t.url)}</span>`).join("")}
            <span class="chip"><b>host</b> ${esc(rep.host.label)} · ${esc(rep.host.model)}</span>
            <span class="chip"><b>judge</b> ${esc(rep.judge.label)} · ${esc(rep.judge.model)}</span>
            <span class="chip blue"><b>run</b> ${esc(rep.id)}</span>
          </div>
        </div>
        <div class="report-actions">
          <a class="btn btn-small btn-ghost" href="/api/eval/runs/${esc(rep.id)}/report.md" target="_blank" rel="noopener">Export Markdown</a>
          <a class="btn btn-small btn-ghost" href="/api/eval/runs/${esc(rep.id)}/report.json" target="_blank" rel="noopener">Export JSON</a>
          <button class="btn btn-small btn-primary" type="button" data-goto="cockpit">Open in cockpit</button>
        </div>
      </section>

      <section class="score-hero" aria-label="Run score summary">
        <div class="panel score-card hero-overall">
          <svg class="gauge-svg" viewBox="0 0 120 120" role="img" aria-label="Overall score ${overall.toFixed(2)}">
            <circle class="track" cx="60" cy="60" r="48"></circle>
            <circle class="value" cx="60" cy="60" r="48" stroke-dasharray="${dash} 301.6" transform="rotate(-90 60 60)"></circle>
            <text class="gauge-num" x="60" y="61" text-anchor="middle">${overall.toFixed(2)}</text>
            <text class="gauge-sub" x="60" y="78" text-anchor="middle">overall</text>
          </svg>
          <div>
            <span class="verdict ${failed ? "fail" : "pass"}">${failed ? "needs work" : "pass"}</span>
            <h3 style="margin-top:5px">${failed ? "Some cases did not pass" : "Suite passed"}</h3>
            <p>${passed} of ${passed + failed} case${passed + failed === 1 ? "" : "s"} passed. Overall score is the mean of all case scores. Pass mark is ${Number(rep.threshold).toFixed(2)}.</p>
          </div>
        </div>
        ${metricTiles || `<div class="panel hero-metric missing"><span class="hm-label">Metrics</span><div class="hm-sub">No metric results were recorded.</div></div>`}
      </section>

      <div class="report-grid">
        <div class="report-left">
          <section class="panel ev-panel-pad">
            <div class="ev-panel-head">
              <div>
                <span class="p-kicker">Per-case results</span>
                <h3>Cases and verdicts</h3>
                <p>Click a row to inspect the MCP calls, arguments and judge reasons for that case.</p>
              </div>
              <span class="ev-hint">scores are in 0–1</span>
            </div>
            <div class="case-table-wrap">
              <table class="case-table">
                <thead><tr><th>Case</th><th>Type</th><th>Score</th><th>Result</th><th>Tools called</th></tr></thead>
                <tbody>${rows || `<tr><td colspan="5" class="muted">No cases.</td></tr>`}</tbody>
              </table>
            </div>
          </section>
          <section class="panel case-detail" id="caseDetail" aria-live="polite"></section>
        </div>
        <aside class="report-right">
          <section class="panel findings">
            <div class="ev-panel-head" style="margin-bottom:8px">
              <div><span class="p-kicker">Findings</span><h3>What this run says</h3></div>
            </div>
            <ul>${findings.map((f, i) => `<li><span class="f-ico${i === 0 ? " blue" : ""}">${i + 1}</span><div>${f}</div></li>`).join("")}</ul>
          </section>
          <section class="panel ev-panel-pad">
            <div class="ev-panel-head" style="margin-bottom:8px">
              <div><span class="p-kicker">Direct checks</span><h3>Server health</h3><p>Measured by this app's MCP client. DeepEval does not time the server.</p></div>
            </div>
            <div class="health-grid">
              <div class="health-tile"><span>call success</span><strong>${h.calls ? Math.round((h.ok / h.calls) * 100) : 0}%</strong><em>${h.ok || 0} / ${h.calls || 0} calls</em></div>
              <div class="health-tile"><span>failed calls</span><strong>${h.failed || 0}</strong><em>tool errors</em></div>
              <div class="health-tile"><span>tools</span><strong>${probe.tools || 0}</strong><em>${probe.schemaTokens || 0} schema tok</em></div>
              <div class="health-tile"><span>primitives</span><strong>${(probe.tools || 0) + (probe.resources || 0) + (probe.prompts || 0)}</strong><em>${probe.tools || 0} tools · ${probe.resources || 0} res · ${probe.prompts || 0} prompts</em></div>
            </div>
            <div class="latency-list" aria-label="Latency measurements">
              <div class="latency-row"><span>initialize</span><div class="lr-track"><i class="blue" style="width:${Math.min(100, Math.round(((probe.initMs || 0) / maxLat) * 100))}%"></i></div><b>${probe.initMs || 0} ms</b></div>
              <div class="latency-row"><span>tools/list</span><div class="lr-track"><i class="blue" style="width:${Math.min(100, Math.round(((probe.listMs || 0) / maxLat) * 100))}%"></i></div><b>${probe.listMs || 0} ms</b></div>
              <div class="latency-row"><span>tools/call p50</span><div class="lr-track"><i style="width:${Math.round(((h.p50Ms || 0) / maxLat) * 100)}%"></i></div><b>${h.p50Ms || 0} ms</b></div>
              <div class="latency-row"><span>tools/call p95</span><div class="lr-track"><i style="width:100%"></i></div><b>${h.p95Ms || 0} ms</b></div>
            </div>
            ${(h.servers || []).length > 1 ? `<div class="health-servers">
              ${h.servers.map((s) => `<div class="hs-row"><span class="status-dot${s.error ? " idle" : ""}"></span><b>${esc(s.name)}</b><em>${s.tools} tools</em><span>${s.ok}/${s.calls} calls ok</span>${s.failed ? `<span class="hs-fail">${s.failed} failed</span>` : ""}</div>`).join("")}
            </div>` : ""}
            ${perTool.length ? `<div class="latency-list" style="margin-top:10px;padding-top:9px;border-top:1px solid var(--line)">
              ${perTool.map((x) => `<div class="latency-row"><span title="${esc(x.tool)}">${esc(x.tool.slice(0, 22))}</span><div class="lr-track"><i style="width:${Math.min(100, Math.round((x.p50Ms / maxLat) * 100))}%"></i></div><b>${x.calls}× · ${x.p50Ms} ms</b></div>`).join("")}
            </div>` : ""}
            ${(h.errors || []).length ? `<div class="protocol-list" style="margin-top:10px;padding-top:9px;border-top:1px solid var(--line)">
              ${h.errors.slice(0, 5).map((e) => `<div class="protocol-row"><span class="ck" style="color:var(--fail,#b42318)">✕</span>${esc(e.tool)}<b>${esc((e.error || "").slice(0, 48))}</b></div>`).join("")}
            </div>` : ""}
          </section>
          <section class="panel ev-panel-pad">
            <div class="ev-panel-head" style="margin-bottom:8px">
              <div><span class="p-kicker">Method</span><h3>Evaluation info</h3></div>
            </div>
            <div class="info-list">
              <div class="info-row"><span>DeepEval version</span><b>${esc((S.status && S.status.deepeval) || "unknown")}</b></div>
              <div class="info-row"><span>MCP metrics</span><b>${esc(metricNamesForRow.map((n) => n.replace("Metric", "")).join(" · ") || "none")}</b></div>
              <div class="info-row"><span>Cases scored</span><b>${scoredCount} of ${caseRows.length}${errorCases ? ` · ${errorCases} error` : ""}</b></div>
              <div class="info-row"><span>Eval mode</span><b>${esc(rep.evalMode || "llm")}</b></div>
              <div class="info-row"><span>Pass threshold</span><b>${Number(rep.threshold).toFixed(2)}</b></div>
              <div class="info-row"><span>Judge upload</span><b>off · local only</b></div>
              <div class="info-row"><span>Agent tokens</span><b>${usage} in · ${usageOut} out</b></div>
              <div class="info-row"><span>Duration</span><b>${((rep.durationMs || 0) / 1000).toFixed(1)} s</b></div>
              <div class="info-row"><span>Finished</span><b>${esc(rep.finishedAt || "")}</b></div>
            </div>
            <div class="de-cover">
              <span class="de-cover-k">What DeepEval checked</span>
              ${coverRows}
              <div class="ev-hint">DeepEval scores tool use and task completion with the judge model. It does not measure latency, schema quality or answer facts; the server health panel and the MCP Audit page cover those. LLM-as-judge scores depend on the judge model.</div>
            </div>
          </section>
        </aside>
      </div>`;
    renderReportCase();
  }

  function buildFindings(rep) {
    const out = [];
    const cases = rep.cases || [];
    const failed = cases.filter((c) => c.verdict !== "pass");
    if ((rep.targets || []).length > 1) {
      out.push(`<strong>Fleet run across ${rep.targets.length} MCP servers.</strong> The host model could call tools from any server in the same case, and the judge saw all servers together.`);
      const servers = ((rep.health || {}).servers) || [];
      if (servers.length) {
        const used = servers.filter((s) => (s.calls || 0) > 0);
        const unused = servers.filter((s) => !((s.calls || 0) > 0));
        out.push(`<strong>Tool calls reached ${used.length} of ${servers.length} servers.</strong> ${unused.length ? `No tool was called on ${unused.map((s) => esc(s.name)).join(", ")}. Check the judge reason and make sure the run used the All servers scope.` : "Every server in the fleet got at least one call."}`);
      }
    }
    if (failed.length) {
      const worst = failed.slice().sort((a, b) => (a.score || 0) - (b.score || 0))[0];
      out.push(`<strong>Weakest case is ${esc(worst.title)}.</strong> Score ${worst.score !== null && worst.score !== undefined ? Number(worst.score).toFixed(2) : "n/a"}. ${esc((worst.metrics || []).map((m) => `${metricLabel(m.metric)} ${m.error ? "error" : Number(m.score).toFixed(2)}`).join(" · "))}`);
      out.push(`<strong>${failed.length} of ${cases.length} cases did not pass.</strong> Read each judge reason in the case detail below.`);
    } else if (cases.length) {
      out.push(`<strong>All ${cases.length} cases passed.</strong> Every MCP metric met the ${Number(rep.threshold).toFixed(2)} pass mark.`);
    }
    const errors = (rep.health || {}).errors || [];
    if (errors.length) {
      out.push(`<strong>The server returned ${errors.length} tool error${errors.length > 1 ? "s" : ""}.</strong> Examples: ${errors.slice(0, 3).map((e) => `<code class="ev-code">${esc(e.tool)}</code>`).join(", ")}. Fix the schema or inputs, then run again.`);
    } else if ((rep.health || {}).calls) {
      out.push(`<strong>All ${rep.health.calls} tool calls succeeded.</strong> p50 ${rep.health.p50Ms} ms · p95 ${rep.health.p95Ms} ms.`);
    }
    const tools = (rep.metrics || []).length;
    if (!tools) out.push("<strong>No metric scores were recorded.</strong> Check the judge model and the run events.");
    return out;
  }

  function renderReportCase() {
    const box = $("caseDetail");
    const rep = S.report;
    if (!box || !rep) return;
    const c = (rep.cases || []).find((x) => x.id === S.selectedReportCase) || (rep.cases || [])[0];
    if (!c) { box.innerHTML = ""; return; }
    const trace = c.trace || {};
    const metrics = (c.metrics || []).map((m) => `<div class="cd-metric"><b>${esc(metricLabel(m.metric))}</b><span class="verdict ${m.error ? "warn" : (m.success ? "pass" : "fail")}">${m.error ? "error" : Number(m.score).toFixed(2)}</span><span class="reason">${esc(m.error || m.reason || "")}</span></div>`).join("");
    const calls = (trace.calls || []).map((x, i) => {
      let argsText = "{}";
      try { argsText = JSON.stringify(x.args || {}, null, 2); } catch (e) { argsText = String(x.args || "{}"); }
      const rawResult = x.ok === false && x.error ? x.error : (x.result_text || "");
      const resultText = rawResult.length > 8000 ? `${rawResult.slice(0, 8000)}\n… (shortened)` : rawResult;
      return `<div class="cd-call${x.ok === false ? " call-fail" : ""}">
        <div class="cd-call-head">
          <span class="cd-call-idx">#${i + 1}</span>
          ${x.serverName ? `<span class="cd-call-server" title="MCP server">${esc(x.serverName)}</span>` : ""}
          <code class="cd-call-name">${esc(x.name)}</code>
          <span class="cd-call-state ${x.ok === false ? "err" : "ok"}">${x.ok === false ? "✕ error" : "✓ ok"}</span>
          <span class="cd-call-ms">${x.latency_ms} ms</span>
        </div>
        <span class="cd-k">Arguments</span>
        <pre class="cd-pre">${esc(argsText)}</pre>
        <span class="cd-k">${x.ok === false ? "Error" : "Result"}</span>
        <pre class="cd-pre cd-pre-out">${esc(resultText || "(empty result)")}</pre>
      </div>`;
    }).join("");
    box.innerHTML = `<div class="cd-head"><span class="p-kicker">Case detail</span><h3>${esc(c.title)}</h3><span class="verdict ${verdictClass(c.verdict)}">${verdictLabel(c.verdict)}</span>${c.score !== null && c.score !== undefined ? `<span class="ct-score">${Number(c.score).toFixed(2)}</span>` : ""}</div>
      ${c.error ? `<div class="truth-box" style="margin-bottom:8px"><strong>Case error.</strong> ${esc(c.error)}</div>` : ""}
      <div class="cd-block"><span class="cd-k">Prompt</span><div class="cd-text">${esc(c.prompt || "")}</div></div>
      <div class="cd-block"><span class="cd-k">Final answer</span><div class="cd-text">${esc(trace.final_output || "")}</div></div>
      <div class="cd-block"><span class="cd-k">DeepEval judge results (score, pass or fail, reason)</span>${metrics || "<div class='cd-text'>No metric results.</div>"}</div>
      <div class="cd-block"><span class="cd-k">Tool calls (${(trace.calls || []).length})</span>${calls || "<div class='cd-text'>No tool calls were made.</div>"}</div>`;
  }

  /* ---------------------------------------------------------------- */
  /* Audit page                                                        */
  /* ---------------------------------------------------------------- */
  async function loadAudit(force) {
    const scope = auditScopeValue();
    S.auditScope = scope;
    if (!scope) {
      S.audit = null;
      renderAudit();
      return;
    }
    if (scope !== "all") {
      const t = S.targets.find((x) => x.id === scope);
      if (!t || !t.probe || !t.probe.ok) {
        S.audit = null;
        renderAudit();
        return;
      }
    }
    try {
      if (scope === "all") {
        S.audit = await api("/api/audit", force ? { method: "POST" } : {});
      } else {
        S.audit = await api(`/api/targets/${scope}/audit`, force ? { method: "POST" } : {});
      }
      const tools = S.audit.tools || [];
      const keep = S.selectedAuditTool && tools.some((x) => auditKey(x) === S.selectedAuditTool);
      if (!keep) S.selectedAuditTool = tools[0] ? auditKey(tools[0]) : null;
    } catch (e) {
      S.audit = null;
      toast(e.message, 5000);
    }
    renderAudit();
  }

  function auditKey(x) {
    return (x && (x.key || (x.serverId ? `${x.serverId}|${x.name}` : x.name))) || "";
  }

  function auditScopeValue() {
    if (!S.targets.length) return null;
    if (S.auditScope === "all" && S.targets.length > 1) return "all";
    if (S.auditScope && S.targets.some((t) => t.id === S.auditScope)) return S.auditScope;
    return S.targets.length > 1 ? "all" : S.targets[0].id;
  }

  function renderAuditScope(scope) {
    const el = $("auditScope");
    if (!el) return;
    if (!S.targets.length) { el.innerHTML = ""; return; }
    const allChip = S.targets.length > 1
      ? `<button type="button" class="scope-chip fleet${scope === "all" ? " selected" : ""}" data-audit-scope="all" aria-pressed="${scope === "all"}" title="Audit every connected server"><span class="status-dot"></span>All servers<em>${S.targets.length} connected</em></button>`
      : "";
    const chips = S.targets.map((t) => {
      const ok = t.probe && t.probe.ok;
      const on = scope === t.id;
      return `<button type="button" class="scope-chip${on ? " selected" : ""}" data-audit-scope="${esc(t.id)}" aria-pressed="${on}" title="Audit ${esc(t.name)} only"><span class="status-dot${ok ? "" : " idle"}"></span>${esc(t.name)}<em>${ok ? (t.probe.toolCount || 0) + " tools" : "offline"}</em></button>`;
    }).join("");
    el.innerHTML = allChip + chips;
  }

  const CHECK_SHORT = { name: "Name", description: "What", when: "When", limits: "Limits", params: "Params", output: "Output", annotations: "Hints", overlap: "Overlap" };

  const RUBRIC = [
    ["Clear action name", "Short, unique, human-readable, in <code>snake_case</code>. No vague names like <code>kb</code> or <code>do_stuff</code>.", "MCP spec · Google MCP standards"],
    ["Description: what it does", "Says the job in plain words and what it returns. 3–4 sentences for a normal tool.", "Claude docs · Anthropic tool guide"],
    ["Description: when to use it", "Says when to call it, and when to call a sibling tool or none at all. This is what makes the agent pick the right tool.", "Claude Academy · Anthropic tool guide"],
    ["Limits and side effects", "Says what it cannot do and what it changes. Required fields are named, not left for the agent to guess.", "Claude plugin tool design"],
    ["Parameters described and tight", "Every parameter has a description, a type and limits: <code>enum</code>, minimum, maximum, default, format.", "Anthropic tool guide · Google MCP standards"],
    ["Output schema", "Declares <code>outputSchema</code> so the agent knows the shape of the result before it calls.", "MCP spec 2026-07-28 · AWS guide"],
    ["Title and hints", "Has <code>title</code>, and <code>readOnlyHint</code> or <code>destructiveHint</code>. Clients use these to ask the user before risky calls.", "Claude connector review · Google MCP standards"],
    ["One job, no overlap", "Read tools and write tools are split. Two tools do not do the same job; if they are close, each description names the other.", "Claude review criteria · Anthropic tool guide"],
  ];

  function renderAudit() {
    const scope = auditScopeValue();
    const a = S.audit;
    const meta = $("auditMeta");
    const body = $("auditBody");
    renderAuditScope(scope);
    if (!S.targets.length) {
      meta.innerHTML = "";
      body.innerHTML = `<section class="panel rep-empty">No server connected. Connect an MCP server in the cockpit, then open this page.</section>`;
      return;
    }
    const multi = scope === "all";
    const picked = multi ? null : S.targets.find((x) => x.id === scope);
    if (!multi && picked && (!picked.probe || !picked.probe.ok)) {
      meta.innerHTML = `<span class="chip"><b>target</b> ${esc(picked.name)}</span>`;
      body.innerHTML = `<section class="panel rep-empty">The probe failed for this server. Probe it again from the cockpit, then open this page.</section>`;
      return;
    }
    if (!a) {
      meta.innerHTML = multi
        ? `<span class="chip"><b>targets</b> ${S.targets.length} servers</span>`
        : `<span class="chip"><b>target</b> ${esc(picked ? picked.name : "")}</span>`;
      body.innerHTML = `<section class="panel rep-empty">Loading audit…</section>`;
      return;
    }
    const servers = a.servers || [];
    const offline = multi ? servers.filter((s) => !s.ok) : [];
    const okServers = multi ? servers.filter((s) => s.ok) : [];
    meta.innerHTML = multi
      ? `<span class="chip blue"><b>audit</b> all servers</span><span class="chip"><b>targets</b> ${servers.length} servers · ${a.toolCount} tools · ${a.resourceCount} resources · ${a.promptCount} prompts</span><span class="chip"><b>rubric</b> MCP spec + Anthropic, Claude and Google guides</span><span class="chip blue"><b>audit</b> ${esc(a.generatedAt || "")}</span>`
      : `<span class="chip"><b>target</b> ${esc(picked ? picked.name : a.targetName || "")}</span><span class="chip"><b>inventory</b> ${a.toolCount} tools · ${a.resourceCount} resources · ${a.promptCount} prompts</span><span class="chip"><b>rubric</b> MCP spec + Anthropic, Claude and Google guides</span><span class="chip blue"><b>audit</b> ${esc(a.generatedAt || "")}</span>`;
    const readiness = a.readiness || 0;
    const readinessLabel = readiness >= 85 ? "good" : readiness >= 60 ? "needs work" : "weak";
    const heroTitle = !a.toolCount && offline.length
      ? "Some servers could not be probed."
      : (a.overlaps.length ? "Repeated tools and descriptions to fix." : "Check the tool descriptions.");
    const heroText = multi
      ? `${a.counts.pass} of ${a.toolCount} tools pass the checklist across ${okServers.length} server${okServers.length === 1 ? "" : "s"}. ${a.overlaps.length} repeated-job group${a.overlaps.length === 1 ? "" : "s"} found${a.overlaps.length ? " — a main risk for wrong tool choice" : ""}.`
      : `${a.counts.pass} of ${a.toolCount} tools pass the checklist. ${a.overlaps.length} repeated-job group${a.overlaps.length === 1 ? "" : "s"} found${a.overlaps.length ? " — a main risk for wrong tool choice" : ""}.`;
    const offlineNote = offline.length
      ? `<section class="panel rep-empty" style="margin-bottom:10px">Probe failed for ${offline.map((s) => `${esc(s.name)} (${esc((s.error || "error").slice(0, 120))})`).join(", ")}. Press <b>Probe again</b> or probe the server in the cockpit.</section>`
      : "";
    const serverSection = multi ? `
      <section class="panel ev-panel-pad">
        <div class="ev-panel-head">
          <div><span class="p-kicker">Per-server results</span><h3>Each connected server</h3><p>Select a server to open its own audit. Tool overlap is checked inside each server, because tools from different servers do not compete for the same job.</p></div>
          <span class="chip"><b>${servers.length}</b> server${servers.length === 1 ? "" : "s"}</span>
        </div>
        <div class="audit-servers">
          ${servers.length ? servers.map((s) => s.ok ? `
            <button type="button" class="audit-server" data-audit-scope="${esc(s.id)}" title="Open the audit for ${esc(s.name)}">
              <span class="as-top"><span class="status-dot"></span><b>${esc(s.name)}</b><em>${s.toolCount} tools · ${s.resourceCount} res · ${s.promptCount} prompts</em></span>
              <span class="as-mid"><span class="as-score">${s.readiness}%</span><span class="as-meta">${s.counts.pass} pass · ${s.counts.needs} needs work · ${s.counts.fail} fail</span></span>
              <span class="as-foot">${s.overlaps ? `${s.overlaps} repeated-job group${s.overlaps === 1 ? "" : "s"}` : "No repeated jobs"} · open audit →</span>
            </button>` : `
            <div class="audit-server off">
              <span class="as-top"><span class="status-dot idle"></span><b>${esc(s.name)}</b><em>offline</em></span>
              <span class="as-foot">${esc((s.error || "Probe failed.").slice(0, 160))}</span>
            </div>`).join("") : `<div class="empty-panel">No servers connected.</div>`}
        </div>
      </section>` : "";
    const showServer = multi || new Set((a.tools || []).map((x) => x.serverId).filter(Boolean)).size > 1;
    const dash = ((readiness / 100) * 301.6).toFixed(1);
    const prTotal = a.promptCount + a.resourceCount;
    const prPass = [...a.prompts, ...a.resources].filter((x) => x.verdict === "pass").length;
    const toMerge = a.overlaps.reduce((n, g) => n + g.tools.filter((x) => x.role !== "keep").length, 0);
    const noDesc = a.tools.filter((x) => !x.desc).length;

    body.innerHTML = `
      <section class="audit-overview" aria-label="Audit summary">
        <div class="panel audit-hero">
          <svg class="gauge-svg" viewBox="0 0 120 120" role="img" aria-label="Audit readiness ${readiness} percent">
            <circle class="track" cx="60" cy="60" r="48"></circle>
            <circle class="value" cx="60" cy="60" r="48" stroke-dasharray="${dash} 301.6" transform="rotate(-90 60 60)"></circle>
            <text class="gauge-num" x="60" y="61" text-anchor="middle">${readiness}%</text>
            <text class="gauge-sub" x="60" y="78" text-anchor="middle">ready</text>
          </svg>
          <div>
            <span class="verdict ${readiness >= 85 ? "pass" : readiness >= 60 ? "warn" : "fail"}">${readinessLabel}</span>
            <h3 style="margin-top:5px">${heroTitle}</h3>
            <p>${heroText}</p>
          </div>
        </div>
        <div class="panel audit-tile">
          <span class="at-label">Tools</span>
          <div class="at-value">${a.toolCount}</div>
          <div class="at-pills"><span class="verdict pass">${a.counts.pass} pass</span><span class="verdict warn">${a.counts.needs} needs work</span><span class="verdict fail">${a.counts.fail} fail</span></div>
          <div class="at-sub">${noDesc} tool${noDesc === 1 ? " has" : "s have"} no description at all</div>
        </div>
        <div class="panel audit-tile">
          <span class="at-label">Repeated jobs</span>
          <div class="at-value">${a.overlaps.length} <em>group${a.overlaps.length === 1 ? "" : "s"}</em></div>
          <div class="at-pills">${toMerge ? `<span class="verdict fail">${toMerge} tool${toMerge === 1 ? "" : "s"} to merge or remove</span>` : `<span class="verdict pass">no repeats found</span>`}</div>
          <div class="at-sub">${a.overlaps.map((g) => esc(g.title.replace("Repeated job: ", ""))).slice(0, 3).join(" · ") || "Names and descriptions are distinct"}</div>
        </div>
        <div class="panel audit-tile">
          <span class="at-label">Prompts and resources</span>
          <div class="at-value">${prTotal}</div>
          <div class="at-pills"><span class="verdict pass">${prPass} pass</span>${prTotal - prPass ? `<span class="verdict warn">${prTotal - prPass} needs work</span>` : ""}</div>
          <div class="at-sub">${a.resources.filter((r) => (r.meta || "").includes("missing")).length} item(s) with a missing field</div>
        </div>
      </section>
      ${offlineNote}
      ${serverSection}

      <section class="panel ev-panel-pad">
        <div class="ev-panel-head">
          <div>
            <span class="p-kicker">The audit standard</span>
            <h3>What every tool is checked against</h3>
            <p>Each check comes from the MCP specification or a published guide for writing tools for agents. The audit scores each tool on these checks with code, so the result is the same every time.</p>
          </div>
          <span class="chip blue">8 checks · score 0–10</span>
        </div>
        <div class="rubric-grid">
          ${RUBRIC.map((r, i) => `<div class="rubric-item"><span class="rb-num">${i + 1}</span><div><strong>${r[0]}</strong><p>${r[1]}</p><em>${r[2]}</em></div></div>`).join("")}
        </div>
      </section>

      <section class="panel ev-panel-pad">
        <div class="ev-panel-head">
          <div>
            <span class="p-kicker">Overlap</span>
            <h3>Tools that repeat a job</h3>
            <p>When several tools can do one job, the agent has to guess. These groups were found by comparing action words and descriptions of the real tools. Read the recommended action for each group.</p>
          </div>
          <span class="chip"><b>${a.overlaps.length}</b> group${a.overlaps.length === 1 ? "" : "s"}</span>
        </div>
        <div class="overlap-list" id="overlapList">${a.overlaps.length ? a.overlaps.map((g) => `
          <div class="overlap-card">
            <div class="oc-head"><span class="chip blue"><b>${esc(g.id)}</b> group</span>${g.serverName && multi ? `<span class="chip"><b>server</b> ${esc(g.serverName)}</span>` : ""}<span class="oc-title">${esc(g.title)}</span><span class="oc-risk">${g.tools.length} tools</span></div>
            <div class="oc-tools">${g.tools.map((x) => `<div class="oc-tool${x.role === "keep" ? " keep" : ""}"><code>${esc(x.name)}</code><div class="oct-meta"><span>${Number(x.score).toFixed(1)} / 10</span><b>${esc(x.role)}</b></div></div>`).join("")}</div>
            <p class="oc-why"><b>Why it is a problem:</b> ${esc(g.why)}</p>
            <p class="oc-action"><b>Recommended action:</b> ${esc(g.action)}</p>
          </div>`).join("") : `<div class="empty-panel">No repeated tools found by the name and description comparison.</div>`}</div>
      </section>

      <section class="panel ev-panel-pad">
        <div class="ev-panel-head">
          <div>
            <span class="p-kicker">Tool audit</span>
            <h3>Every tool against the checklist</h3>
            <p>Pick a tool on the left. The right side shows its score, each checklist result, the exact issue, and a suggested fix for your server.</p>
          </div>
          <span class="chip">✓ pass · ✕ needs fix</span>
        </div>
        <div class="audit-split">
          <div class="audit-list" id="auditRows" role="listbox" aria-label="Tools">
            ${a.tools.length ? a.tools.map((x) => {
              const details = x.checkDetails || [];
              const failed = details.filter((d) => !d.passed).length;
              const key = auditKey(x);
              return `
              <button type="button" class="audit-item${key === S.selectedAuditTool ? " selected" : ""}" data-tool="${esc(key)}" role="option" aria-selected="${key === S.selectedAuditTool}">
                <div class="ai-top"><span class="ai-name">${esc(x.name)}</span>${showServer && x.serverName ? `<span class="tw-server-badge">${esc(x.serverName)}</span>` : ""}<span class="ct-score">${Number(x.score).toFixed(1)}<em>/10</em></span></div>
                <div class="ai-desc">${esc((x.desc || "No description").slice(0, 120))}</div>
                <div class="ai-foot">
                  <span class="verdict ${verdictClass(x.verdict)}">${verdictLabel(x.verdict)}</span>
                  <span class="ai-failed">${failed ? failed + " of " + details.length + " need fix" : "All " + details.length + " checks pass"}</span>
                </div>
                <div class="ai-checks">${details.map((d) => `<span class="ai-chip ${d.passed ? "ok" : "no"}" title="${esc(d.label)}: ${d.passed ? "pass" : "needs fix"}"><i>${d.passed ? "✓" : "✕"}</i>${esc((CHECK_SHORT && CHECK_SHORT[d.key]) || d.label)}</span>`).join("")}</div>
              </button>`;
            }).join("") : `<div class="empty-panel">This server has no tools.</div>`}
          </div>
          <div class="audit-detail-pane" id="toolDetail" aria-live="polite"></div>
        </div>
      </section>

      <div class="two-col">
        <section class="panel ev-panel-pad">
          <div class="ev-panel-head"><div><span class="p-kicker">Prompts</span><h3>Prompt templates</h3><p>Prompts need a description too. The model reads it to pick the template, and reads the argument descriptions to fill it.</p></div></div>
          <div class="pr-list" id="promptList">${a.prompts.length ? a.prompts.map((p) => prRow(p, showServer)).join("") : `<div class="empty-panel">This server has no prompts.</div>`}</div>
        </section>
        <section class="panel ev-panel-pad">
          <div class="ev-panel-head"><div><span class="p-kicker">Resources</span><h3>Resources</h3><p>A resource needs a name, a description and a MIME type. A short name like "Customer" does not tell the agent what it will read.</p></div></div>
          <div class="pr-list" id="resourceList">${a.resources.length ? a.resources.map((r) => prRow(r, showServer)).join("") : `<div class="empty-panel">This server has no resources.</div>`}</div>
        </section>
      </div>

      <section class="panel ev-panel-pad">
        <div class="ev-panel-head">
          <div><span class="p-kicker">Reference</span><h3>What a good description looks like</h3><p>This is the shape the audit suggests for every tool. It follows the MCP specification and the Anthropic tool-writing guide.</p></div>
          <span class="chip">golden sample</span>
        </div>
        <div class="gold-grid">
          <div class="gold-card bad">
            <div class="gc-head"><span class="verdict fail">weak</span><code>get_order</code></div>
            <p class="gc-quote">"Get order by id."</p>
            <ul><li>No return shape.</li><li>Does not say where the id comes from.</li><li>No sibling note: <code>list_orders</code>, <code>lookup_order</code> look equally good.</li><li>Schema has no <code>order_id</code> format and no <code>outputSchema</code>.</li></ul>
          </div>
          <div class="gold-card good">
            <div class="gc-head"><span class="verdict pass">gold</span><code>get_order</code></div>
            <p class="gc-quote">"Get one order by its id. Returns status, delivery dates and line items for that order. Use list_orders first to find the order id. If you only have a tracking number, use track_shipment. Does not change the order — use cancel_order or update_order to act on it."</p>
            <ul><li>What it does and what it returns.</li><li>When to use it, and how to get the id.</li><li>Which sibling tool to use instead.</li><li>What it cannot do. Then add <code>title</code>, <code>readOnlyHint: true</code>, a described <code>order_id</code> with a pattern, and an <code>outputSchema</code>.</li></ul>
          </div>
        </div>
        <div class="gold-sources">
          <span>Sources:</span>
          <a href="https://modelcontextprotocol.io/specification/2026-07-28/server/tools" target="_blank" rel="noopener">MCP spec: Tools</a>
          <a href="https://www.anthropic.com/engineering/writing-tools-for-agents" target="_blank" rel="noopener">Anthropic: Writing effective tools for AI agents</a>
          <a href="https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools" target="_blank" rel="noopener">Claude docs: Define tools</a>
          <a href="https://developers.google.com/connected-apps/mcp/server-optimization" target="_blank" rel="noopener">Google: MCP integration standards</a>
          <a href="https://claude.com/docs/connectors/building/review-criteria" target="_blank" rel="noopener">Claude: Pre-submission checklist</a>
        </div>
      </section>

      <section class="truth-box">
        <strong>Keep the claim honest.</strong> Every check, score and suggested fix on this page comes from code rules on the real probe data: names, description text, input schemas, output schemas, annotations and name/description similarity. The audit never edits your server. Treat every suggestion as a draft: edit the server, probe again, then run the audit and the suite to confirm the score moves.
      </section>`;
    renderAuditDetail();
  }

  function prRow(p, showServer) {
    return `<div class="pr-row">
      <div class="pr-top">${showServer && p.serverName ? `<span class="tw-server-badge">${esc(p.serverName)}</span>` : ""}<code>${esc(p.name)}</code><span class="verdict ${verdictClass(p.verdict)}">${verdictLabel(p.verdict)} · ${Number(p.score).toFixed(1)}</span></div>
      <div class="pr-desc">${esc(p.desc || "No description.")}</div>
      <div class="pr-meta">${esc(p.meta || "")}</div>
      ${(p.fixes || []).length ? `<div class="pr-fix">${esc((p.findings || []).join(" "))} ${esc(p.fixes.join(" "))}</div>` : ""}
    </div>`;
  }

  function renderAuditDetail() {
    const box = $("toolDetail");
    const a = S.audit;
    if (!box || !a) return;
    const tool = a.tools.find((x) => auditKey(x) === S.selectedAuditTool) || a.tools[0];
    if (!tool) { box.innerHTML = `<div class="empty-panel">This server has no tools.</div>`; return; }
    const details = tool.checkDetails && tool.checkDetails.length
      ? tool.checkDetails
      : (a.checkLabels || []).map(([key, label]) => ({
          key, label, passed: Boolean(tool.checks && tool.checks[key]),
          finding: "", fix: "", note: "",
        }));
    const failed = details.filter((d) => !d.passed).length;
    const rows = details.map((d) => `
      <div class="ad-check ${d.passed ? "ok" : "no"}">
        <div class="ad-check-head">
          <span class="chk ${d.passed ? "ok" : "no"}">${d.passed ? "✓" : "✕"}</span>
          <strong>${esc(d.label)}</strong>
          <span class="ad-check-state">${d.passed ? "pass" : "needs fix"}</span>
        </div>
        ${d.passed
          ? `<p class="ad-check-note">${esc(d.note || "This check passes.")}</p>`
          : `<div class="ad-issue"><span>Issue</span><p>${esc(d.finding || "This check did not pass.")}</p></div>
             <div class="ad-fix"><span>Suggestion</span><p>${esc(d.fix || "Rewrite the tool description or schema so this check passes.")}</p></div>`}
      </div>`).join("");
    box.innerHTML = `<div class="ad-head">
        <div>${a.mode === "all" && tool.serverName ? `<span class="tw-server-badge">${esc(tool.serverName)}</span>` : ""}<span class="p-kicker">Selected tool</span><h3>${esc(tool.name)}</h3></div>
        <span class="verdict ${verdictClass(tool.verdict)}">${verdictLabel(tool.verdict)} · ${Number(tool.score).toFixed(1)} / 10</span>
      </div>
      <div class="ad-summary">
        <span>${details.length - failed} of ${details.length} checks pass</span>
        ${failed ? `<b>${failed} fix${failed === 1 ? "" : "es"} suggested</b>` : "<b>No fixes needed</b>"}
      </div>
      <span class="ad-k">Current description</span>
      <div class="ad-desc">${esc(tool.desc || "No description.")}</div>
      <span class="ad-k">Checklist and suggestions</span>
      <div class="ad-checks">${rows}</div>
      <span class="ad-k" style="margin-top:10px">Current schema and hints</span>
      <pre class="ad-suggest">${esc(tool.schema || "")}</pre>`;
  }

  /* ---------------------------------------------------------------- */
  /* Tool tester (cockpit)                                            */
  /* ---------------------------------------------------------------- */
  function toolEntries() {
    const list = [];
    const targets = isFleet()
      ? S.targets.filter((t) => t.probe && t.probe.ok)
      : [currentTarget()].filter((t) => t && t.probe && t.probe.ok);
    targets.forEach((t) => {
      (t.probe.tools || []).forEach((tool) => list.push({ targetId: t.id, targetName: t.name, tool }));
    });
    return list;
  }

  function currentToolEntry() {
    const entries = toolEntries();
    return entries.find((e) => e.targetId === S.toolTargetId && e.tool.name === S.toolName)
      || entries.find((e) => e.tool.name === S.toolName) || null;
  }

  function currentTool() {
    const e = currentToolEntry();
    return e ? e.tool : null;
  }

  function renderToolArgs() {
    const box = $("toolArgs");
    const head = $("toolHead");
    const metaEl = $("twArgsMeta");
    const entry = currentToolEntry();
    const tool = entry ? entry.tool : null;
    if (!box) return;
    if (head) {
      const multi = toolEntries().some((e) => e.targetId !== entry?.targetId) || isFleet();
      head.innerHTML = !tool
        ? ""
        : `${multi ? `<span class="tw-server-badge">${esc(entry.targetName)}</span>` : ""}<code>${esc(tool.name)}</code>${tool.description ? `<p>${esc(tool.description)}</p>` : (`<p>No description from the server.</p>`)}`;
    }
    if (!tool) {
      box.innerHTML = "";
      box.classList.remove("cols-1");
      if (metaEl) metaEl.textContent = "";
      return;
    }
    const schema = tool.inputSchema || {};
    const props = schema.properties || {};
    const required = schema.required || [];
    const keys = Object.keys(props);
    if (!keys.length) {
      box.classList.remove("cols-1");
      if (metaEl) metaEl.textContent = "No arguments";
      box.innerHTML = `<div class="tp-empty tp-wide">This tool takes no arguments. Press <b>Run tool</b> to call it.</div>`;
      return;
    }
    const reqCount = keys.filter((k) => required.includes(k)).length;
    if (metaEl) metaEl.textContent = `${reqCount} required · ${keys.length - reqCount} optional`;
    let wideCount = 0;
    box.innerHTML = keys.map((k) => {
      const p = props[k] || {};
      const type = p.type || "string";
      const req = required.includes(k);
      const desc = (p.description || "").slice(0, 160);
      const id = `tpa-${String(k).replace(/[^A-Za-z0-9_-]/g, "_")}`;
      const isJson = type === "object" || type === "array" || p.properties || p.items;
      const wide = isJson || desc.length > 80;
      if (wide) wideCount += 1;
      const label = `<label for="${esc(id)}"><span class="tp-arg-name">${esc(k)}</span>${req ? ' <b class="tp-req">required</b>' : '<span class="tp-opt">optional</span>'} <em>${esc(String(type))}</em></label>`;
      const meta = desc ? `<span class="tp-desc">${esc(desc)}</span>` : "";
      let input = "";
      if (Array.isArray(p.enum) && p.enum.length) {
        input = `<select id="${esc(id)}" data-arg="${esc(k)}" data-type="string"><option value="">— pick —</option>${p.enum.map((v) => `<option value="${esc(v)}"${String(v) === String(p.default) ? " selected" : ""}>${esc(v)}</option>`).join("")}</select>`;
      } else if (type === "boolean") {
        const def = p.default === true ? "true" : p.default === false ? "false" : "";
        input = `<select id="${esc(id)}" data-arg="${esc(k)}" data-type="boolean"><option value=""${def === "" ? " selected" : ""}>— not set —</option><option value="true"${def === "true" ? " selected" : ""}>true</option><option value="false"${def === "false" ? " selected" : ""}>false</option></select>`;
      } else if (isJson) {
        const dv = p.default !== undefined ? JSON.stringify(p.default, null, 2) : "";
        input = `<textarea id="${esc(id)}" data-arg="${esc(k)}" data-type="${esc(type)}" placeholder="JSON value">${esc(dv)}</textarea>`;
      } else if (type === "integer" || type === "number") {
        input = `<input id="${esc(id)}" type="number" data-arg="${esc(k)}" data-type="${esc(type)}" value="${p.default !== undefined ? esc(p.default) : ""}" placeholder="${req ? "number" : "optional"}">`;
      } else {
        const ph = (Array.isArray(p.examples) && p.examples.length) ? String(p.examples[0]) : (req ? "required text" : "optional text");
        input = `<input id="${esc(id)}" type="text" data-arg="${esc(k)}" data-type="string" value="${p.default !== undefined ? esc(p.default) : ""}" placeholder="${esc(ph)}">`;
      }
      return `<div class="tp-field${wide ? " tp-wide" : ""}">${label}${meta}${input}</div>`;
    }).join("");
    box.classList.toggle("cols-1", keys.length === 1 || wideCount === keys.length);
  }

  function collectToolArgs() {
    const out = {};
    const tool = currentTool();
    const required = (tool && tool.inputSchema && tool.inputSchema.required) || [];
    document.querySelectorAll("#toolArgs [data-arg]").forEach((el) => {
      const name = el.dataset.arg;
      const type = el.dataset.type;
      const raw = (el.value || "").trim();
      if (!raw) {
        if (required.includes(name)) throw new Error(`Fill the required parameter: ${name}.`);
        return;
      }
      if (type === "integer") {
        const n = Number(raw);
        if (!Number.isInteger(n)) throw new Error(`${name} must be a whole number.`);
        out[name] = n;
      } else if (type === "number") {
        const n = Number(raw);
        if (!Number.isFinite(n)) throw new Error(`${name} must be a number.`);
        out[name] = n;
      } else if (type === "boolean") {
        out[name] = raw === "true";
      } else if (type === "object" || type === "array") {
        try { out[name] = JSON.parse(raw); } catch (e) { throw new Error(`${name} must be valid JSON.`); }
      } else {
        out[name] = raw;
      }
    });
    return out;
  }

  function renderToolResult() {
    const box = $("toolResult");
    if (!box) return;
    const res = S.toolResult;
    if (!res) {
      box.innerHTML = `<div class="tw-empty">Run a tool to see its result here.</div>`;
      return;
    }
    const body = res.text || (res.structured ? JSON.stringify(res.structured, null, 2) : "") || "(empty result)";
    box.innerHTML = `<div class="tr-head">${res.serverName ? `<span class="tw-server-badge">${esc(res.serverName)}</span>` : ""}<span class="tr-tool">${esc(res.tool)}</span><span class="verdict ${res.ok ? "pass" : "fail"}">${res.ok ? "ok" : "error"}</span><span class="tr-ms">${res.ms || 0} ms</span></div>
      <div class="tr-row"><span class="tr-k">arguments</span><pre>${esc(JSON.stringify(res.args || {}, null, 2))}</pre></div>
      <div class="tr-row"><span class="tr-k">result</span><pre>${esc(String(body).slice(0, 4000))}</pre></div>`;
  }

  function renderToolTester() {
    const list = $("toolList");
    if (!list) return;
    const entries = toolEntries();
    const note = $("toolPanelNote");
    const runBtn = $("toolRunBtn");
    const fleet = isFleet();
    if (!entries.length) {
      const msg = fleet
        ? "No probed server has tools. Connect and probe an MCP server first."
        : "Connect and probe a server in the live view above. Then pick a tool here.";
      list.innerHTML = `<div class="tw-empty">${msg}</div>`;
      $("toolArgs").innerHTML = "";
      $("toolHead").innerHTML = "";
      $("toolPanelNote").textContent = S.targets.length ? "no tools" : "no server";
      if ($("twArgsMeta")) $("twArgsMeta").textContent = "";
      if (runBtn) runBtn.disabled = true;
      renderToolResult();
      return;
    }
    const current = entries.find((e) => e.targetId === S.toolTargetId && e.tool.name === S.toolName) || entries[0];
    S.toolName = current.tool.name;
    S.toolTargetId = current.targetId;
    const serversWithTools = new Set(entries.map((e) => e.targetId)).size;
    list.innerHTML = entries.map((e) => {
      const x = e.tool;
      const argCount = Object.keys((x.inputSchema || {}).properties || {}).length;
      const meta = argCount ? `${argCount} arg${argCount === 1 ? "" : "s"}` : "no args";
      const on = e.targetId === S.toolTargetId && x.name === S.toolName;
      const badge = serversWithTools > 1 ? `<span class="tw-tool-server">${esc(e.targetName)}</span>` : "";
      return `<button type="button" class="tw-tool${on ? " selected" : ""}" data-tool-pick="${esc(x.name)}" data-tool-target="${esc(e.targetId)}" role="option" aria-selected="${on}"><span class="tw-tool-top"><code>${esc(x.name)}</code><em class="tw-argcount${argCount ? "" : " none"}">${meta}</em></span>${badge}<span class="tw-tool-desc">${esc((x.description || "No description").slice(0, 90))}</span></button>`;
    }).join("");
    if (note) note.textContent = fleet ? `${entries.length} tools · ${serversWithTools} server${serversWithTools === 1 ? "" : "s"}` : `${entries.length} tool${entries.length === 1 ? "" : "s"}`;
    if (runBtn) runBtn.disabled = false;
    renderToolArgs();
    renderToolResult();
  }

  async function runToolNow() {
    const entry = currentToolEntry();
    if (!entry) { toast("Connect a server first.", 3000); return; }
    if (!S.toolName) { toast("Pick a tool first.", 3000); return; }
    let args;
    try { args = collectToolArgs(); } catch (e) { toast(e.message, 4000); return; }
    const btn = $("toolRunBtn");
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Calling…";
    try {
      const res = await api(`/api/targets/${entry.targetId}/tools/call`, { method: "POST", body: { name: S.toolName, args } });
      res.serverName = entry.targetName;
      S.toolResult = res;
      renderToolResult();
      if (!res.ok) toast(`${S.toolName} returned an error. See the result panel.`, 4000);
    } catch (e) {
      S.toolResult = { ok: false, tool: S.toolName, serverName: entry.targetName, args, ms: 0, text: e.message };
      renderToolResult();
      toast(e.message, 6000);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  /* ---------------------------------------------------------------- */
  /* Data loads                                                        */
  /* ---------------------------------------------------------------- */
  function pickSuite() {
    if (isFleet()) return S.suites.find((s) => s.scope === "fleet") || null;
    return S.suites.find((s) => s.scope !== "fleet" && (s.targetIds || [s.targetId]).includes(S.targetId)) || null;
  }

  async function loadSuites() {
    const data = await api("/api/suites");
    S.suites = data.suites || [];
    S.suite = pickSuite();
    if (S.suite && !S.suite.cases) S.suite.cases = [];
  }

  async function loadRunsForScope() {
    const data = await api("/api/eval/runs");
    const all = data.runs || [];
    if (isFleet()) {
      S.runs = all.filter((r) => r.scope === "fleet");
    } else {
      S.runs = all.filter((r) => r.scope !== "fleet" && ((r.targetIds || [r.targetId]).includes(S.targetId)));
    }
    S.report = S.runs[0] || null;
    S.selectedReportCase = S.report && S.report.cases && S.report.cases[0] ? S.report.cases[0].id : null;
  }

  async function selectTarget(tid, opts = {}) {
    if (!S.targets.some((t) => t.id === tid)) return;
    const changed = S.targetId !== tid || S.scope !== tid;
    S.targetId = tid;
    S.scope = tid;
    renderRing();
    renderLiveChrome();
    if (changed) {
      S.suite = null;
      S.suites = [];
      S.report = null;
      S.audit = null;
      S.auditScope = null;
      S.selectedAuditTool = null;
      S.toolName = null;
      S.toolTargetId = null;
      S.toolResult = null;
      await loadSuites();
      await loadRunsForScope();
      if (S.view === "audit" || opts.audit) await loadAudit(false);
    }
    renderAll();
    if (S.view === "audit") renderAudit();
  }

  async function selectScope(scope) {
    if (scope !== "fleet") { await selectTarget(scope); return; }
    if (!S.targets.length) return;
    const changed = S.scope !== "fleet";
    S.scope = "fleet";
    if (!S.targetId || !S.targets.some((t) => t.id === S.targetId)) S.targetId = S.targets[0].id;
    if (changed) {
      S.suite = null;
      S.suites = [];
      S.report = null;
      S.auditScope = null;
      S.toolName = null;
      S.toolTargetId = null;
      S.toolResult = null;
      await loadSuites();
      await loadRunsForScope();
    }
    renderAll();
  }

  async function ensureSuite() {
    if (S.suite) return S.suite;
    if (isFleet()) {
      const suite = await api("/api/suites", { method: "POST", body: { scope: "fleet", name: "Fleet suite" } });
      await loadSuites();
      S.suite = S.suites.find((s) => s.id === suite.id) || pickSuite() || S.suite;
      return S.suite;
    }
    const t = currentTarget();
    if (!t) throw new Error("Connect a server first.");
    const suite = await api("/api/suites", { method: "POST", body: { targetId: t.id, name: `${t.name} suite` } });
    await loadSuites();
    S.suite = S.suites.find((s) => s.id === suite.id) || pickSuite() || S.suite;
    return S.suite;
  }

  async function connectTarget() {
    const name = $("targetName").value.trim();
    const url = $("targetUrl").value.trim();
    const transport = $("targetTransport").value;
    if (!url) { toast("Enter the MCP server URL.", 3000); return; }
    const btn = $("connectBtn");
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = "Connecting…";
    S.probing = `Connecting to ${name || url} and listing tools, resources and prompts…`;
    renderLiveLoader();
    try {
      const target = await api("/api/targets", { method: "POST", body: { name, url, transport } });
      const probe = target.probe || {};
      if (!probe.ok) {
        toast(`Connected record saved, but the probe failed: ${probe.error || "unknown error"}`, 7000);
      } else {
        toast(`${target.name}: ${probe.toolCount} tools, ${probe.resourceCount} resources, ${probe.promptCount} prompts. Probe ok.`, 4200);
      }
      S.targets = (await api("/api/targets")).targets || [];
      $("targetName").value = "";
      $("targetUrl").value = "";
      await selectTarget(target.id, { audit: true });
    } catch (e) {
      toast(e.message, 6500);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
      S.probing = null;
      renderLiveLoader();
    }
  }

  function openRemoveModal() {
    if (!S.targets.length) { toast("No server connected.", 2500); return; }
    const modal = $("serverModal");
    const scrim = $("serverScrim");
    if (!modal || !scrim) return;
    modal.innerHTML = `<div class="cm-head">
        <div><span class="p-kicker">Remove server</span><h3>Which server do you want to remove?</h3></div>
        <button class="how-close" type="button" data-close-server aria-label="Close">✕</button>
      </div>
      <p class="rs-lead">Pick one server. Remove marks it inactive. Its suites, cases and eval runs stay saved. Connect the same URL again to restore them.</p>
      <div class="rs-list">
        ${S.targets.map((t) => {
          const ok = t.probe && t.probe.ok;
          return `<div class="rs-row${t.id === S.targetId ? " current" : ""}">
            <div class="rs-main"><b>${esc(t.name)}</b><span>${esc(t.url)} · ${t.transport === "sse" ? "SSE" : "Streamable HTTP"}${t.id === S.targetId ? " · selected in cockpit" : ""}</span></div>
            <span class="chip${ok ? " blue" : ""}">${ok ? `${t.probe.toolCount || 0} tools` : "offline"}</span>
            <button class="btn btn-small btn-ghost rs-remove" type="button" data-remove-target="${esc(t.id)}">Remove</button>
          </div>`;
        }).join("")}
      </div>
      <div class="cm-actions"><button class="btn btn-small btn-ghost" type="button" data-close-server>Cancel</button></div>`;
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    scrim.hidden = false;
  }

  function closeRemoveModal() {
    const modal = $("serverModal");
    const scrim = $("serverScrim");
    if (modal) {
      modal.classList.remove("open");
      modal.setAttribute("aria-hidden", "true");
    }
    if (scrim) scrim.hidden = true;
  }

  async function removeTarget(tid) {
    const t = S.targets.find((x) => x.id === tid) || currentTarget();
    if (!t) return;
    const ok = window.confirm(`Remove ${t.name}?\n\nIts suites and eval runs stay saved in the database. Connect the same URL again to get them back.`);
    if (!ok) return;
    try {
      const wasFleet = isFleet();
      const wasCurrent = S.targetId === t.id || S.scope === t.id;
      await api(`/api/targets/${t.id}`, { method: "DELETE" });
      S.targets = (await api("/api/targets")).targets || [];
      S.suite = null;
      S.suites = [];
      S.report = null;
      S.audit = null;
      S.auditScope = null;
      S.selectedAuditTool = null;
      S.toolName = null;
      S.toolTargetId = null;
      S.toolResult = null;
      closeRemoveModal();
      if (!S.targets.length) {
        S.targetId = null;
        S.scope = null;
        renderAll();
        if (S.view === "audit") renderAudit();
        if (S.view === "report") renderReport();
      } else {
        if (wasCurrent || !S.targets.some((x) => x.id === S.targetId)) S.targetId = S.targets[0].id;
        if (wasFleet) S.scope = "fleet";
        else if (!S.targets.some((x) => x.id === S.scope)) S.scope = S.targetId;
        if (S.scope !== "fleet") S.targetId = S.scope;
        await loadSuites();
        await loadRunsForScope();
        renderAll();
        if (S.view === "audit") await loadAudit(false);
        if (S.view === "report") renderReport();
      }
      toast(`${t.name} removed. Its evals stay saved. Connect the same URL again to restore them.`, 5200);
    } catch (e) {
      toast(e.message, 5000);
    }
  }

  async function probeAgain() {
    const scope = auditScopeValue();
    if (!scope) return;
    const btn = $("auditRefresh");
    btn.disabled = true;
    const name = scope === "all" ? `all ${S.targets.length} servers` : ((S.targets.find((t) => t.id === scope) || {}).name || "server");
    S.probing = `Probing ${name} again…`;
    renderLiveLoader();
    try {
      if (scope === "all") {
        await api("/api/audit", { method: "POST" });
      } else {
        await api(`/api/targets/${scope}/audit`, { method: "POST" });
      }
      S.targets = (await api("/api/targets")).targets || [];
      if (S.targetId && !S.targets.some((t) => t.id === S.targetId)) S.targetId = S.targets[0] ? S.targets[0].id : null;
      renderRing();
      renderLiveChrome();
      renderToolTester();
      await loadAudit(false);
      toast(scope === "all" ? "Probe finished. Audit refreshed for all servers." : "Probe finished. Audit refreshed.", 2800);
    } catch (e) {
      toast(e.message, 5000);
    } finally {
      btn.disabled = false;
      S.probing = null;
      renderLiveLoader();
    }
  }

  async function generateCases() {
    if (!scopeTargetIds().length) { toast("Connect a server first.", 3000); return; }
    const btn = $("generateBtn");
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = "Generating…";
    try {
      const suite = await ensureSuite();
      const r = rolesSafe();
      const gen = roles().generator;
      const res = await api(`/api/suites/${suite.id}/generate`, { method: "POST", body: { profile: gen.profile, model: gen.model, count: 5 } });
      void r;
      await loadSuites();
      S.suite = S.suites.find((s) => s.id === suite.id) || pickSuite() || S.suites[0];
      toast(`${(res.drafts || []).length} draft cases written by ${(res.drafts && res.drafts[0] && res.drafts[0].generatedBy) || "the generator"}. Review them before running.`, 5000);
      renderAll();
    } catch (e) {
      toast(e.message, 6500);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
      renderSuite();
    }
  }

  async function savePromptToSuite() {
    const prompt = $("promptInput").value.trim();
    if (!prompt) { toast("Write a prompt first.", 2500); return; }
    try {
      const suite = await ensureSuite();
      const c = await api(`/api/suites/${suite.id}/cases`, { method: "POST", body: { status: "draft", case: { kind: "single", prompt, title: prompt.slice(0, 70) } } });
      await loadSuites();
      S.suite = S.suites.find((s) => s.id === suite.id) || S.suite || pickSuite();
      renderAll();
      toast("Saved as a draft. Open it from the suite to review and accept it.", 4200);
      const fresh = (S.suite.cases || []).find((x) => x.id === c.id);
      if (fresh) caseModal(fresh);
    } catch (e) {
      toast(e.message, 5000);
    }
  }

  async function runPromptNow() {
    const prompt = $("promptInput").value.trim();
    if (!prompt) { toast("Write a prompt first.", 2500); return; }
    const ids = scopeTargetIds();
    if (!ids.length) { toast("Connect a server first.", 3000); return; }
    try {
      const r = roles();
      const res = await api("/api/eval/runs", { method: "POST", body: { targetId: ids[0], targetIds: ids, case: { kind: "single", prompt, title: prompt.slice(0, 60) }, roles: { host: r.host, judge: r.judge } } });
      attachRun(res.runId, `Starting prompt on ${scopeNames().join(" + ")}. DeepEval scores the calls with the judge model…`);
    } catch (e) {
      toast(e.message, 5000);
    }
  }

  async function runSuite() {
    const ids = scopeTargetIds();
    if (!ids.length || !S.suite) { toast("Connect a server and add reviewed cases first.", 3500); return; }
    const r = roles();
    try {
      const res = await api("/api/eval/runs", { method: "POST", body: { targetId: ids[0], targetIds: ids, suiteId: S.suite.id, roles: { host: r.host, judge: r.judge } } });
      attachRun(res.runId, `Running suite ${S.suite.name} on ${scopeNames().join(" + ")}…`);
    } catch (e) {
      toast(e.message, 5000);
    }
  }

  async function saveCase(accept) {
    const c = readCaseForm();
    if (c.kind === "single" && !c.prompt) { toast("Add a prompt.", 2500); return; }
    if (c.kind === "multi" && !c.turns.length) { toast("Add at least one user turn.", 2500); return; }
    if (!S.suite) return;
    const sid = S.suite.id;
    try {
      await api(`/api/suites/${sid}/cases/${c.id}`, { method: "PUT", body: { ...c, status: accept ? "ready" : "draft" } });
      await loadSuites();
      S.suite = S.suites.find((s) => s.id === sid) || pickSuite() || S.suites[0];
      caseModal(null);
      renderAll();
      toast(accept ? "Case accepted into the suite." : "Draft saved.", 2800);
    } catch (e) {
      toast(e.message, 5000);
    }
  }

  async function deleteCase() {
    const c = S.editCase;
    if (!c || !S.suite) return;
    const sid = S.suite.id;
    try {
      await api(`/api/suites/${sid}/cases/${c.id}`, { method: "DELETE" });
      await loadSuites();
      S.suite = S.suites.find((s) => s.id === sid) || pickSuite() || S.suites[0];
      caseModal(null);
      renderAll();
      toast("Case deleted.", 2200);
    } catch (e) {
      toast(e.message, 5000);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Views and wiring                                                  */
  /* ---------------------------------------------------------------- */
  function showView(name) {
    S.view = name;
    document.querySelectorAll(".view").forEach((v) => { v.hidden = v.id !== `view-${name}`; });
    document.querySelectorAll(".view-tab").forEach((tab) => {
      const on = tab.dataset.view === name;
      tab.classList.toggle("selected", on);
      tab.setAttribute("aria-selected", String(on));
    });
    if (window.location.hash !== `#${name}`) window.history.replaceState(null, "", `#${name}`);
    if (name === "cockpit") window.requestAnimationFrame(drawMap);
    if (name === "audit") { if (!S.audit) loadAudit(false); else renderAudit(); }
    if (name === "report") renderReport();
    if (name === "models") renderModelsPage();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function renderAll() {
    renderTopStats();
    renderSuite();
    renderLatestRun();
    renderRing();
    renderLiveChrome();
    renderToolTester();
    if (S.view === "report") renderReport();
    if (S.view === "audit" && S.audit) renderAudit();
    $("hubCases").textContent = String(S.suite ? (S.suite.cases || []).length : 0);
    $("hubScore").textContent = S.report && S.report.overall !== undefined ? Number(S.report.overall).toFixed(2) : "–";
  }

  function setHow(open) {
    const drawer = $("howDrawer");
    const scrim = $("howScrim");
    if (!drawer || !scrim) return;
    drawer.classList.toggle("open", open);
    drawer.setAttribute("aria-hidden", String(!open));
    scrim.hidden = !open;
  }

  document.addEventListener("click", (event) => {
    if (event.target.closest("[data-stop-run]")) { event.preventDefault(); stopRun(); return; }
    if (event.target.closest("#modelPill")) { event.preventDefault(); showView("models"); return; }
    if (event.target.closest("[data-open-how]")) { setHow(true); return; }
    if (event.target.closest("[data-close-how]") || event.target.id === "howScrim") { setHow(false); return; }
    if (event.target.closest("[data-close-case]") || event.target.id === "caseScrim") { caseModal(null); return; }
    if (event.target.closest("[data-close-server]") || event.target.id === "serverScrim") { closeRemoveModal(); return; }
    const removeSrv = event.target.closest("[data-remove-target]");
    if (removeSrv) { removeTarget(removeSrv.dataset.removeTarget); return; }
    if (event.target.closest("[data-case-save]")) { saveCase(false); return; }
    if (event.target.closest("[data-case-accept]")) { saveCase(true); return; }
    if (event.target.closest("[data-case-delete]")) { deleteCase(); return; }

    const viewTab = event.target.closest(".view-tab");
    if (viewTab) { showView(viewTab.dataset.view); return; }
    const go = event.target.closest("[data-goto]");
    if (go) { event.preventDefault(); showView(go.dataset.goto); return; }

    const auditScopeBtn = event.target.closest("[data-audit-scope]");
    if (auditScopeBtn) {
      const val = auditScopeBtn.dataset.auditScope;
      if (val && val !== auditScopeValue()) {
        S.auditScope = val;
        S.audit = null;
        S.selectedAuditTool = null;
        loadAudit(false);
      } else if (val && S.auditScope !== val) {
        S.auditScope = val;
        S.audit = null;
        S.selectedAuditTool = null;
        loadAudit(false);
      }
      return;
    }
    const scopeChip = event.target.closest("#suiteScope [data-scope]");
    if (scopeChip) { selectScope(scopeChip.dataset.scope); return; }
    const useFleet = event.target.closest("[data-use-fleet]");
    if (useFleet) { selectScope("fleet"); return; }
    const saveProf = event.target.closest("[data-save-profile]");
    if (saveProf) { saveProfile(saveProf.dataset.saveProfile, saveProf); return; }
    const delProv = event.target.closest("[data-remove-provider]");
    if (delProv) { removeProvider(delProv.dataset.removeProvider); return; }
    if (event.target.closest("#saveRolesBtn")) { saveRoles(false); return; }
    const refreshBtn = event.target.closest("#modelsRefreshBtn");
    if (refreshBtn) { refreshModelLists(refreshBtn); return; }
    const node = event.target.closest("#lcServers .lc-srv");
    if (node) { selectTarget(node.dataset.node); return; }
    const evEl = event.target.closest("#lcTicker [data-event]");
    if (evEl && S.live) {
      S.live.selectedCall = Number(evEl.dataset.event) || 0;
      renderTicker();
      return;
    }
    const caseEl = event.target.closest("#caseList [data-case-id]");
    if (caseEl && S.suite) {
      const c = (S.suite.cases || []).find((x) => x.id === caseEl.dataset.caseId);
      if (c) caseModal(c);
      return;
    }
    if (event.target.id === "reviewDraftBtn" || event.target.closest("#reviewDraftBtn")) {
      const id = $("reviewDraftBtn").dataset.caseId;
      const c = S.suite && (S.suite.cases || []).find((x) => x.id === id);
      if (c) caseModal(c);
      return;
    }
    const repRow = event.target.closest("#reportShell tr[data-report-case]");
    if (repRow) {
      S.selectedReportCase = repRow.dataset.reportCase;
      document.querySelectorAll("#reportShell tr[data-report-case]").forEach((r) => r.classList.toggle("selected", r === repRow));
      renderReportCase();
      return;
    }
    const auditRow = event.target.closest("#auditRows [data-tool]");
    if (auditRow) {
      S.selectedAuditTool = auditRow.dataset.tool;
      document.querySelectorAll("#auditRows [data-tool]").forEach((r) => {
        const on = r === auditRow;
        r.classList.toggle("selected", on);
        r.setAttribute("aria-selected", String(on));
      });
      renderAuditDetail();
      return;
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { setHow(false); caseModal(null); closeRemoveModal(); }
  });

  document.addEventListener("change", (event) => {
    const rp = event.target.closest("[data-role-profile]");
    if (rp) { onRoleChange(rp); return; }
    const rm = event.target.closest("[data-role-model]");
    if (rm) { onRoleChange(rm); return; }
    const imp = event.target.closest("[data-import-models]");
    if (imp && imp.files && imp.files[0]) {
      const pid = imp.dataset.importModels;
      const card = imp.closest("[data-profile-card]");
      const file = imp.files[0];
      file.text().then((text) => {
        const list = parseModelList(text);
        const ta = card && card.querySelector('[data-profile-field="extraModels"]');
        if (!list.length) { toast(`No model or deployment names found in ${file.name}.`, 4200); return; }
        if (ta) ta.value = list.join("\n");
        toast(`${list.length} name${list.length === 1 ? "" : "s"} read from ${file.name}. Press Save ${pid} to store them.`, 5000);
      }).catch(() => toast(`Could not read ${file.name}.`, 4000));
      imp.value = "";
    }
  });
  document.addEventListener("input", (event) => {
    const rf = event.target.closest("[data-role-filter]");
    if (rf) onRoleFilter(rf);
  });
  document.addEventListener("submit", (event) => {
    if (event.target && event.target.id === "addProviderForm") { event.preventDefault(); addProvider(); }
  });
  $("toolList").addEventListener("click", (event) => {
    const pick = event.target.closest("[data-tool-pick]");
    if (!pick) return;
    S.toolName = pick.dataset.toolPick || null;
    S.toolTargetId = pick.dataset.toolTarget || null;
    S.toolResult = null;
    document.querySelectorAll("#toolList [data-tool-pick]").forEach((el) => {
      const on = el === pick;
      el.classList.toggle("selected", on);
      el.setAttribute("aria-selected", String(on));
    });
    renderToolArgs();
    renderToolResult();
  });
  $("toolResetBtn").addEventListener("click", () => {
    S.toolResult = null;
    renderToolArgs();
    renderToolResult();
  });
  $("toolRunBtn").addEventListener("click", runToolNow);
  $("removeTargetBtn").addEventListener("click", openRemoveModal);
  $("removeTargetBtn2").addEventListener("click", openRemoveModal);
  $("connectBtn").addEventListener("click", connectTarget);
  $("targetUrl").addEventListener("keydown", (e) => { if (e.key === "Enter") connectTarget(); });
  $("generateBtn").addEventListener("click", generateCases);
  $("runBtn").addEventListener("click", runSuite);
  $("runPromptBtn").addEventListener("click", runPromptNow);
  $("savePromptBtn").addEventListener("click", savePromptToSuite);
  $("auditRefresh").addEventListener("click", probeAgain);

  function setBoot(text) {
    S.bootStage = text || "";
    const t = $("bootText");
    if (t && text) t.textContent = text;
    renderLiveLoader();
  }

  async function boot() {
    const chip = $("bootChip");
    const bar = $("bootBar");
    try {
      setBoot("Checking model profiles…");
      try {
        S.status = await api("/api/status");
      } catch (e) {
        toast(`Cannot reach the backend: ${e.message}`, 7000);
      }
      initRoles();
      updateModelLabels();
      setBoot("Loading saved servers…");
      try {
        S.targets = (await api("/api/targets")).targets || [];
      } catch (e) {
        S.targets = [];
        toast(`Could not load saved servers: ${e.message}`, 6000);
      }
      if (S.targets.length) {
        const withTools = S.targets.find((t) => t.probe && t.probe.ok) || S.targets[0];
        S.targetId = withTools.id;
        S.scope = withTools.id;
        setBoot(`Reading ${withTools.name} tools, suite and latest run…`);
        try {
          await loadSuites();
          await loadRunsForScope();
        } catch (e) {
          toast(`Could not load suites or runs: ${e.message}`, 6000);
        }
      }
      renderAll();
      const hash = (window.location.hash || "").slice(1);
      showView(["cockpit", "audit", "report", "models"].includes(hash) ? hash : "cockpit");
      if (hash === "how") setHow(true);
      if (S.view === "audit" && S.targetId) await loadAudit(false);
    } finally {
      S.bootStage = null;
      renderLiveLoader();
      if (chip) chip.hidden = true;
      if (bar) bar.classList.add("done");
    }
    // Load the large provider model lists in the background, after the cockpit is usable.
    S.modelsLoading = true;
    updateModelLabels();
    if (S.view === "models") renderModelsPage();
    loadModels(false)
      .catch(() => { /* loadModels keeps an empty list on failure */ })
      .finally(() => {
        S.modelsLoading = false;
        initRoles();
        renderModels();
        if (S.view === "models") renderModelsPage();
      });
  }

  boot();
})();
