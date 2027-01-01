(() => {
  "use strict";

  // Contrato del backend propio (plugin cpa-models-key):
  //   GET  /v0/management/plugins/cpa-models-key/catalog -> {groups:{nombre:[idModelo,...]},assignments:{scope:[nombre,...]},revision:"hash"}
  //   PUT  /v0/management/plugins/cpa-models-key/catalog  (mismo documento, incluida revision) -> mismo formato; 409 = conflicto de revision
  //   GET  /v0/management/plugins/cpa-models-key/models  -> {models:[id,...]}
  // Sin asignación para un scope: el catálogo no cambia. [] explícito: sin modelos.
  // Nunca se purgan asignaciones por ausencia en un listado: se conservan tal cual llegaron.
  const PATHS = {
    catalog: "/v0/management/plugins/cpa-models-key/catalog",
    models: "/v0/management/plugins/cpa-models-key/models",
    apiKeysV8: "/v8/management/config/access/api-keys",
    apiKeysV0: "/v0/management/api-keys"
  };

  const CPAMC_AUTH_KEY = "cli-proxy-auth";
  const CPAMC_KEY_NAMES_PREFIX = "api-key-names:v1:";
  const CPAMC_THEME_KEY = "cli-proxy-theme";
  const OBFUSCATION_PREFIX = "enc::v2::";
  const LEGACY_OBFUSCATION_PREFIX = "enc::v1::";
  const OBFUSCATION_SALT = "cli-proxy-api-webui::secure-storage";

  const icons = {
    search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg>',
    refresh: '<svg viewBox="0 0 24 24"><path d="M20 6v5h-5M4 18v-5h5"/><path d="M6.1 8.2A7 7 0 0 1 18.8 9M17.9 15.8A7 7 0 0 1 5.2 15"/></svg>',
    close: '<svg viewBox="0 0 24 24"><path d="m7 7 10 10M17 7 7 17"/></svg>',
    warning: '<svg viewBox="0 0 24 24"><path d="M12 3 2.8 19h18.4L12 3Z"/><path d="M12 9v4M12 16.5h.01"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="m5 12 4 4L19 6"/></svg>',
    chevronDown: '<svg viewBox="0 0 24 24"><path d="m7 10 5 5 5-5"/></svg>',
    spinner: '<svg class="spinner" viewBox="0 0 24 24"><path d="M21 12a9 9 0 0 1-9 9" opacity=".35"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v5M14 11v5"/></svg>'
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  const state = {
    token: "",
    sessionSource: "",
    sessionBusy: false,
    sessionView: null,
    busy: false,
    loaded: false,
    // Documento tal cual llegó del servidor (base para guardar y para detectar cambios).
    savedDoc: { groups: {}, assignments: {} },
    savedRevision: "",
    // Borrador editable: groups Map nombre->[ids], assignments Map scope->[nombres], extra = scopes no resueltos.
    draftGroups: new Map(),
    draftAssignments: new Map(),
    knownScopes: new Set(),   // scopes presentes en el listado de claves (resueltas)
    manualScopes: new Set(),  // scopes añadidos pegando una clave de cliente
    keys: [],                 // [{scope, name, mask}] resueltas y ordenadas
    models: [],
    routes: new Set(),
    modelsError: "",
    keysError: "",
    keysNotice: "",
    view: "group",            // "group" | "key" | "orphans"
    selectedGroup: "",
    selectedScope: "",
    groupQuery: "",
    keyQuery: "",
    openPickerFor: "",        // nombre de grupo cuyo selector está abierto
    pickerQuery: "",
    errorBanner: null,        // {message, kind: "conflict"|"load"|"save"|"error"}
    editingGroupName: "",     // nombre en curso de edición (para detectar renombrado)
    renamingFrom: ""
  };

  function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]));
  }

  function plural(count, one, many) { return Number(count) === 1 ? one : many; }

  function toast(message, kind = "") {
    const region = $("#toastRegion");
    const el = document.createElement("div");
    el.className = `toast${kind ? " " + kind : ""}`;
    el.innerHTML = `${kind === "error" ? icons.warning : icons.check}<span>${escapeHTML(message)}</span>`;
    region.appendChild(el);
    requestAnimationFrame(() => el.classList.remove("enter"));
    el.classList.add("enter");
    requestAnimationFrame(() => el.classList.remove("enter"));
    window.setTimeout(() => {
      el.classList.add("exit");
      window.setTimeout(() => el.remove(), 190);
    }, 3800);
  }

  function setHealth(kind, text) {
    const badge = $("#healthBadge");
    if (!badge) return;
    badge.innerHTML = `<span class="status-dot ${kind === "ok" ? "" : kind}"></span><span>${escapeHTML(text)}</span>`;
  }

  // --- Sesión CPAMC (misma lógica que la referencia MIT en cliproxyapi-plugins) ---
  function decodeStoredValue(raw) {
    const legacy = raw?.startsWith(LEGACY_OBFUSCATION_PREFIX);
    if (!raw || (!legacy && !raw.startsWith(OBFUSCATION_PREFIX))) return raw;
    const encoded = atob(raw.slice(legacy ? LEGACY_OBFUSCATION_PREFIX.length : OBFUSCATION_PREFIX.length));
    const encrypted = Uint8Array.from(encoded, (c) => c.charCodeAt(0));
    const key = new TextEncoder().encode(legacy
      ? `${OBFUSCATION_SALT}|${window.location.host}|${navigator.userAgent}`
      : `${OBFUSCATION_SALT}|${window.location.host}`);
    const decoded = new Uint8Array(encrypted.length);
    for (let i = 0; i < encrypted.length; i += 1) decoded[i] = encrypted[i] ^ key[i % key.length];
    return new TextDecoder().decode(decoded);
  }

  function readStoredValue(name) {
    try {
      const raw = localStorage.getItem(name);
      if (raw === null) return null;
      const decoded = decodeStoredValue(raw);
      try { return JSON.parse(decoded); } catch (_) { return decoded; }
    } catch (_) { return null; }
  }

  function readCPAMCManagementKey() {
    try {
      if (localStorage.getItem("isLoggedIn") !== "true") return "";
      const raw = localStorage.getItem(CPAMC_AUTH_KEY);
      if (!raw?.startsWith(OBFUSCATION_PREFIX)) return "";
      const persisted = JSON.parse(decodeStoredValue(raw));
      const current = persisted && typeof persisted === "object" ? persisted.state?.managementKey : "";
      return typeof current === "string" ? current.trim() : "";
    } catch (_) { return ""; }
  }

  function readCPAMCKeyNames() {
    const origin = window.location?.origin;
    const storedBase = readStoredValue(CPAMC_AUTH_KEY)?.state?.apiBase;
    let apiBase = origin;
    if (typeof storedBase === "string") {
      try { if (new URL(storedBase).origin === origin) apiBase = storedBase; } catch (_) { /* origen actual */ }
    }
    if (!apiBase) return null;
    const names = readStoredValue(CPAMC_KEY_NAMES_PREFIX + apiBase);
    if (!names || typeof names !== "object" || Array.isArray(names) || !Object.keys(names).length) return null;
    return { apiBase, names };
  }

  function resolveCPAMCTheme() {
    try {
      if (window.self !== window.top) {
        const parentTheme = window.parent.document.documentElement.getAttribute("data-theme");
        return parentTheme === "dark" || parentTheme === "white" ? parentTheme : "light";
      }
    } catch (_) { /* respaldo: almacenamiento del mismo origen */ }
    try {
      const persisted = JSON.parse(localStorage.getItem(CPAMC_THEME_KEY) || "null");
      const theme = persisted?.state?.theme;
      if (theme === "dark" || theme === "white" || theme === "light") return theme;
      if (theme === "auto") return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "white";
    } catch (_) { /* preferencia del sistema */ }
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "white";
  }

  function syncTheme() {
    const theme = resolveCPAMCTheme();
    if (theme === "light") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.dataset.theme = theme;
  }

  // --- SHA-256 (SubtleCrypto + respaldo en JS puro para orígenes HTTP no localhost) ---
  async function sha256Hex(value) {
    const bytes = new TextEncoder().encode(value);
    if (window.crypto?.subtle) {
      const digest = await window.crypto.subtle.digest("SHA-256", bytes);
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    }
    return sha256FallbackHex(bytes);
  }

  function sha256FallbackHex(bytes) {
    const constants = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ];
    const stateWords = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLength);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const bitLength = bytes.length * 8;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
    view.setUint32(paddedLength - 4, bitLength >>> 0, false);
    const words = new Uint32Array(64);
    const rotateRight = (word, count) => (word >>> count) | (word << (32 - count));

    for (let offset = 0; offset < paddedLength; offset += 64) {
      for (let index = 0; index < 16; index += 1) words[index] = view.getUint32(offset + index * 4, false);
      for (let index = 16; index < 64; index += 1) {
        const left = words[index - 15];
        const right = words[index - 2];
        const sigma0 = rotateRight(left, 7) ^ rotateRight(left, 18) ^ (left >>> 3);
        const sigma1 = rotateRight(right, 17) ^ rotateRight(right, 19) ^ (right >>> 10);
        words[index] = (words[index - 16] + sigma0 + words[index - 7] + sigma1) >>> 0;
      }
      let [a, b, c, d, e, f, g, h] = stateWords;
      for (let index = 0; index < 64; index += 1) {
        const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
        const choose = (e & f) ^ (~e & g);
        const temp1 = (h + sum1 + choose + constants[index] + words[index]) >>> 0;
        const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
        const majority = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (sum0 + majority) >>> 0;
        h = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
      }
      stateWords[0] = (stateWords[0] + a) >>> 0;
      stateWords[1] = (stateWords[1] + b) >>> 0;
      stateWords[2] = (stateWords[2] + c) >>> 0;
      stateWords[3] = (stateWords[3] + d) >>> 0;
      stateWords[4] = (stateWords[4] + e) >>> 0;
      stateWords[5] = (stateWords[5] + f) >>> 0;
      stateWords[6] = (stateWords[6] + g) >>> 0;
      stateWords[7] = (stateWords[7] + h) >>> 0;
    }
    return stateWords.map((word) => word.toString(16).padStart(8, "0")).join("");
  }

  // --- HTTP ---
  function extractErrorDetail(payload) {
    if (!payload || typeof payload !== "object") return "";
    if (typeof payload.error === "string" && payload.error) return payload.error;
    if (payload.error && typeof payload.error.message === "string" && payload.error.message) return payload.error.message;
    if (typeof payload.message === "string" && payload.message) return payload.message;
    return "";
  }

  async function api(path, options = {}) {
    const method = String(options.method || "GET").toUpperCase();
    const timeout = options.timeout || (method === "GET" ? 12000 : 20000);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(path, {
        ...options,
        method,
        signal: controller.signal,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${state.token}`,
          ...(options.body ? { "Content-Type": "application/json" } : {}),
          ...(options.headers || {})
        },
        cache: "no-store"
      });
      let payload = null;
      try { payload = await response.json(); } catch (_) { payload = null; }
      if (!response.ok) {
        const detail = extractErrorDetail(payload);
        let message;
        if (response.status === 401) message = "La clave de administración no es válida o ha caducado. Vuelve a conectarte.";
        else if (response.status === 403) message = "El servidor denegó el acceso (403). Revisa los permisos de la clave de administración.";
        else if (response.status === 404) message = detail ? `No encontrado (404): ${detail}` : "No encontrado (404). Es posible que el servidor no tenga esta ruta.";
        else if (response.status === 409) message = detail ? `Conflicto (409): ${detail}` : "Conflicto (409): el catálogo cambió en el servidor. Recarga el documento guardado antes de seguir editando.";
        else if (response.status >= 500) message = detail ? `Error del servidor (${response.status}): ${detail}` : `Error del servidor (${response.status}). Inténtalo de nuevo.`;
        else message = detail || `Error HTTP ${response.status}.`;
        const error = new Error(message);
        error.status = response.status;
        throw error;
      }
      return payload;
    } catch (error) {
      if (error && error.name === "AbortError") {
        const timeoutError = new Error(method === "GET"
          ? "La lectura tardó demasiado (tiempo de espera agotado). Comprueba la conexión y reintenta."
          : "El guardado tardó demasiado (tiempo de espera agotado). Puede que sí se haya guardado: recarga para comprobarlo.");
        timeoutError.code = "timeout";
        throw timeoutError;
      }
      if (error instanceof TypeError) {
        const netError = new Error("No se pudo contactar con el servidor. Comprueba que CPA está en marcha y que las rutas de gestión responden.");
        netError.cause = error;
        throw netError;
      }
      throw error;
    } finally {
      window.clearTimeout(timer);
    }
  }

  // --- Normalización del documento del catálogo ---
  function normalizeCatalog(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("El servidor devolvió un catálogo con un formato no reconocido.");
    const groupsRaw = raw.groups && typeof raw.groups === "object" && !Array.isArray(raw.groups) ? raw.groups : {};
    const assignmentsRaw = raw.assignments && typeof raw.assignments === "object" && !Array.isArray(raw.assignments) ? raw.assignments : {};
    const groups = Object.create(null);
    for (const [name, ids] of Object.entries(groupsRaw)) {
      if (!Array.isArray(ids)) throw new Error(`El grupo «${name}» no es una lista de modelos.`);
      const clean = [...new Set(ids.map((id) => String(id).trim()).filter(Boolean))];
      groups[String(name)] = clean;
    }
    const assignments = {};
    for (const [scope, names] of Object.entries(assignmentsRaw)) {
      if (!Array.isArray(names)) throw new Error(`La asignación del alcance ${scope} no es una lista de grupos.`);
      const key = String(scope).trim().toLowerCase();
      assignments[key] = [...new Set(names.map((n) => String(n).trim()).filter(Boolean))];
    }
    const revision = typeof raw.revision === "string" ? raw.revision : "";
    return { groups, assignments, revision };
  }

  function docToDraft(doc) {
    const groups = new Map(Object.entries(doc.groups || {}).map(([k, v]) => [k, [...v]]));
    const assignments = new Map(Object.entries(doc.assignments || {}).map(([k, v]) => [k, [...v]]));
    return { groups, assignments };
  }

  function draftToDoc(groups, assignments, revision) {
    const g = Object.create(null);
    for (const name of [...groups.keys()].sort((a, b) => a.localeCompare(b))) g[name] = [...groups.get(name)].sort((a, b) => a.localeCompare(b));
    const a = {};
    for (const scope of [...assignments.keys()].sort((x, y) => x.localeCompare(y))) a[scope] = [...assignments.get(scope)];
    return { groups: g, assignments: a, revision: revision || "" };
  }

  function canonical(doc) {
    return JSON.stringify(draftToDoc(
      new Map(Object.entries(doc.groups || {})),
      new Map(Object.entries(doc.assignments || {})),
      doc.revision || ""
    ));
  }

  function currentDoc() {
    return draftToDoc(state.draftGroups, state.draftAssignments, state.savedRevision);
  }

  function isDirty() {
    if (!state.loaded) return false;
    return canonical(currentDoc()) !== canonical({ ...state.savedDoc, revision: state.savedRevision });
  }

  // --- Claves de cliente v8 (con respaldo v0 solo ante 404) ---
  // Forma real verificada en repos/CLIProxyAPI (config_v8.go + config_v8.go alias api-keys->access.api-keys):
  //   GET /v8/management/config/access/api-keys devuelve el valor del nodo, es decir, un array JSON de strings
  //   directamente: ["client-key", ...] (sin envoltura {"api-keys":[...]}). Si access.api-keys no existe, 404 {error:"not_found"}.
  //   El antiguo GET /v0/management/api-keys devuelve {"api-keys":[...strings]}.
  // Esta función acepta las tres formas defensivamente, pero intenta primero v8 puro.
  function extractKeyValues(payload) {
    if (Array.isArray(payload)) return payload;
    if (payload && Array.isArray(payload["api-keys"])) return payload["api-keys"];
    if (payload && Array.isArray(payload.apiKeys)) return payload.apiKeys;
    if (payload && Array.isArray(payload.access?.["api-keys"])) return payload.access["api-keys"];
    if (payload && payload["api-keys"] === null) return [];
    return null;
  }

  function maskKey(value) {
    const key = String(value || "");
    if (key.length < 8) return "••••••";
    if (key.length < 16) return `${key.slice(0, 2)}••••••${key.slice(-2)}`;
    const prefix = /^[A-Za-z]{2,4}-/.exec(key)?.[0] || "";
    const visible = key.length < 24 ? 3 : 4;
    return `${key.slice(0, prefix.length + visible)}••••••${key.slice(-visible)}`;
  }

  function shortFingerprint(scope) { return `${scope.slice(0, 10)}…${scope.slice(-6)}`; }

  function keyLabel(index, name = "") { return name || `Clave CPA ${String(index + 1).padStart(2, "0")}`; }

  async function fetchClientKeys() {
    let payload;
    try {
      payload = await api(PATHS.apiKeysV8, { method: "GET" });
    } catch (error) {
      if (error.status === 404) {
        payload = await api(PATHS.apiKeysV0, { method: "GET" });
      } else {
        throw error;
      }
    }
    const values = extractKeyValues(payload);
    if (!values) throw new Error("La respuesta de claves no tuvo un formato reconocido ni en v8 ni en v0. No se pudo listar ninguna clave.");
    if (values.some((v) => typeof v !== "string" || !v.trim())) {
      // Entradas no válidas: se ignoran de forma visible, nunca se inventan.
      state.keysNotice = "El listado incluyó entradas vacías o no válidas; se omitieron.";
    }
    const clean = values.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim());
    const cpamc = readCPAMCKeyNames();
    const scopes = await Promise.all(clean.map((v) => sha256Hex(`cli-proxy-api:caller-scope:v1\0${v}`)));
    const names = cpamc
      ? await Promise.all(clean.map(async (v) => {
        const fingerprint = await sha256Hex(JSON.stringify(["api-key-name", cpamc.apiBase, v]));
        const name = cpamc.names[fingerprint];
        return typeof name === "string" ? name.trim() : "";
      }))
      : clean.map(() => "");
    const seen = new Map();
    clean.forEach((value, i) => {
      const scope = scopes[i];
      if (!seen.has(scope)) seen.set(scope, { scope, mask: maskKey(value), name: names[i] || "", manual: false });
    });
    // Las claves en claro nunca se conservan: clean/scopes ya no se usan tras construir el mapa.
    return [...seen.values()];
  }

  async function fetchModels() {
    const payload = await api(PATHS.models, { method: "GET" });
    if (!payload || !Array.isArray(payload.models)) throw new Error("El catálogo de modelos del servidor no tuvo el formato esperado {models:[...]}.");
    const models = [...new Set(payload.models.map((m) => String(m).trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    return { models, routes: new Set(payload.routes), error: models.length ? "" : "El servidor no devolvió ningún modelo disponible. Puedes seguir editando grupos con los modelos ya guardados, pero no añadir nuevos hasta que haya modelos." };
  }

  // --- Carga remota ---
  async function fetchCatalog() {
    const payload = await api(PATHS.catalog, { method: "GET" });
    return normalizeCatalog(payload);
  }

  async function loadAll() {
    const [catalogResult, modelsResult, keysResult] = await Promise.allSettled([
      fetchCatalog(),
      fetchModels(),
      fetchClientKeys()
    ]);
    if (catalogResult.status === "rejected") throw catalogResult.reason;
    const doc = catalogResult.value;
    state.savedDoc = { groups: doc.groups, assignments: doc.assignments };
    state.savedRevision = doc.revision || "";
    const draft = docToDraft(doc);
    state.draftGroups = draft.groups;
    state.draftAssignments = draft.assignments;

    if (modelsResult.status === "fulfilled") {
      state.models = modelsResult.value.models;
      state.routes = modelsResult.value.routes;
      state.modelsError = modelsResult.value.error || "";
    } else {
      state.models = [];
      state.routes.clear();
      state.modelsError = `No se pudo cargar la lista de modelos: ${(modelsResult.reason && modelsResult.reason.message) || modelsResult.reason}`;
    }

    state.keys = [];
    state.knownScopes = new Set();
    state.keysError = "";
    const noticeParts = [];
    if (keysResult.status === "fulfilled") {
      state.keys = keysResult.value;
      for (const k of state.keys) state.knownScopes.add(k.scope);
      if (state.keysNotice) { noticeParts.push(state.keysNotice); state.keysNotice = ""; }
    } else {
      state.keysError = `No se pudo cargar el listado de claves: ${(keysResult.reason && keysResult.reason.message) || keysResult.reason}`;
    }
    // Conservar scopes manuales ya añadidos en esta sesión (solo su hash, sin la clave).
    for (const scope of state.manualScopes) {
      if (!state.knownScopes.has(scope) && !state.keys.some((k) => k.scope === scope)) {
        state.keys.push({ scope, mask: shortFingerprint(scope), name: "", manual: true });
      }
    }
    state.keys.sort((a, b) => (a.name || a.mask).localeCompare(b.name || b.mask) || a.scope.localeCompare(b.scope));

    state.loaded = true;
    // Selección inicial: primer grupo si existe; si no, primera clave; si no, vista de resumen.
    if (state.draftGroups.size) state.selectedGroup = [...state.draftGroups.keys()].sort((a, b) => a.localeCompare(b))[0];
    else state.selectedGroup = "";
    if (!state.selectedGroup && state.keys.length) state.view = "key";
    if (state.selectedScope && !state.knownScopes.has(state.selectedScope) && !state.keys.some((k) => k.scope === state.selectedScope)) state.selectedScope = "";
    if (!state.selectedScope && state.keys.length) state.selectedScope = state.keys[0].scope;
    state.openPickerFor = "";
    state.pickerQuery = "";
    state.errorBanner = null;
    updateRevisionInfo();
  }

  function updateRevisionInfo() {
    const el = $("#revisionInfo");
    if (!el) return;
    el.textContent = state.savedRevision ? `Revisión ${state.savedRevision.slice(0, 12)}…` : "Sin revisión del servidor";
    el.title = state.savedRevision || "";
  }

  // --- Cálculos de vista previa ---
  function visibleModelsForScope(scope, assignmentsMap = state.draftAssignments, groupsMap = state.draftGroups) {
    const names = assignmentsMap.get(scope);
    if (!names) return null; // sin asignación: catálogo sin cambios
    const seen = new Set();
    const out = [];
    for (const name of names) {
      const ids = groupsMap.get(name) || [];
      for (const id of ids) if (!seen.has(id)) { seen.add(id); out.push(id); }
    }
    return out.sort((a, b) => a.localeCompare(b));
  }

  function unknownScopes() {
    const out = [];
    for (const scope of state.draftAssignments.keys()) {
      if (!state.knownScopes.has(scope) && !state.keys.some((k) => k.scope === scope)) out.push(scope);
    }
    return out.sort();
  }

  function groupsUsing(name) {
    let count = 0;
    for (const names of state.draftAssignments.values()) if (names.includes(name)) count += 1;
    return count;
  }

  // --- Renderizado ---
  function renderAll() {
    renderSidebar();
    renderEditor();
    renderSaveBar();
  }

  function renderSidebar() {
    if (state.view !== "orphans") {
      const groups = state.view === "group";
      $("#tabGroupsButton").setAttribute("aria-selected", String(groups));
      $("#tabKeysButton").setAttribute("aria-selected", String(!groups));
      $("#groupsPanel").hidden = !groups;
      $("#keysPanel").hidden = groups;
    }
    const orphansBtn = $("#orphansButton");
    if (orphansBtn) {
      const n = unknownScopes().length;
      orphansBtn.hidden = n === 0;
      orphansBtn.textContent = `Asignaciones sin clave visible (${n})`;
      orphansBtn.setAttribute("aria-pressed", state.view === "orphans" ? "true" : "false");
    }
    // Grupos
    const groupList = $("#groupList");
    const names = [...state.draftGroups.keys()].sort((a, b) => a.localeCompare(b));
    $("#groupsEmpty").hidden = names.length > 0;
    groupList.innerHTML = names.map((name) => {
      const ids = state.draftGroups.get(name) || [];
      const uses = groupsUsing(name);
      const current = state.view === "group" && state.selectedGroup === name;
      return `<button class="side-item" type="button" data-select-group="${escapeHTML(name)}" aria-current="${current ? "true" : "false"}" title="${escapeHTML(name)}">
        <span class="side-item-title">${escapeHTML(name)}</span>
        <span class="side-item-sub">${ids.length} ${plural(ids.length, "modelo", "modelos")}${uses ? ` · en ${uses} ${plural(uses, "asignación", "asignaciones")}` : " · sin asignar"}</span>
      </button>`;
    }).join("");

    // Claves
    const q = state.keyQuery.trim().toLowerCase();
    let visibleKeys = state.keys;
    if (q) {
      visibleKeys = state.keys.filter((k, idx) => {
        const label = keyLabel(idx, k.name).toLowerCase();
        return label.includes(q) || k.mask.toLowerCase().includes(q) || k.scope.toLowerCase().includes(q) || shortFingerprint(k.scope).toLowerCase().includes(q);
      });
    }
    const keyList = $("#keyList");
    keyList.innerHTML = visibleKeys.map((k) => {
      const idx = state.keys.indexOf(k);
      const assigned = state.draftAssignments.get(k.scope);
      const current = state.view === "key" && state.selectedScope === k.scope;
      const sub = !assigned ? "Sin asignación · catálogo completo" : assigned.length === 0 ? "Vacía explícita · sin modelos" : `${assigned.length} ${plural(assigned.length, "grupo", "grupos")}`;
      return `<button class="side-item" type="button" data-select-key="${escapeHTML(k.scope)}" aria-current="${current ? "true" : "false"}" title="SHA-256 ${escapeHTML(k.scope)}">
        <span class="side-item-title">${escapeHTML(keyLabel(idx, k.name))}${k.manual ? ' <span class="muted">(manual)</span>' : ""}</span>
        <span class="side-item-sub mono">${escapeHTML(k.mask)} · ${escapeHTML(sub)}</span>
      </button>`;
    }).join("");
    $("#keysEmpty").hidden = visibleKeys.length > 0;
    const notice = state.keysError || state.keysNotice || "";
    const noticeEl = $("#keysNotice");
    noticeEl.textContent = notice;
    noticeEl.hidden = !notice;
  }

  function renderSaveBar() {
    const dirty = isDirty();
    const bar = $("#saveBar");
    bar.dataset.visible = dirty ? "true" : "false";
    $("#saveBarText").textContent = dirty ? "Hay cambios sin guardar" : "";
    $("#saveButton").disabled = !dirty || state.busy;
    $("#discardButton").disabled = !dirty || state.busy;
  }

  function renderErrorBanner() {
    const banner = $("#errorBanner");
    const cfg = state.errorBanner;
    banner.hidden = !cfg;
    if (!cfg) return;
    $("#errorBannerText").textContent = cfg.message;
    $("#errorBannerReload").hidden = cfg.kind !== "conflict";
    $("#errorBannerRetry").hidden = cfg.kind !== "load";
    $("#errorBannerClose").innerHTML = icons.close;
  }

  function pickerHTML(groupName) {
    const current = new Set(state.draftGroups.get(groupName) || []);
    const q = state.pickerQuery.trim().toLowerCase();
    const all = state.models;
    const filtered = q ? all.filter((id) => id.toLowerCase().includes(q)) : all;
    let listHtml;
    if (!all.length) {
      listHtml = `<div class="picker-empty">${escapeHTML(state.modelsError || "No hay modelos disponibles.")}</div>`;
    } else if (!filtered.length) {
      listHtml = `<div class="picker-empty">Ningún modelo coincide con «${escapeHTML(state.pickerQuery)}».</div>`;
    } else {
      listHtml = filtered.map((id) => {
        const checked = current.has(id);
        return `<button class="model-row" type="button" role="checkbox" aria-checked="${checked ? "true" : "false"}" data-toggle-model="${escapeHTML(id)}" data-group="${escapeHTML(groupName)}">
          <span class="model-check">${icons.check}</span>
          <span class="model-id">${escapeHTML(id)}</span>
          ${state.routes.has(id) ? '<span class="model-in-group">Model Router</span>' : ""}
          ${checked ? '<span class="model-in-group">en el grupo</span>' : ""}
        </button>`;
      }).join("");
    }
    return `<div class="picker" data-picker-for="${escapeHTML(groupName)}">
      <div class="picker-search">
        <input type="search" data-picker-search value="${escapeHTML(state.pickerQuery)}" placeholder="Buscar modelo…" autocomplete="off" aria-label="Buscar modelo en el selector">
        <button class="button secondary compact" type="button" data-picker-close="${escapeHTML(groupName)}">Cerrar</button>
      </div>
      <div class="picker-list" role="group" aria-label="Modelos disponibles">${listHtml}</div>
    </div>`;
  }

  function groupEditorHTML(name) {
    const ids = state.draftGroups.get(name) || [];
    const uses = groupsUsing(name);
    const isOpen = state.openPickerFor === name;
    const chips = ids.length
      ? `<div class="preview-list">${ids.map((id) => `<span class="chip"><span title="${escapeHTML(id)}">${escapeHTML(id)}</span><button class="chip-remove" type="button" data-remove-model="${escapeHTML(id)}" data-group="${escapeHTML(name)}" aria-label="Quitar ${escapeHTML(id)} del grupo">${icons.close}</button></span>`).join("")}</div>`
      : `<p class="preview-empty">Este grupo está vacío: se guardará como <span class="mono">[]</span> y no aportará modelos a ninguna clave.</p>`;
    return `
      <div class="editor-head">
        <div class="editor-head-text">
          <h2>${escapeHTML(name)}</h2>
          <p>Grupo reutilizable. Los cambios solo afectan a la visibilidad de las claves que lo tengan asignado; no bloquean la inferencia.</p>
        </div>
        <div class="editor-actions">
          <button class="button secondary" type="button" data-duplicate-group="${escapeHTML(name)}">Duplicar</button>
          <button class="button danger" type="button" data-delete-group="${escapeHTML(name)}" ${uses ? `title="Se usa en ${uses} ${plural(uses, "asignación", "asignaciones")}"` : ""}>Eliminar grupo</button>
        </div>
      </div>

      <section class="card" aria-label="Nombre del grupo">
        <h3>Nombre</h3>
        <div class="field">
          <label for="groupNameInput">Nombre del grupo</label>
          <input id="groupNameInput" type="text" value="${escapeHTML(name)}" data-group-name-input="${escapeHTML(name)}" autocomplete="off" spellcheck="false">
          <p class="field-hint">Renombrar actualiza también las asignaciones que usen este grupo. El nombre no puede estar vacío ni repetirse.</p>
          <p class="field-error" id="groupNameError" role="alert" hidden></p>
        </div>
      </section>

      <section class="card" aria-label="Modelos del grupo">
        <h3>Modelos (${ids.length})</h3>
        <p class="card-sub">El orden guardado es alfabético; la selección es exacta por identificador de modelo.</p>
        ${chips}
        ${state.modelsError ? `<p class="field-error" role="alert">${escapeHTML(state.modelsError)}</p>` : ""}
        <button class="model-trigger button secondary" type="button" data-open-picker="${escapeHTML(name)}" aria-expanded="${isOpen ? "true" : "false"}">${isOpen ? "Cerrar el selector" : "Añadir o quitar modelos"} ${icons.chevronDown}</button>
        ${isOpen ? pickerHTML(name) : ""}
        <p class="card-sub">Usado por <strong>${uses}</strong> ${plural(uses, "asignación", "asignaciones")}.
          ${uses ? "Al eliminarlo se quitará de esas asignaciones (sin purgar nada más)." : "Todavía no lo usa ninguna clave."}</p>
      </section>

      <section class="preview-box" aria-label="Vista previa de uso">
        <h3>Vista previa: claves que usan este grupo</h3>
        ${previewForGroup(name)}
      </section>`;
  }

  function previewForGroup(name) {
    const scopes = [];
    for (const [scope, names] of state.draftAssignments.entries()) if (names.includes(name)) scopes.push(scope);
    if (!scopes.length) return `<p class="preview-empty">Ninguna clave usa este grupo todavía. Asígnelo desde la pestaña «Claves».</p>`;
    const rows = scopes.sort().map((scope) => {
      const key = state.keys.find((k) => k.scope === scope);
      const idx = key ? state.keys.indexOf(key) : -1;
      const label = key ? keyLabel(idx, key.name) : shortFingerprint(scope);
      const visible = visibleModelsForScope(scope) || [];
      return `<p class="preview-empty"><strong>${escapeHTML(label)}</strong> <span class="mono muted">${escapeHTML(shortFingerprint(scope))}</span> — vería ${visible.length} ${plural(visible.length, "modelo", "modelos")}: ${visible.length ? `<span class="mono">${escapeHTML(visible.join(", "))}</span>` : "<span class='mono'>[]</span>"}</p>`;
    }).join("");
    return rows;
  }

  function keyEditorHTML(scope) {
    const key = state.keys.find((k) => k.scope === scope);
    const idx = key ? state.keys.indexOf(key) : -1;
    const label = key ? keyLabel(idx, key.name) : shortFingerprint(scope);
    const assigned = state.draftAssignments.get(scope);
    const hasAssignment = assigned !== undefined;
    const visible = visibleModelsForScope(scope);
    const groupNames = [...state.draftGroups.keys()].sort((a, b) => a.localeCompare(b));

    let previewHtml;
    if (!hasAssignment) {
      previewHtml = `<p class="preview-empty"><strong>Sin asignación:</strong> el catálogo de esta clave <strong>no cambia</strong> (ve todo lo que el servidor ofrece). Para limitar lo visible, asigna al menos un grupo o marca la opción vacía explícita.</p>`;
    } else if (!visible.length) {
      previewHtml = `<p class="preview-empty"><strong>Vacía explícita <span class="mono">[]</span>:</strong> esta clave no vería ningún modelo. Es una elección deliberada, no un error.</p>`;
    } else {
      previewHtml = `<p class="preview-count">${visible.length} ${plural(visible.length, "modelo distinto", "modelos distintos")} (unión exacta de los grupos asignados):</p>
        <div class="preview-list">${visible.map((id) => `<span class="chip"><span>${escapeHTML(id)}</span></span>`).join("")}</div>`;
    }

    const assignRows = groupNames.length
      ? groupNames.map((name) => {
        const checked = hasAssignment && assigned.includes(name);
        const count = (state.draftGroups.get(name) || []).length;
        return `<label class="assign-row">
          <input type="checkbox" data-assign-group="${escapeHTML(name)}" data-scope="${escapeHTML(scope)}" ${checked ? "checked" : ""}>
          <span><span class="assign-row-name">${escapeHTML(name)}</span><br><span class="assign-row-sub">${count} ${plural(count, "modelo", "modelos")}</span></span>
          <span class="spacer"></span>
          <button class="text-button" type="button" data-goto-group="${escapeHTML(name)}">Ver grupo</button>
        </label>`;
      }).join("")
      : `<p class="preview-empty">No hay grupos todavía. Crea uno desde la pestaña «Grupos» y vuelve aquí para asignarlo.</p>`;

    return `
      <div class="editor-head">
        <div class="editor-head-text">
          <h2>${escapeHTML(label)}${key && key.manual ? ' <span class="muted">(manual)</span>' : ""}</h2>
          <p>Alcance <span class="mono" title="${escapeHTML(scope)}">SHA-256 ${escapeHTML(shortFingerprint(scope))}</span>${key ? ` · <span class="mono">${escapeHTML(key.mask)}</span>` : ""}</p>
          <p class="muted">Este catálogo solo afecta a lo visible para esta clave; no bloquea la inferencia.</p>
        </div>
      </div>

      <section class="card" aria-label="Asignación de grupos a la clave">
        <h3>Grupos asignados</h3>
        <p class="card-sub">Si no marcas ningún grupo, la clave queda <strong>sin asignación</strong> y su catálogo no cambia. Para que vea cero modelos, usa el botón «Vacía explícita».</p>
        <div class="assign-list">${assignRows}</div>
        <div class="inline-actions">
          <button class="button secondary compact" type="button" data-clear-assignment="${escapeHTML(scope)}" ${hasAssignment ? "" : "disabled"}>Quitar asignación (sin cambios)</button>
          <button class="button secondary compact" type="button" data-empty-explicit="${escapeHTML(scope)}">Vacía explícita ([] sin modelos)</button>
        </div>
        <p class="field-hint">Estado actual: ${!hasAssignment ? "<strong>sin asignación</strong>" : assigned.length === 0 ? "<strong>vacía explícita []</strong>" : `<strong>${assigned.length} ${plural(assigned.length, "grupo", "grupos")}</strong>`}.</p>
      </section>

      <section class="preview-box" aria-label="Vista previa de modelos visibles">
        <h3>Vista previa de modelos visibles</h3>
        ${previewHtml}
      </section>

      ${key && key.manual && state.knownScopes.has(scope) ? "" : key && key.manual ? `<section class="card"><p class="card-sub">Esta clave se añadió manualmente en esta sesión. Solo su alcance (hash) se guarda en el servidor, nunca la clave en sí.</p></section>` : ""}`;
  }

  function orphanEditorHTML() {
    const scopes = unknownScopes();
    const rows = scopes.map((scope) => {
      const names = state.draftAssignments.get(scope) || [];
      const visible = visibleModelsForScope(scope) || [];
      return `<div class="card orphan-row">
        <div class="flex-content">
          <p><strong>Alcance no resuelto</strong> <span class="mono muted">${escapeHTML(shortFingerprint(scope))}</span></p>
          <p class="orphan-scope mono muted" title="${escapeHTML(scope)}">${escapeHTML(scope)}</p>
          <p class="card-sub">${names.length} ${plural(names.length, "grupo", "grupos")} asignados${names.length ? `: ${escapeHTML(names.join(", "))}` : ""} · vería ${visible.length} ${plural(visible.length, "modelo", "modelos")}</p>
        </div>
        <button class="button secondary compact" type="button" data-goto-scope-group="${escapeHTML(scope)}">Ver primer grupo</button>
        <button class="button danger compact" type="button" data-remove-orphan="${escapeHTML(scope)}">Quitar asignación</button>
      </div>`;
    }).join("");
    return `
      <div class="editor-head"><div class="editor-head-text">
        <h2>Asignaciones sin clave visible</h2>
        <p>Estas asignaciones existen en el servidor pero su clave no apareció en el listado (o el listado falló). <strong>Nunca se purgan por ausencia:</strong> se conservan tal cual, salvo que las quites a mano aquí.</p>
      </div></div>
      ${state.keysError ? `<p class="field-error" role="alert">${escapeHTML(state.keysError)}</p>` : ""}
      ${rows}`;
  }

  function emptyEditorHTML() {
    const hasOrphans = unknownScopes().length > 0;
    if (hasOrphans) return orphanEditorHTML();
    return `
      <div class="editor-head"><div class="editor-head-text">
        <h2>Empezar</h2>
        <p>Crea un grupo reutilizable con sus modelos y asígnalo a las claves que deben ver solo ese catálogo. Sin asignación, una clave ve todo el catálogo del servidor.</p>
      </div></div>
      <section class="card">
        <h3>Crear el primer grupo</h3>
        <p class="card-sub">Un grupo es una lista exacta de identificadores de modelo. Podrás reutilizarlo en varias claves.</p>
        <button class="button primary" type="button" data-new-group="1">+ Nuevo grupo</button>
      </section>`;
  }

  function renderEditor() {
    renderErrorBanner();
    const editor = $("#editor");
    if (!state.loaded) {
      editor.innerHTML = `<div class="loading-box">${icons.spinner}<p>Cargando catálogo, modelos y claves…</p></div>`;
      return;
    }
    if (state.view === "orphans" && unknownScopes().length) {
      editor.innerHTML = orphanEditorHTML();
    } else if (state.view === "group" && state.selectedGroup && state.draftGroups.has(state.selectedGroup)) {
      editor.innerHTML = groupEditorHTML(state.selectedGroup);
    } else if (state.view === "key" && state.selectedScope && (state.keys.some((k) => k.scope === state.selectedScope) || state.draftAssignments.has(state.selectedScope))) {
      editor.innerHTML = keyEditorHTML(state.selectedScope);
    } else if (unknownScopes().length && !state.draftGroups.size && !state.keys.length) {
      editor.innerHTML = orphanEditorHTML();
    } else {
      editor.innerHTML = emptyEditorHTML();
    }
    restorePickerFocusIfNeeded();
  }

  function restorePickerFocusIfNeeded() {
    if (!state.openPickerFor) return;
    const input = $("[data-picker-search]");
    if (input && document.activeElement !== input && state._pickerFocusWanted) {
      input.focus();
      const len = input.value.length;
      try { input.setSelectionRange(len, len); } catch (_) { /* noop */ }
      state._pickerFocusWanted = false;
    }
  }

  // --- Mutaciones del borrador ---
  function markDirtyRender() {
    renderSidebar();
    renderEditor();
    renderSaveBar();
  }

  function validateGroupName(rawName, excludeName = "") {
    const name = String(rawName || "").trim();
    if (!name) return { error: "El nombre del grupo no puede estar vacío." };
    if (name !== rawName && rawName.trim() !== rawName) { /* se recorta en silencio al aplicar */ }
    if (state.draftGroups.has(name) && name !== excludeName) return { error: `Ya existe un grupo llamado «${name}». Elige otro nombre.` };
    return { name };
  }

  function groupsWithPrefix(base) {
    let candidate = base;
    let n = 2;
    while (state.draftGroups.has(candidate)) { candidate = `${base} ${n}`; n += 1; }
    return candidate;
  }

  function createGroup(baseName = "Grupo nuevo") {
    const name = groupsWithPrefix(baseName);
    state.draftGroups.set(name, []);
    state.view = "group";
    state.selectedGroup = name;
    state.renamingFrom = name;
    state.openPickerFor = name;
    state.pickerQuery = "";
    markDirtyRender();
    const input = $("#groupNameInput");
    if (input) { input.focus(); input.select(); }
    toast(`Grupo «${name}» creado. Añade sus modelos y guarda para que persista.`);
  }

  function renameGroup(oldName, newRawName) {
    const check = validateGroupName(newRawName, oldName);
    const errEl = $("#groupNameError");
    if (check.error) {
      if (errEl) { errEl.textContent = check.error; errEl.hidden = false; }
      const input = $("#groupNameInput");
      if (input) input.classList.add("invalid");
      return false;
    }
    const newName = check.name;
    if (newName === oldName) {
      if (errEl) errEl.hidden = true;
      const input = $("#groupNameInput");
      if (input) input.classList.remove("invalid");
      return true;
    }
    const ids = state.draftGroups.get(oldName) || [];
    state.draftGroups.delete(oldName);
    state.draftGroups.set(newName, ids);
    for (const names of state.draftAssignments.values()) {
      const i = names.indexOf(oldName);
      if (i >= 0) names[i] = newName;
    }
    if (state.selectedGroup === oldName) state.selectedGroup = newName;
    if (state.openPickerFor === oldName) state.openPickerFor = newName;
    state.renamingFrom = newName;
    if (errEl) errEl.hidden = true;
    markDirtyRender();
    return true;
  }

  // --- Guardar / recargar ---
  function setBusy(busy, label) {
    state.busy = busy;
    $("#saveButton").disabled = busy || !isDirty();
    $("#discardButton").disabled = busy || !isDirty();
    $("#refreshButton").disabled = busy;
    if (label) $("#saveButton").textContent = label;
    else $("#saveButton").textContent = "Guardar";
    $("#refreshButton").innerHTML = busy ? icons.spinner : icons.refresh;
  }

  async function handleSave() {
    if (state.busy || !isDirty()) return;
    // Validación previa visible: nombres vacíos/duplicados no pueden colarse (el input ya los marca).
    for (const name of state.draftGroups.keys()) {
      if (!String(name).trim()) {
        state.errorBanner = { kind: "error", message: "Hay un grupo sin nombre. Renómbralo antes de guardar." };
        renderErrorBanner();
        return;
      }
    }
    setBusy(true, "Guardando…");
    state.errorBanner = null;
    renderErrorBanner();
    try {
      const doc = currentDoc();
      const payload = await api(PATHS.catalog, { method: "PUT", body: JSON.stringify(doc) });
      const saved = normalizeCatalog(payload);
      state.savedDoc = { groups: saved.groups, assignments: saved.assignments };
      state.savedRevision = saved.revision || "";
      // Alinear el borrador con lo devuelto por el servidor (fuente de verdad).
      const draft = docToDraft(saved);
      state.draftGroups = draft.groups;
      state.draftAssignments = draft.assignments;
      if (state.selectedGroup && !state.draftGroups.has(state.selectedGroup)) state.selectedGroup = [...state.draftGroups.keys()].sort()[0] || "";
      updateRevisionInfo();
      setBusy(false);
      setHealth("ok", "Guardado");
      markDirtyRender();
      toast("Catálogo guardado correctamente.");
    } catch (error) {
      setBusy(false);
      if (error.status === 409) {
        state.errorBanner = { kind: "conflict", message: `${error.message} Tus cambios locales se conservan en pantalla; recarga el documento guardado para reemplazarlos o vuelve a intentarlo tras revisar.` };
        markDirtyRender();
        toast("Conflicto al guardar (409): el catálogo cambió en el servidor.", "error");
      } else if (error.status === 401) {
        state.errorBanner = { kind: "error", message: error.message };
        markDirtyRender();
        toast("La sesión caducó. Vuelve a conectarte.", "error");
        showAuthGate("error", "La clave de administración no es válida o ha caducado. Vuelve a escribirla o reintenta la sesión del panel.");
      } else {
        state.errorBanner = { kind: "error", message: `No se pudo guardar: ${error.message}` };
        markDirtyRender();
        toast(`No se pudo guardar: ${error.message}`, "error");
      }
    }
  }

  async function handleDiscard() {
    if (state.busy || !isDirty()) return;
    const draft = docToDraft({ groups: state.savedDoc.groups, assignments: state.savedDoc.assignments });
    state.draftGroups = draft.groups;
    state.draftAssignments = draft.assignments;
    state.openPickerFor = "";
    state.errorBanner = null;
    if (state.selectedGroup && !state.draftGroups.has(state.selectedGroup)) {
      state.selectedGroup = [...state.draftGroups.keys()].sort((a, b) => a.localeCompare(b))[0] || "";
      if (!state.selectedGroup && state.keys.length) { state.view = "key"; state.selectedScope = state.keys[0].scope; }
    }
    markDirtyRender();
    toast("Cambios descartados. Se restauró el catálogo guardado.");
  }

  async function handleRefresh() {
    if (state.busy) return;
    if (isDirty() && !window.confirm("Hay cambios sin guardar. Si recargas, los perderás. ¿Seguir?")) return;
    setBusy(true);
    setHealth("neutral", "Actualizando");
    try {
      state.manualScopes = new Set([...state.manualScopes].filter((s) => state.keys.some((k) => k.scope === s)));
      const prevGroup = state.selectedGroup;
      const prevScope = state.selectedScope;
      await loadAll();
      if (prevGroup && state.draftGroups.has(prevGroup)) state.selectedGroup = prevGroup;
      if (prevScope && (state.knownScopes.has(prevScope) || state.keys.some((k) => k.scope === prevScope))) state.selectedScope = prevScope;
      setBusy(false);
      setHealth("ok", isDirty() ? "Con cambios sin guardar" : "Actualizado");
      markDirtyRender();
      toast("Datos recargados desde el servidor.");
    } catch (error) {
      setBusy(false);
      setHealth("error", "Error al cargar");
      if (error.status === 401) {
        showAuthGate("error", "La clave de administración no es válida o ha caducado. Vuelve a escribirla o reintenta la sesión del panel.");
      } else {
        state.errorBanner = { kind: "load", message: `No se pudo recargar: ${error.message}` };
        renderErrorBanner();
      }
      toast(`No se pudo recargar: ${error.message}`, "error");
    }
  }

  async function handleConflictReload() {
    // Recarga descartando el borrador local (solo tras 409 explícito).
    setBusy(true);
    try {
      const prevGroup = state.selectedGroup;
      await loadAll();
      if (prevGroup && state.draftGroups.has(prevGroup)) state.selectedGroup = prevGroup;
      setBusy(false);
      setHealth("ok", "Actualizado");
      markDirtyRender();
      toast("Se recargó el catálogo guardado en el servidor.");
    } catch (error) {
      setBusy(false);
      state.errorBanner = { kind: "conflict", message: `No se pudo recargar tras el conflicto: ${error.message}` };
      renderErrorBanner();
    }
  }

  // --- Sesión / puerta de autenticación ---
  const authGate = $("#authGate");
  const app = $("#app");

  function setSessionState(kind, title, message) {
    state.sessionView = { kind, title, message };
    $("#authTitle").textContent = title;
    $("#authMessage").textContent = message;
    $("#sessionIcon").classList.toggle("error", kind === "error");
    $("#sessionIcon").innerHTML = kind === "loading" ? icons.spinner : kind === "error" ? icons.warning : icons.check;
    $("#retrySessionButton").hidden = kind !== "error";
    $("#authForm").hidden = kind !== "error";
  }

  function showAuthGate(kind, message) {
    app.hidden = true;
    authGate.hidden = false;
    setSessionState(kind, kind === "error" ? "Sesión no disponible" : "Conectando con el panel", message);
    state.token = "";
  }

  async function connectWithToken(token, source) {
    if (state.sessionBusy) return;
    if (!token) {
      state.token = "";
      setSessionState("error", "Sin sesión reutilizable en el panel", "No se encontró una sesión activa de CPAMC. Escribe la clave de administración abajo, o inicia sesión en CPAMC en el mismo origen con «Recordar contraseña» y reintenta.");
      return;
    }
    state.token = token;
    state.sessionSource = source || state.sessionSource;
    state.sessionBusy = true;
    setSessionState("loading", "Conectando con el panel", "Leyendo el catálogo, los modelos y las claves con la clave de administración…");
    setHealth("neutral", "Conectando");
    try {
      await loadAll();
      authGate.hidden = true;
      app.hidden = false;
      state.sessionBusy = false;
      setHealth("ok", "Conectado");
      $("#refreshButton").innerHTML = icons.refresh;
      markDirtyRender();
    } catch (error) {
      state.sessionBusy = false;
      state.token = "";
      if (error.status === 401) {
        setSessionState("error", "Sesión no disponible", "La clave de administración no es válida o ha caducado. Vuelve a escribirla o regresa a CPAMC y vuelve a iniciar sesión.");
      } else {
        setSessionState("error", "No se pudo conectar", `No se pudo cargar el catálogo con esa sesión: ${error.message} Puedes reintentar la sesión del panel o escribir otra clave de administración.`);
      }
    }
  }

  function connectFromCPAMC() {
    if (state.sessionBusy) return;
    return connectWithToken(readCPAMCManagementKey(), "cpamc");
  }

  // --- Eventos ---
  function bindEvents() {
    $("#retrySessionButton").addEventListener("click", connectFromCPAMC);
    $("#authForm").addEventListener("submit", (event) => {
      event.preventDefault();
      if (state.sessionBusy) return;
      const input = $("#managementKey");
      const token = input.value.trim();
      if (!token) { input.focus(); return; }
      input.value = "";
      connectWithToken(token, "manual");
    });

    $("#refreshButton").innerHTML = icons.refresh;
    $("#refreshButton").addEventListener("click", handleRefresh);
    $("#keySearchIcon").innerHTML = icons.search;
    $("#errorBannerClose").innerHTML = icons.close;
    $("#errorBannerClose").addEventListener("click", () => { state.errorBanner = null; renderErrorBanner(); });
    $("#errorBannerReload").addEventListener("click", handleConflictReload);
    $("#errorBannerRetry").addEventListener("click", handleRefresh);

    $("#tabGroupsButton").addEventListener("click", () => switchTab("group"));
    $("#tabKeysButton").addEventListener("click", () => switchTab("key"));
    $("#orphansButton").addEventListener("click", () => {
      state.view = state.view === "orphans" ? (state.draftGroups.size ? "group" : "key") : "orphans";
      if (state.view === "orphans") {
        $("#tabGroupsButton").setAttribute("aria-selected", "false");
        $("#tabKeysButton").setAttribute("aria-selected", "false");
      } else {
        switchTab(state.view, true);
      }
      renderEditor(); renderSidebar();
    });
    $("#newGroupButton").addEventListener("click", () => createGroup());

    $("#keySearchInput").addEventListener("input", (e) => { state.keyQuery = e.target.value; renderSidebar(); });
    $("#manualToggleButton").addEventListener("click", () => {
      const form = $("#manualKeyForm");
      const open = form.hidden;
      form.hidden = !open;
      $("#manualToggleButton").setAttribute("aria-expanded", open ? "true" : "false");
      if (open) $("#manualKeyInput").focus();
    });

    $("#manualKeyForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      const input = $("#manualKeyInput");
      const raw = input.value.trim();
      if (!raw) { input.focus(); return; }
      input.value = "";
      const scope = await sha256Hex(`cli-proxy-api:caller-scope:v1\0${raw}`);
      // La clave en claro no se conserva en ninguna estructura tras calcular el hash.
      if (state.knownScopes.has(scope) || state.keys.some((k) => k.scope === scope)) {
        state.view = "key";
        state.selectedScope = scope;
        switchTab("key");
        markDirtyRender();
        toast("Esa clave ya está en la lista.");
        return;
      }
      state.manualScopes.add(scope);
      if (!state.keys.some((k) => k.scope === scope)) {
        state.keys.push({ scope, mask: shortFingerprint(scope), name: "", manual: true });
        state.keys.sort((a, b) => (a.name || a.mask).localeCompare(b.name || b.mask));
      }
      state.view = "key";
      state.selectedScope = scope;
      switchTab("key");
      markDirtyRender();
      toast("Clave añadida manualmente (solo se conserva su alcance SHA-256).");
    });

    $("#saveButton").addEventListener("click", handleSave);
    $("#discardButton").addEventListener("click", handleDiscard);
    window.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === "s") {
        if (!app.hidden && isDirty() && !state.busy) { event.preventDefault(); handleSave(); }
      }
    });

    document.addEventListener("click", (event) => {
      const t = event.target;
      const closest = (sel) => (t.closest ? t.closest(sel) : null);

      const newGroupBtn = closest("[data-new-group]");
      if (newGroupBtn) { createGroup(); return; }

      const selGroup = closest("[data-select-group]");
      if (selGroup) {
        state.view = "group";
        state.selectedGroup = selGroup.getAttribute("data-select-group");
        state.openPickerFor = "";
        switchTab("group", true);
        renderEditor();
        renderSidebar();
        return;
      }
      const selKey = closest("[data-select-key]");
      if (selKey) {
        state.view = "key";
        state.selectedScope = selKey.getAttribute("data-select-key");
        switchTab("key", true);
        renderEditor();
        renderSidebar();
        return;
      }

      const openPicker = closest("[data-open-picker]");
      if (openPicker) {
        const name = openPicker.getAttribute("data-open-picker");
        state.openPickerFor = state.openPickerFor === name ? "" : name;
        state.pickerQuery = "";
        if (state.openPickerFor) state._pickerFocusWanted = true;
        renderEditor();
        return;
      }
      const closePicker = closest("[data-picker-close]");
      if (closePicker) {
        state.openPickerFor = "";
        state.pickerQuery = "";
        renderEditor();
        return;
      }
      const toggleModel = closest("[data-toggle-model]");
      if (toggleModel) {
        const group = toggleModel.getAttribute("data-group");
        const id = toggleModel.getAttribute("data-toggle-model");
        const list = state.draftGroups.get(group) || [];
        const i = list.indexOf(id);
        if (i >= 0) list.splice(i, 1);
        else list.push(id);
        state.draftGroups.set(group, list);
        state._pickerFocusWanted = true;
        markDirtyRender();
        return;
      }
      const removeModel = closest("[data-remove-model]");
      if (removeModel) {
        const group = removeModel.getAttribute("data-group");
        const id = removeModel.getAttribute("data-remove-model");
        const list = state.draftGroups.get(group) || [];
        state.draftGroups.set(group, list.filter((m) => m !== id));
        markDirtyRender();
        return;
      }
      const dup = closest("[data-duplicate-group]");
      if (dup) {
        const src = dup.getAttribute("data-duplicate-group");
        const copyName = groupsWithPrefix(`${src} copia`);
        state.draftGroups.set(copyName, [...(state.draftGroups.get(src) || [])]);
        state.view = "group";
        state.selectedGroup = copyName;
        state.renamingFrom = copyName;
        markDirtyRender();
        toast(`Grupo «${copyName}» creado como copia de «${src}».`);
        return;
      }
      const del = closest("[data-delete-group]");
      if (del) {
        const name = del.getAttribute("data-delete-group");
        const uses = groupsUsing(name);
        const extra = uses ? ` Se usa en ${uses} ${plural(uses, "asignación", "asignaciones")}: se quitará de ellas (sin purgar ninguna otra cosa).` : "";
        if (!window.confirm(`¿Eliminar el grupo «${name}»?${extra}`)) return;
        state.draftGroups.delete(name);
        for (const names of state.draftAssignments.values()) {
          const i = names.indexOf(name);
          if (i >= 0) names.splice(i, 1);
        }
        if (state.openPickerFor === name) state.openPickerFor = "";
        state.selectedGroup = [...state.draftGroups.keys()].sort((a, b) => a.localeCompare(b))[0] || "";
        if (!state.selectedGroup) { state.view = "key"; if (state.keys.length) state.selectedScope = state.keys[0].scope; }
        markDirtyRender();
        toast(`Grupo «${name}» eliminado del borrador.${extra}`);
        return;
      }
      const gotoGroup = closest("[data-goto-group]");
      if (gotoGroup) {
        const name = gotoGroup.getAttribute("data-goto-group");
        state.view = "group";
        state.selectedGroup = name;
        switchTab("group", true);
        renderEditor(); renderSidebar();
        return;
      }
      const clearAssign = closest("[data-clear-assignment]");
      if (clearAssign) {
        state.draftAssignments.delete(clearAssign.getAttribute("data-clear-assignment"));
        markDirtyRender();
        toast("Asignación retirada: el catálogo de esta clave vuelve a no cambiar.");
        return;
      }
      const emptyExplicit = closest("[data-empty-explicit]");
      if (emptyExplicit) {
        state.draftAssignments.set(emptyExplicit.getAttribute("data-empty-explicit"), []);
        markDirtyRender();
        toast("Marcada como vacía explícita ([]): la clave no verá ningún modelo.");
        return;
      }
      const removeOrphan = closest("[data-remove-orphan]");
      if (removeOrphan) {
        const scope = removeOrphan.getAttribute("data-remove-orphan");
        if (!window.confirm("¿Quitar esta asignación no resuelta? El resto del documento no se toca.")) return;
        state.draftAssignments.delete(scope);
        markDirtyRender();
        toast("Asignación no resuelta retirada a mano.");
        return;
      }
      const gotoScopeGroup = closest("[data-goto-scope-group]");
      if (gotoScopeGroup) {
        const scope = gotoScopeGroup.getAttribute("data-goto-scope-group");
        const names = state.draftAssignments.get(scope) || [];
        if (names.length && state.draftGroups.has(names[0])) {
          state.view = "group";
          state.selectedGroup = names[0];
          switchTab("group", true);
          renderEditor(); renderSidebar();
        }
        return;
      }
    });

    document.addEventListener("change", (event) => {
      const t = event.target;
      if (t && t.matches && t.matches("[data-assign-group]")) {
        const scope = t.getAttribute("data-scope");
        const name = t.getAttribute("data-assign-group");
        let names = state.draftAssignments.get(scope);
        if (!names) { names = []; state.draftAssignments.set(scope, names); }
        if (t.checked) { if (!names.includes(name)) names.push(name); }
        else {
          const i = names.indexOf(name);
          if (i >= 0) names.splice(i, 1);
          // Al desmarcar el último grupo, la asignación queda [] explícita si ya existía:
          // el usuario puede usar «Quitar asignación» para volver a «sin cambios».
          // Conservamos [] tal cual: nunca confundir con ausencia.
        }
        markDirtyRender();
      }
      if (t && t.matches && t.matches("[data-group-name-input]")) {
        const oldName = t.getAttribute("data-group-name-input");
        renameGroup(oldName, t.value);
      }
    });

    document.addEventListener("input", (event) => {
      const t = event.target;
      if (t && t.matches && t.matches("[data-picker-search]")) {
        state.pickerQuery = t.value;
        state._pickerFocusWanted = true;
        renderEditor();
      }
    });

    window.addEventListener("storage", (event) => {
      if (event.key === CPAMC_THEME_KEY) syncTheme();
      if (event.key !== CPAMC_AUTH_KEY && event.key !== "isLoggedIn" && event.key !== null) return;
      if (state.sessionSource === "manual" && (state.token || state.sessionBusy)) return;
      if (app.hidden) connectFromCPAMC();
    });
  }

  function switchTab(tab, fromInner) {
    state.view = tab;
    if (!fromInner) renderAll();
  }

  function initialize() {
    document.documentElement.classList.toggle("is-embedded", window.self !== window.top);
    syncTheme();
    try {
      if (window.self !== window.top) {
        new MutationObserver(syncTheme).observe(window.parent.document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      }
    } catch (_) { /* la incrustación entre orígenes no es compatible con reutilizar la sesión */ }
    if (/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)) {
      const kbd = $(".shortcut");
      if (kbd) kbd.textContent = "⌘S";
    }
    bindEvents();
    setSessionState("loading", "Conectando con el panel", "Leyendo la sesión actual de CPAMC; no hace falta volver a escribir la clave de administración.");
    setHealth("neutral", "Conectando");
    connectFromCPAMC();
  }

  initialize();
})();
