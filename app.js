// ─────────────────────────────────────────────────────────────────────────────
// app.js — Gestão Armazém v7.04
// Núcleo da aplicação: cache em memória, fila offline/sync, navegação (nav),
// administração, temas, calculadora de peso, Web Share Target, arranque
// (DOMContentLoaded) e registo do Service Worker.
//
// DEPENDÊNCIAS (carregadas antes via index.html):
//   utils.js, auth.js, reports.js, stock.js, stockimport.js, backup.js,
//   tools.js, settings.js, clientes.js, pat-map.js, pats.js, guias.js,
//   encomendas.js, inventory.js, dashboard.js
// ─────────────────────────────────────────────────────────────────────────────

// CACHE EM MEMÓRIA — TTL 5 min
const CACHE_TTL = 300_000; // 5 min — stock de armazém não muda por segundo
const cache = {
    stock:        { data: null, lastFetch: 0 },
    ferramentas:  { data: null, lastFetch: 0 },
    funcionarios: { data: null, lastFetch: 0 },
};

const _fetchPending = {};

async function fetchCollection(name, force = false) {
    const entry   = cache[name];
    const isStale = (Date.now() - entry.lastFetch) > CACHE_TTL;
    if (!force && !isStale && entry.data !== null) return entry.data;
    if (_fetchPending[name]) return _fetchPending[name];
    _fetchPending[name] = (async () => {
        try {
            const url = await authUrl(`${BASE_URL}/${name}.json`);
            const res = await _fetchWithTimeout(url, {}, 15000);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data    = await res.json();
            entry.data      = data || {};
            entry.lastFetch = Date.now();
            if (name === 'stock' && typeof _indexStockMap === 'function') _indexStockMap(entry.data);
            return entry.data;
        } catch (e) {
            console.error(`Erro ao buscar ${name}:`, e);
            showToast('Erro ao carregar dados', 'error');
            return entry.data || {};
        } finally {
            delete _fetchPending[name];
        }
    })();
    return _fetchPending[name];
}

function invalidateCache(name) { cache[name].lastFetch = 0; }

// FILA OFFLINE — localStorage persistente
// Cópia em memória para evitar JSON.parse/stringify a cada mutação.
// Writes ao localStorage são debounced (400ms) + forçados no 'pagehide'/'beforeunload'.
const QUEUE_KEY = 'hiperfrio-offline-queue';
let isSyncing   = false; // FIX: evita execuções paralelas de syncQueue

const QUEUE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
function _pruneQueue(q) {
    const cutoff = Date.now() - QUEUE_TTL_MS;
    return q.filter(op => !op.ts || op.ts > cutoff);
}

// Inicialização: lê uma vez da localStorage
let _queueMem = (() => {
    try { return _pruneQueue(JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]')); }
    catch { return []; }
})();

let _queueSaveTimer = null;
function _queueFlush() {
    clearTimeout(_queueSaveTimer);
    _queueSaveTimer = null;
    try { localStorage.setItem(QUEUE_KEY, JSON.stringify(_queueMem)); }
    catch(e) { console.warn('[Queue] falha ao persistir:', e?.message); }
}
function _queueScheduleSave() {
    if (_queueSaveTimer) return;
    _queueSaveTimer = setTimeout(_queueFlush, 400);
}

// Garante persistência quando a aba fecha / fica em background
window.addEventListener('pagehide', _queueFlush);
window.addEventListener('beforeunload', _queueFlush);
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') _queueFlush();
});

// Mantém a assinatura antiga para o resto do código
function queueLoad() { return _queueMem; }
function queueSave(q) {
    // Substitui a referência em memória e agenda persistência
    _queueMem = q;
    _queueScheduleSave();
}

// Junta dois PATCH ao mesmo endereço (antes o 2.º SUBSTITUÍA o 1.º e perdia campos).
//  • campos diferentes            → ficam todos
//  • mesmo campo                  → vale o mais recente
//  • dois incrementos do servidor → somam-se (ex.: stock −2 e depois +1 = −1)
function _mergePatchBodies(oldBody, newBody) {
    let o, n;
    try { o = JSON.parse(oldBody || '{}'); n = JSON.parse(newBody || '{}'); } catch (_) { return newBody; }
    const inc = v => (v && typeof v === 'object' && v['.sv'] && Number.isFinite(v['.sv'].increment)) ? v['.sv'].increment : null;
    const r3  = x => Math.round(x * 1000) / 1000;
    for (const k of Object.keys(n)) {
        const ni = inc(n[k]), oi = inc(o[k]);
        if (ni !== null && oi !== null)                    o[k] = { '.sv': { increment: r3(oi + ni) } };
        else if (ni !== null && typeof o[k] === 'number')  o[k] = r3(o[k] + ni);      // valor absoluto + variação
        else                                               o[k] = n[k];
    }
    return JSON.stringify(o);
}

function queueAdd(op) {
    // Regista Background Sync ao adicionar à fila
    if ('serviceWorker' in navigator && 'SyncManager' in window) {
        navigator.serviceWorker.ready.then(sw => sw.sync.register('hiperfrio-sync')).catch(() => {});
    }
    // FIX: só aceita mutações na fila, nunca GETs
    if (!op.method || op.method === 'GET') return;
    op.ts = Date.now(); // timestamp para TTL

    // Prune in-place (não recria array para operações baratas)
    const cutoff = Date.now() - QUEUE_TTL_MS;
    _queueMem = _queueMem.filter(o => !o.ts || o.ts > cutoff);

    // Juntar PATCHes repetidos ao mesmo URL (sem perder campos nem variações)
    if (op.method === 'PATCH') {
        const idx = _queueMem.findIndex(o => o.method === 'PATCH' && o.url === op.url);
        if (idx !== -1) { _queueMem[idx] = { ...op, body: _mergePatchBodies(_queueMem[idx].body, op.body) }; }
        else { _queueMem.push(op); }
    } else {
        // FIX: ignorar operações em IDs temporários (_tmp_) para não enviar URLs inválidos
        if (op.url && op.url.includes('/_tmp_')) return;
        _queueMem.push(op);
    }
    _queueScheduleSave();
    updateOfflineBanner();
}

// Variações de stock feitas offline podem, ao somar, deixar o artigo abaixo de 0
// (ex.: outra pessoa já tinha levantado o material). Repõe a 0, de forma atómica.
async function _syncFixNegativeStock(op, res) {
    if (op.method !== 'PATCH' || !op.body || !op.body.includes('"increment"')) return;
    if (!/\/stock\/[^/]+\.json$/.test(op.url)) return;
    try {
        let q = null;
        try { const j = await res.clone().json(); if (j && typeof j.quantidade === 'number') q = j.quantidade; } catch (_) {}
        if (q === null) {
            const r2 = await _fetchWithTimeout(await authUrl(op.url.replace(/\.json$/, '/quantidade.json')), {}, 12000);
            if (r2.ok) { const v = await r2.json(); if (typeof v === 'number') q = v; }
        }
        if (q !== null && q < 0) {
            await _fetchWithTimeout(await authUrl(op.url), {
                method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ quantidade: { '.sv': { increment: Math.round(-q * 1000) / 1000 } } }),
            }, 15000);
        }
    } catch (e) { console.warn('[Queue] correcção de stock negativo falhou:', e?.message); }
}

async function syncQueue() {
    if (isSyncing) return; // FIX: protecção contra execuções paralelas
    const q = queueLoad();
    if (q.length === 0) return;
    isSyncing = true;
    const failed = [];
    try {
        for (const op of q) {
            try {
                const opts = { method: op.method, headers: { 'Content-Type': 'application/json' } };
                if (op.body) opts.body = op.body;
                const signedUrl = await authUrl(op.url);
                const res = await _fetchWithTimeout(signedUrl, opts, 20000);
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                await _syncFixNegativeStock(op, res);
            } catch(_e) { console.warn('[Queue] falha ao sincronizar op:', op?.method, _e?.message); failed.push(op); }
        }
        queueSave(failed);
    } finally {
        isSyncing = false; // garante reset mesmo se ocorrer excepção inesperada
    }
    if (failed.length < q.length) {
        const synced = q.length - failed.length;
        _showOfflineSyncedBanner(synced);
        showToast(`${synced} alteração(ões) sincronizada(s)`);
        // Invalida cache e refresca para limpar _tmp_ IDs
        invalidateCache('stock');
        invalidateCache('ferramentas');
        invalidateCache('funcionarios');
        _patCache.lastFetch = 0;
        renderList(window._searchInputEl?.value || '', true);
        renderPats();
        updatePatCount();
    }
}

// Wrapper fetch — se offline, coloca na fila
async function apiFetch(url, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    if (!navigator.onLine) {
        queueAdd({ method: opts.method || 'GET', url, body: opts.body || null });
        return null;
    }
    const signedUrl = await authUrl(url);
    const res = await _fetchWithTimeout(signedUrl, { ...opts, headers }, 20000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
}

let _syncBannerTimer = null;

function _showOfflineSyncedBanner(synced) {
    const banner = $id('offline-banner');
    if (!banner) { updateOfflineBanner(); return; }
    clearTimeout(_syncBannerTimer);
    document.body.classList.remove('is-offline');
    if (!banner._origHtml) banner._origHtml = banner.innerHTML;
    const chk = typeof motionCheckmarkSvg === 'function' ? motionCheckmarkSvg(15, false) : '✓';
    banner.innerHTML = `<span style="display:inline-flex;align-items:center;gap:8px">${chk} ${synced} alteração(ões) sincronizada(s)</span>`;
    banner.classList.remove('is-sync-leaving');
    banner.classList.add('is-synced');
    _syncBannerTimer = setTimeout(() => {
        banner.classList.add('is-sync-leaving');
        _syncBannerTimer = setTimeout(() => {
            banner.classList.remove('is-synced', 'is-sync-leaving');
            if (banner._origHtml) banner.innerHTML = banner._origHtml;
            updateOfflineBanner();
        }, 270);
    }, 1300);
}

function updateOfflineBanner() {
    const banner    = $id('offline-banner');
    const isOffline = !navigator.onLine;
    if (isOffline && banner?.classList.contains('is-synced')) {
        clearTimeout(_syncBannerTimer);
        banner.classList.remove('is-synced', 'is-sync-leaving');
        if (banner._origHtml) banner.innerHTML = banner._origHtml;
    }
    document.body.classList.toggle('is-offline', isOffline);
    const q       = queueLoad();
    const countEl = $id('offline-pending-count');
    if (countEl) {
        countEl.textContent   = q.length > 0 ? `${q.length} alteração(ões) pendente(s)` : '';
        countEl.style.display = q.length > 0 ? 'inline' : 'none';
    }
}

// NAVEGAÇÃO
// FIX: active state só actualizado após acesso confirmado
// ARQUITECTURA (#18): esta função gere routing + side-effects.
// Para refactor futuro: separar em _activateView(id) e callbacks por vista.
function nav(viewId, opts = {}) {
    if (['view-admin', 'view-register', 'view-bulk'].includes(viewId) && !requireManagerAccess()) return;

    // Actualiza título do header
    const pageTitles = {
        'view-dashboard': 'Dashboard',
        'view-search':    'Stock',
        'view-pedidos':   'Pedidos PAT',
        'view-admin':     'Administração',
        'view-tools':     'Ferramentas',
        'view-register':  'Novo Produto',
        'view-bulk':      'Catalogar Lote',
        'view-encomendas':'Encomendas',
        'view-guias':     'Guias Técnicos',
        'view-map':       'Mapa PAT',
    };
    const viewSlugMap = {
        'view-dashboard': 'dashboard',
        'view-search':    'stock',
        'view-pedidos':   'pedidos',
        'view-encomendas':'encomendas',
        'view-guias':     'guias',
        'view-tools':     'ferramentas',
        'view-register':  'novo-produto',
        'view-bulk':      'lote',
        'view-admin':     'admin',
    };
    const titleEl = $id('header-page-title');
    if (titleEl && pageTitles[viewId]) titleEl.textContent = pageTitles[viewId];
    if (!opts.skipHash && viewId !== 'view-admin' && viewSlugMap[viewId] && window.history?.replaceState) {
        const nextHash = '#' + viewSlugMap[viewId];
        if (location.hash !== nextHash) history.replaceState(null, '', nextHash);
    }

    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    $id(viewId)?.classList.add('active');

    // Desktop: admin precisa de padding 0 para o layout Windows Settings funcionar
    const mainContent = $id('main-content');
    if (mainContent) {
        mainContent.classList.remove('admin-view-active');
    }

    if (viewId === 'view-search') {
        // Limpa a pesquisa ao navegar para o stock e usa a cache (5 min TTL)
        if (window._searchInputEl) {
            window._searchInputEl.value = '';
            $id('inp-search-clear')?.classList.add('hidden');
        }
        renderList('', false);
    }
    if (viewId === 'view-register') { // PONTO 19: limpa form ao navegar
        const fa = $id('form-add');
        if (fa) { fa.reset(); setUnitSelector('inp','un'); $id('inp-notas').value = ''; }
    }
    if (viewId === 'view-bulk') {
        _bulkCount = 0; _updateBulkCounter();
        _refreshZoneDatalist(); // PONTO 16
        const bulkLoc = $id('bulk-loc');
        if (bulkLoc && !bulkLoc.value.trim()) bulkLoc.value = '';
    }
    if (viewId === 'view-tools')  renderTools();
    if (viewId === 'view-dashboard') { renderDashboard(!opts.skipForce); }
    if (viewId === 'view-encomendas') { _encSetFilter(_encNextFilter || 'pendente'); _encNextFilter = null; loadEncomendas(); }
    if (viewId === 'view-guias') {
        _guiasSearchQ = '';
        const gs = $id('guias-search');
        if (gs) gs.value = '';
        renderGuias();
    }

    if (viewId === 'view-admin') {
        _openAdminView(opts.adminTab || null, opts);
    }
    if (viewId === 'view-pedidos') {
        // Limpa pesquisa ao entrar na vista para não confundir ao voltar
        _patSearchQuery = '';
        const searchEl = $id('pat-search');
        if (searchEl) searchEl.value = '';
        renderPats();
        // Desktop: carregar mapa no painel lateral automaticamente
        if (window.innerWidth >= 768) {
            setTimeout(() => _openPatMapPanel(), 200);
        }
    }
    document.querySelectorAll('.menu-items li').forEach(li => li.classList.remove('active'));
    const sideMap = {
        'view-dashboard':'nav-dashboard',
        'view-pedidos':'nav-pedidos',
        'view-search':'nav-search','view-tools':'nav-tools','view-register':'nav-register',
        'view-bulk':'nav-bulk','view-admin':'nav-admin','view-encomendas':'nav-encomendas',
        'view-guias':'nav-guias'
    };
    $id(sideMap[viewId])?.classList.add('active');
    if (typeof motionSyncSliders === 'function') requestAnimationFrame(() => motionSyncSliders(false));

    document.querySelectorAll('.bottom-nav-item').forEach(b => b.classList.remove('active'));
    const bnavMap = {
        'view-dashboard':'bnav-dashboard',
        'view-search':'bnav-search',
        'view-pedidos':'bnav-pedidos',
        'view-encomendas':'bnav-encomendas',
        'view-tools':'bnav-tools'
    };
    $id(bnavMap[viewId])?.classList.add('active');

    if ($id('side-menu')?.classList.contains('open')) toggleMenu();
    window.scrollTo(0, 0);
    bnavAddClose(); // fecha o mini-menu ao navegar
    // Garante que o bottom nav pill está visível ao mudar de vista
    $id('bottom-nav')?.classList.remove('bnav-hidden');
    if (window.innerWidth < 768) {
        const fab = $id('fab-add');
        if (fab) fab.style.display = viewId === 'view-search' ? '' : 'none';
    }
}


// ADMIN — Navegação Unificada (Opção 1: Master-Detail Desktop + Lista Mobile)
const ADMIN_TABS = ['workers', 'tools', 'clientes', 'stockimport', 'users', 'settings', 'relatorio'];
let   _adminIdx  = 0;

const _ADMIN_ITEMS = [
    { tab: 'workers',     group: 'Gestão',  bg: 'rgba(37,99,235,0.10)',  color: '#2563eb', ico: 'users',     label: 'Funcionários',   sub: 'Equipa e colaboradores' },
    { tab: 'tools',       group: 'Gestão',  bg: 'rgba(217,119,6,0.10)',  color: '#d97706', ico: 'wrench',    label: 'Ferramentas',    sub: 'Registo e manutenção' },
    { tab: 'clientes',    group: 'Gestão',  bg: 'rgba(22,163,74,0.10)',  color: '#16a34a', ico: 'store',     label: 'Clientes',       sub: 'Estabelecimentos e localizações' },
    { tab: 'stockimport', group: 'Gestão',  bg: 'rgba(2,132,199,0.10)',  color: '#0284c7', ico: 'file-up',   label: 'Importar Stock', sub: 'Atualizar quantidades via Excel' },
    { tab: 'users',       group: 'Sistema', bg: 'rgba(124,58,237,0.10)', color: '#7c3aed', ico: 'lock',      label: 'Utilizadores',   sub: 'Contas e permissões' },
    { tab: 'settings',    group: 'Sistema', bg: 'rgba(100,116,139,0.10)',color: '#64748b', ico: 'settings',  label: 'Definições',     sub: 'Tema, leitura de docs e dados' },
    { tab: 'relatorio',   group: 'Análise', bg: 'rgba(22,163,74,0.10)',  color: '#16a34a', ico: 'bar-chart', label: 'Relatórios',     sub: 'Análise operacional e Excel' },
];
const _ADMIN_TITLES = Object.fromEntries(_ADMIN_ITEMS.map(x => [x.tab, x.label]));

let _adminMobileBuilt  = false;
let _adminMobileActive = null;

function _isDesktopAdmin() {
    return window.innerWidth >= 768;
}

// Constrói a lista mobile uma única vez — NUNCA corre em desktop (>= 768px)
function _ensureAdminMobileMenu() {
    if (_adminMobileBuilt || _isDesktopAdmin()) return;
    const menu = $id('admin-mobile-menu');
    if (!menu) return;
    _adminMobileBuilt = true;
    menu.innerHTML = '';

    const groups = ['Gestão', 'Sistema', 'Análise'];
    const frag   = document.createDocumentFragment();

    groups.forEach(groupName => {
        const items = _ADMIN_ITEMS.filter(x => x.group === groupName);
        if (!items.length) return;

        frag.appendChild($el('div', { className: 'admin-mobile-section-label', textContent: groupName }));

        const grp = $el('div', { className: 'admin-mobile-group' });
        items.forEach(item => {
            const row = $el('button', { type: 'button', className: 'admin-mobile-item' });
            row.addEventListener('click', () => adminMobileOpen(item.tab));

            const iconWrap = $el('span', { className: 'admin-mobile-item-icon' });
            iconWrap.style.background = item.bg;
            iconWrap.innerHTML = ico(item.ico, { size: 19, strokeWidth: 2, color: item.color });

            const textWrap = $el('span', { className: 'admin-mobile-item-text' });
            textWrap.appendChild($el('span', { className: 'admin-mobile-item-label', textContent: item.label }));
            textWrap.appendChild($el('span', { className: 'admin-mobile-item-sub',   textContent: item.sub }));

            const chev = $el('span', { className: 'admin-mobile-item-chev' });
            chev.innerHTML = ico('chevron-right', { size: 16, strokeWidth: 2.3 });

            row.appendChild(iconWrap);
            row.appendChild(textWrap);
            row.appendChild(chev);
            grp.appendChild(row);
        });
        frag.appendChild(grp);
    });

    menu.appendChild(frag);
}

function _openAdminView(targetTab = null, opts = {}) {
    const viewAdmin = $id('view-admin');
    if (!viewAdmin) return;

    const validTab = (targetTab && ADMIN_TABS.includes(targetTab)) ? targetTab : null;

    if (_isDesktopAdmin()) {
        viewAdmin.classList.remove('admin-mob-detail');
        _adminMobileActive = null;
        switchAdminTab(validTab || ADMIN_TABS[_adminIdx] || 'workers', { skipHash: opts.skipHash });
        return;
    }

    _ensureAdminMobileMenu();
    if (validTab) {
        adminMobileOpen(validTab, { skipHash: opts.skipHash });
    } else {
        adminMobileBack({ skipHash: opts.skipHash });
    }
}

function adminMobileOpen(tab, opts = {}) {
    if (!ADMIN_TABS.includes(tab)) return;
    _adminMobileActive = tab;
    $id('view-admin')?.classList.add('admin-mob-detail');
    switchAdminTab(tab, opts);
    const titleEl = $id('header-page-title');
    if (titleEl) titleEl.textContent = _ADMIN_TITLES[tab] || 'Administração';
    window.scrollTo(0, 0);
}

function adminMobileBack(opts = {}) {
    if (_adminMobileActive === 'relatorio' && typeof _relDestroyCharts === 'function') {
        _relDestroyCharts();
    }
    _adminMobileActive = null;
    $id('view-admin')?.classList.remove('admin-mob-detail');

    const titleEl = $id('header-page-title');
    if (titleEl) titleEl.textContent = 'Administração';
    if (!opts.skipHash && window.history?.replaceState && location.hash !== '#admin') {
        history.replaceState(null, '', '#admin');
    }
    window.scrollTo(0, 0);
}

function switchAdminTab(tab, opts = {}) {
    const idx = ADMIN_TABS.indexOf(tab);
    if (idx < 0) return;

    const prevTab = ADMIN_TABS[_adminIdx];
    if (prevTab === 'relatorio' && tab !== 'relatorio' && typeof _relDestroyCharts === 'function') {
        _relDestroyCharts();
    }
    _adminIdx = idx;

    document.querySelectorAll('.admin-tab').forEach((t, i) =>
        t.classList.toggle('active', i === idx)
    );
    if (typeof motionSyncSliders === 'function') requestAnimationFrame(() => motionSyncSliders(false));
    ADMIN_TABS.forEach((t, i) => {
        const p = $id(`panel-${t}`);
        if (p) p.classList.toggle('ws-active', i === idx);
    });

    try {
        if (tab === 'clientes')    renderClientesList();
        if (tab === 'stockimport') renderStockImport();
        if (tab === 'users')       renderUsersList();
        if (tab === 'settings')    { _updateOcrKeyStatus(); _updateGimgStatus(); _loadOcrKeywordsInput(); _loadInvEmailInput(); bkUpdateStatus(); }
        if (tab === 'relatorio')   renderRelatorio(true);
        if (tab === 'workers')     renderWorkers();
        if (tab === 'tools')       renderAdminTools();
    } catch (e) {
        console.warn('[Admin] erro ao renderizar secção:', tab, e?.message || e);
    }

    if (!opts.skipHash && window.history?.replaceState) {
        const nextHash = `#admin/${tab}`;
        if (location.hash !== nextHash) history.replaceState(null, '', nextHash);
    }
}

// TEMAS — claro / escuro
function _applyTheme(theme) {
    document.body.classList.remove('dark-mode');
    if (theme === 'dark')  document.body.classList.add('dark-mode');

    // Sync theme dropdown UI
    _syncThemeDropdown(theme);

    // Barra de status Android — meta theme-color dinâmica
    const themeColors = {
        light: '#ffffff',
        dark:  '#1e293b',
    };
    let metaTheme = document.querySelector('meta[name="theme-color"]');
    if (!metaTheme) {
        metaTheme = document.createElement('meta');
        metaTheme.name = 'theme-color';
        document.head.appendChild(metaTheme);
    }
    metaTheme.content = themeColors[theme] || themeColors.light;

    // Scroll hide/show do pill — activo em todos os temas
    _setupBottomNavScrollBehaviour(true);
}

let _bnavScrollCleanup = null;

function _setupBottomNavScrollBehaviour(enable) {
    // Limpa listener anterior
    if (_bnavScrollCleanup) { _bnavScrollCleanup(); _bnavScrollCleanup = null; }

    const nav = $id('bottom-nav');
    if (!nav) return;

    // Detecção de direcção: esconde ao descer, mostra ao subir
    const SCROLL_SENSITIVITY = 6;   // px mínimos de delta para reagir
    const SHOW_AT_TOP        = 30;  // px — perto do topo mostra sempre
    let _lastY   = window.scrollY;
    let _hidden  = false;
    let _rafId   = null;

    const onScroll = () => {
        if (_rafId) return;
        _rafId = requestAnimationFrame(() => {
            _rafId = null;
            const sy    = window.scrollY;
            const delta = sy - _lastY;
            _lastY = sy;

            if (sy <= SHOW_AT_TOP) {
                if (_hidden) { _hidden = false; nav.classList.remove('bnav-hidden'); if (window.innerWidth < 768 && $id('view-search').classList.contains('active')) $id('fab-add').classList.remove('bnav-hidden'); }
                return;
            }
            if (!_hidden && delta > SCROLL_SENSITIVITY) {
                _hidden = true;
                nav.classList.add('bnav-hidden');
                $id('fab-add')?.classList.add('bnav-hidden');
            } else if (_hidden && delta < -SCROLL_SENSITIVITY) {
                _hidden = false;
                nav.classList.remove('bnav-hidden');
                if (window.innerWidth < 768 && $id('view-search').classList.contains('active')) $id('fab-add').classList.remove('bnav-hidden');
            }
        });
    };

    window.addEventListener('scroll', onScroll, { passive: true });

    _bnavScrollCleanup = () => {
        window.removeEventListener('scroll', onScroll);
        nav.classList.remove('bnav-hidden');
        if (_rafId) { cancelAnimationFrame(_rafId); _rafId = null; }
    };
}

function setTheme(theme) {
    localStorage.setItem('hiperfrio-tema', theme);
    _applyTheme(theme);
    closeThemeDropdown();
}

// Sincroniza o dropdown com o tema activo
const _THEME_META = {
    light: { icon: 'sun',  label: 'Claro' },
    dark:  { icon: 'moon', label: 'Escuro' },
};
function _syncThemeDropdown(theme) {
    const meta = _THEME_META[theme] || _THEME_META.light;
    const iconEl  = $id('theme-dropdown-icon');
    const labelEl = $id('theme-dropdown-label');
    const descEl  = $id('theme-current-desc');
    if (iconEl)  iconEl.innerHTML    = ico(meta.icon, { size: 16, strokeWidth: 2 });
    if (labelEl) labelEl.textContent = meta.label;
    if (descEl)  descEl.textContent  = meta.label;
    // Tick nos itens do menu
    document.querySelectorAll('.theme-option').forEach(opt => {
        opt.classList.toggle('active', opt.dataset.theme === theme);
    });
}

function toggleThemeDropdown() {
    const menu = $id('theme-menu');
    const wrap = $id('theme-dropdown-wrap');
    if (!menu) return;
    const open = menu.classList.toggle('open');
    wrap?.classList.toggle('open', open);
    if (open) {
        // Fecha ao clicar fora
        setTimeout(() => {
            document.addEventListener('click', closeThemeDropdown, { once: true });
        }, 0);
    }
}

function closeThemeDropdown() {
    $id('theme-menu')?.classList.remove('open');
    $id('theme-dropdown-wrap')?.classList.remove('open');
}


// BOTTOM NAV — botão + com mini-menu
let _bnavAddOpen = false;

function bnavAddToggle() {
    _bnavAddOpen ? bnavAddClose() : bnavAddOpen();
}

function bnavAddOpen() {
    _bnavAddOpen = true;
    const menu    = $id('bnav-add-menu');
    const overlay = $id('bnav-add-overlay');
    const btn     = $id('fab-add');
    menu?.classList.add('open');
    overlay?.classList.add('open');
    btn?.classList.add('fab-open');
    document.addEventListener('keydown', _bnavAddEsc, { once: true });
}

function bnavAddClose() {
    _bnavAddOpen = false;
    const menu    = $id('bnav-add-menu');
    const overlay = $id('bnav-add-overlay');
    const btn     = $id('fab-add');
    menu?.classList.remove('open');
    overlay?.classList.remove('open');
    btn?.classList.remove('fab-open');
}

function _bnavAddEsc(e) {
    if (e.key === 'Escape') bnavAddClose();
}

function bnavAddChoose(viewId) {
    bnavAddClose();
    nav(viewId);
}

document.addEventListener('DOMContentLoaded', () => {
    // PAT: só aceita dígitos
    $id('pat-numero')?.addEventListener('input', function() {
        this.value = this.value.replace(/\D/g, '').slice(0, 6);
        const hint = $id('pat-numero-hint');
        if (hint) {
            if (this.value.length > 0 && this.value.length < 6) {
                hint.textContent = `${this.value.length}/6 dígitos`;
                hint.style.color = 'var(--text-muted)';
            } else {
                hint.textContent = '';
            }
        }
    });

    // Tema
    const savedTheme = localStorage.getItem('hiperfrio-tema') || 'light';
    _applyTheme(savedTheme);
    // Admin usa Master-Detail em desktop e Lista+Voltar em mobile (sem slider horizontal)

    // Verifica perfil guardado — se existir, arranca diretamente
    const savedRole = localStorage.getItem(ROLE_KEY);
    if (savedRole === 'worker' || savedRole === 'manager') {
        applyRole(savedRole);
        bootApp();
    }

    // Pesquisa com debounce — cache o elemento para evitar lookups repetidos
    const searchInput = $id('inp-search');
    const searchClear = $id('inp-search-clear');
    window._searchInputEl = searchInput; // referência global para renderList
    if (searchInput) {
        let debounceTimer;
        searchInput.oninput = e => {
            clearTimeout(debounceTimer);
            const val = e.target.value;
            if (searchClear) searchClear.classList.toggle('hidden', !val);
            debounceTimer = setTimeout(() => renderList(val, false), 220);
        };
    }

    // Pesquisa de ferramentas (nº de 3 ou 4 dígitos, nome ou técnico)
    const toolsSearchEl = $id('inp-tools-search');
    const toolsClearEl  = $id('inp-tools-search-clear');
    if (toolsSearchEl) {
        const debouncedToolsSearch = _debounce(val => {
            _toolsSearchQuery = val;
            renderTools();
        }, 180);
        toolsSearchEl.addEventListener('input', e => {
            const val = e.target.value;
            if (toolsClearEl) toolsClearEl.classList.toggle('hidden', !val);
            debouncedToolsSearch(val);
        });
    }

    // Escape fecha o modal ativo
    document.addEventListener('keydown', e => {
        if (e.key !== 'Escape') return;
        const modals = [
            { id: 'confirm-modal',       close: closeConfirmModal },
            { id: 'pat-refs-modal',      close: closePatRefsModal },
            { id: 'levantar-modal',      close: closeLevantarModal },
            { id: 'pat-modal',           close: closePatModal },
            { id: 'pat-detail-modal',    close: () => modalClose('pat-detail-modal') },
            { id: 'enc-modal',           close: closeEncModal },
            { id: 'enc-detail-modal',    close: () => {
                if ($id('enc-delete-confirm')?.classList.contains('open')) { cancelDeleteEncomenda(); return; }
                if ($id('enc-inline-box')) { _closeEncInlineEntrada(); return; }
                closeEncDetail();
            } },
            { id: 'guia-modal',          close: closeGuiaModal },
            { id: 'guia-detail-modal',   close: () => {
                if ($id('guia-delete-confirm')?.classList.contains('open')) { cancelDeleteGuia(); return; }
                closeGuiaDetail();
            } },
            { id: 'worker-modal',        close: () => modalClose('worker-modal') },
            { id: 'edit-modal',          close: () => modalClose('edit-modal') },
            { id: 'switch-role-modal',   close: () => modalClose('switch-role-modal') },
            { id: 'history-modal',       close: () => modalClose('history-modal') },
            { id: 'dup-modal',           close: () => modalClose('dup-modal') },
            { id: 'inv-setup-modal',     close: closeInvSetup },
            { id: 'inv-modal',           close: () => {
                if ($id('inv-partial-inline')?.classList.contains('open')) { _closeInvSavePartial(); return; }
                closeInventory();
            } },
            { id: 'inv-review-modal',    close: invReviewBack },
            { id: 'inv-result-modal',    close: () => modalClose('inv-result-modal') },
            { id: 'timeline-modal',      close: () => modalClose('timeline-modal') },
            { id: 'edit-tool-modal',     close: () => modalClose('edit-tool-modal') },
            { id: 'modal-edit-cliente',  close: () => modalClose('modal-edit-cliente') },
            { id: 'gimg-settings-modal', close: closeGimgSettings },
            { id: 'ocr-settings-modal',  close: () => modalClose('ocr-settings-modal') },
            { id: 'weight-calc-modal',   close: () => modalClose('weight-calc-modal') },
            { id: 'product-detail-modal',close: () => modalClose('product-detail-modal') },
        ];
        for (const { id, close } of modals) {
            if ($id(id)?.classList.contains('active')) { close(); break; }
        }
        const anyUnitOpen = UNIT_PREFIXES.some(p =>
            $id(`${p}-unit-menu`)?.classList.contains('open')
        );
        if (anyUnitOpen) {
            _closeAllUnitMenus();
            document.removeEventListener('click', _onOutsideUnitClick);
        }
    });

    // Online/Offline
    window.addEventListener('offline', () => {
        updateOfflineBanner();
        showToast('Sem ligação — alterações guardadas localmente', 'error');
    });
    window.addEventListener('online', async () => {
        updateOfflineBanner();
        if (typeof reconnectNotas === 'function') reconnectNotas();
        await syncQueue();
    });

    // Re-render stock apenas ao cruzar o breakpoint desktop ↔ mobile (evita refetch ao abrir teclado/barra no telemóvel)
    let _resizeTimer   = null;
    let _lastIsDesktop = window.innerWidth >= 768;
    window.addEventListener('resize', () => {
        clearTimeout(_resizeTimer);
        _resizeTimer = setTimeout(() => {
            const nowDesktop = window.innerWidth >= 768;
            if (nowDesktop !== _lastIsDesktop) {
                _lastIsDesktop = nowDesktop;
                if ($id('view-search')?.classList.contains('active')) {
                    renderList(window._searchInputEl?.value || '', false);
                }
                if ($id('view-admin')?.classList.contains('active')) {
                    if (nowDesktop) {
                        $id('view-admin')?.classList.remove('admin-mob-detail');
                        _adminMobileActive = null;
                        switchAdminTab(ADMIN_TABS[_adminIdx] || 'workers', { skipHash: true });
                    } else {
                        _ensureAdminMobileMenu();
                    }
                }
            }
        }, 200);
    });

    // Renovação de token ao voltar ao foco — protege sessões longas no Android
    // quando a PWA fica em background e o setTimeout de 45min não disparou
    document.addEventListener('visibilitychange', async () => {
        if (document.visibilityState !== 'visible') return;
        if (!window._firebaseUser) return;
        const now = Date.now();
        // Renovar se o token expirou ou está a menos de 10min de expirar
        if (_authTokenExp - now < 10 * 60 * 1000) {
            try {
                _authToken = await window._firebaseUser.getIdToken(true);
                _authTokenExp = now + 3_500_000;
                _scheduleTokenRenewal(); // re-agenda o timer
            } catch(e) { console.warn('[Auth] falha ao renovar no visibilitychange:', e.message); }
        }
        // Reconectar notas em tempo real + sincronizar fila offline
        if (typeof reconnectNotas === 'function') reconnectNotas();
        if (navigator.onLine) syncQueue().catch(() => {});
    });

    // Background Sync
    if ('serviceWorker' in navigator && 'SyncManager' in window) {
        navigator.serviceWorker.ready.then(sw => {
            window._registerBackgroundSync = () => {
                sw.sync.register('hiperfrio-sync').catch(() => {});
            };
        }).catch(() => {});
    }
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', async e => {
            if (e.data?.type === 'SYNC_QUEUE') { await syncQueue(); }
            if (e.data?.type === 'SW_UPDATED') {
                // Nova versão do SW activou — recarrega a página para garantir
                // que CSS/JS em cache de memória são substituídos.
                // Evita loop: só recarrega uma vez por sessão.
                if (!sessionStorage.getItem('sw-reload-done')) {
                    sessionStorage.setItem('sw-reload-done', '1');
                    console.log('[SW] Nova versão activa, a recarregar...');
                    // Pequeno delay para toast aparecer se estiver visível
                    setTimeout(() => window.location.reload(), 200);
                }
            }
        });
    }

    // Confirm modal OK — desabilita durante operações async
    $id('confirm-modal-ok').onclick = async () => {
        const cb = confirmCallback;
        if (!cb) return;
        const btn = $id('confirm-modal-ok');
        const originalText = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'A processar...';
        closeConfirmModal();
        try { await cb(); }
        finally {
            btn.disabled = false;
            btn.textContent = originalText;
        }
    };

    // Delete confirm — chamado pelo openDeleteModal via _deleteProductCallback
    window._deleteProductCallback = async (id, item) => {
        if (!requireManagerAccess()) return;
        const cardEl = document.querySelector(`#stock-list [data-id="${CSS.escape(id)}"]`);
        if (cardEl && typeof motionDestructiveCollapse === 'function') {
            await new Promise(resolve => motionDestructiveCollapse(cardEl, resolve));
        }
        delete cache.stock.data[id];
        renderList(window._searchInputEl?.value || '', false);
        renderDashboard();
        showToast('Produto apagado');
        try {
            await apiFetch(`${BASE_URL}/stock/${id}.json`, { method:'DELETE' });
            // Só agora, com delete confirmado, registar a remoção.
            // Se DELETE caiu para queue offline (apiFetch → null sem lançar),
            // o movimento também vai para queue — ambos sincronizam juntos.
            if (item) registarMovimento('remocao', id, item.codigo, item.nome, item.quantidade || 0);
        } catch (e) {
            console.warn('deleteProduct erro:', e?.message || e);
            cache.stock.data[id] = item;
            renderList(window._searchInputEl?.value || '', false);
            renderDashboard();
            showToast('Erro ao apagar produto','error');
        }
    };

    // Form: Novo Produto
    $id('form-add')?.addEventListener('submit', async e => {
        e.preventDefault();
        if (!requireManagerAccess()) return;
        const btn    = e.target.querySelector('button[type=submit]');
        const codigo = $id('inp-codigo').value.trim().toUpperCase();
        const unidade = $id('inp-unidade').value || 'un';
        const payload = {
            nome:        $id('inp-nome').value.trim().toUpperCase(),
            localizacao: $id('inp-loc').value.trim().replace(/\s+/g,'').toUpperCase(),
            quantidade:  parseFloat($id('inp-qtd').value) || 0,
            unidade,
            notas:       $id('inp-notas')?.value.trim() || '',
            codigo,
        };
        if (unidade === 'kg') {
            const gMax   = parseFloat($id('inp-gas-max')?.value);
            const gAlert = parseFloat($id('inp-gas-alerta')?.value);
            if (!isNaN(gMax)   && gMax   > 0) payload.gasMax    = gMax;
            if (!isNaN(gAlert) && gAlert > 0) payload.gasAlerta = gAlert;
        }
        const doSave = async () => {
            btn.disabled = true;
            try {
                const res = await apiFetch(`${BASE_URL}/stock.json`, { method:'POST', body:JSON.stringify(payload) });
                if (!cache.stock.data) cache.stock.data = {};
                if (typeof _indexStockItem === 'function') _indexStockItem(payload);
                let newId = null;
                if (res) { const r = await res.json(); if (r?.name) { newId = r.name; cache.stock.data[newId] = payload; } }
                else { newId = `_tmp_${Date.now()}`; cache.stock.data[newId] = payload; }
                renderDashboard();
                setUnitSelector('inp', 'un');
                if (typeof motionButtonDone === 'function') await motionButtonDone(btn, 'Registado', { holdMs: 750, waitMs: 360 });
                showToast('Produto Registado!');
                nav('view-search');
                e.target.reset();
                if (newId && typeof motionArrive === 'function') {
                    requestAnimationFrame(() => {
                        const el = document.querySelector(`#stock-list [data-id="${CSS.escape(newId)}"]`);
                        if (el) motionArrive(el);
                    });
                }
            } catch(_e) { invalidateCache('stock'); if (typeof motionShake === 'function') motionShake(btn); showToast('Erro ao registar produto','error'); btn.disabled = false; }
        };
        checkDuplicateCodigo(codigo, doSave);
    });

    // Form: Lote
    $id('form-bulk')?.addEventListener('submit', async e => {
        e.preventDefault();
        if (!requireManagerAccess()) return;
        const btn    = e.target.querySelector('button[type=submit]');
        const codigo = $id('bulk-codigo').value.trim().toUpperCase();
        const zona   = $id('bulk-loc').value.trim().replace(/\s+/g,'').toUpperCase();
        const unidade = $id('bulk-unidade').value || 'un';
        const payload = {
            localizacao: zona,
            codigo,
            nome:       $id('bulk-nome').value.trim().toUpperCase(),
            quantidade: parseFloat($id('bulk-qtd').value) || 0,
            unidade,
            notas:      $id('bulk-notas')?.value.trim() || '',
        };
        if (unidade === 'kg') {
            const gMax   = parseFloat($id('bulk-gas-max')?.value);
            const gAlert = parseFloat($id('bulk-gas-alerta')?.value);
            if (!isNaN(gMax)   && gMax   > 0) payload.gasMax    = gMax;
            if (!isNaN(gAlert) && gAlert > 0) payload.gasAlerta = gAlert;
        }
        const doSave = async () => {
            btn.disabled = true;
            try {
                const res = await apiFetch(`${BASE_URL}/stock.json`, { method:'POST', body:JSON.stringify(payload) });
                if (!cache.stock.data) cache.stock.data = {};
                if (typeof _indexStockItem === 'function') _indexStockItem(payload);
                if (res) { const r = await res.json(); if (r?.name) cache.stock.data[r.name] = payload; }
                else { cache.stock.data[`_tmp_${Date.now()}`] = payload; }
                _bulkCount++;
                _updateBulkCounter();
                _saveZoneToHistory(zona);
                if (typeof motionButtonDone === 'function') motionButtonDone(btn, 'Adicionado', { holdMs: 650 });
                else btn.disabled = false;
                showToast(`${payload.codigo} adicionado ao lote!`);
                const codInp = $id('bulk-codigo');
                codInp.value = '';
                $id('bulk-nome').value   = '';
                $id('bulk-qtd').value    = '1';
                $id('bulk-notas').value  = '';
                codInp.focus();
                if (typeof motionFieldOk === 'function') motionFieldOk(codInp);
            } catch(_e) { invalidateCache('stock'); if (typeof motionShake === 'function') motionShake(btn); showToast('Erro ao adicionar ao lote','error'); btn.disabled = false; }
        };
        checkDuplicateCodigo(codigo, doSave);
    });

    // Form: Editar Produto
    $id('form-edit')?.addEventListener('submit', async e => {
        e.preventDefault();
        if (!requireManagerAccess()) return;
        const id      = $id('edit-id').value;
        const btn     = e.target.querySelector('button[type=submit]');
        const unidade = $id('edit-unidade').value || 'un';
        btn.disabled  = true;
        const updated = {
            codigo:      $id('edit-codigo').value.trim().toUpperCase(),
            nome:        $id('edit-nome').value.trim().toUpperCase(),
            localizacao: $id('edit-loc').value.trim().replace(/\s+/g,'').toUpperCase(),
            quantidade:  parseFloat($id('edit-qtd').value) || 0,
            unidade,
            notas:       $id('edit-notas')?.value.trim() || '',
        };
        if (unidade === 'kg') {
            const gMax   = parseFloat($id('edit-gas-max')?.value);
            const gAlert = parseFloat($id('edit-gas-alerta')?.value);
            updated.gasMax    = (!isNaN(gMax)   && gMax   > 0) ? gMax    : null;
            updated.gasAlerta = (!isNaN(gAlert) && gAlert > 0) ? gAlert  : null;
        } else {
            // Limpar campos de gás se unidade mudou de kg para outra
            updated.gasMax    = null;
            updated.gasAlerta = null;
        }
        // Imagem do produto — URL ou null
        const imgUrlVal = $id('edit-img-url')?.value.trim();
        updated.imgUrl = imgUrlVal || null;

        const _oldQtyEdit = cache.stock.data?.[id]?.quantidade ?? 0;
        const _oldStockCache = { ...cache.stock.data[id] }; // snapshot para rollback
        cache.stock.data[id] = { ...cache.stock.data[id], ...updated };
        if (typeof _indexStockItem === 'function') _indexStockItem(cache.stock.data[id]);
        if (typeof _invalidateSortedCache === 'function') _invalidateSortedCache();
        btn.textContent = 'A guardar...';
        modalClose('edit-modal');
        await renderList(window._searchInputEl?.value || '', false);
        const editedCard = document.querySelector(`#stock-list [data-id="${CSS.escape(id)}"] .sdc, #stock-list [data-id="${CSS.escape(id)}"] .item-card`);
        if (editedCard && typeof motionPulseRow === 'function') motionPulseRow(editedCard);
        try {
            await apiFetch(`${BASE_URL}/stock/${id}.json`, { method:'PATCH', body:JSON.stringify(updated) });
            // Só após PATCH confirmado: regista saída se a quantidade desceu.
            // Se foi queued (offline), apiFetch retorna null sem lançar — também
            // registamos porque o movimento vai para a mesma queue.
            if (updated.quantidade < _oldQtyEdit) {
                registarMovimento('saida_manual', id, updated.codigo, updated.nome, _oldQtyEdit - updated.quantidade);
            }
            showToast('Produto atualizado!');
        } catch (e) {
            console.warn('editProduct:', e?.message||e);
            // Rollback do cache — PATCH falhou mesmo online
            cache.stock.data[id] = _oldStockCache;
            invalidateCache('stock');
            renderList(window._searchInputEl?.value || '', true);
            showToast('Erro ao guardar alterações','error');
        }
        finally { btn.disabled = false; btn.textContent = 'Guardar Alterações'; }
    });

    // Form: Funcionário
    $id('form-worker')?.addEventListener('submit', async e => {
        e.preventDefault();
        if (!requireManagerAccess()) return;
        const btn  = e.target.querySelector('button[type=submit]');
        const nome = $id('worker-name').value.trim().toUpperCase();
        if (!nome) { if (typeof motionShake === 'function') motionShake($id('worker-name')); return; }
        try {
            const res = await apiFetch(`${BASE_URL}/funcionarios.json`, { method:'POST', body:JSON.stringify({nome}) });
            if (!cache.funcionarios.data) cache.funcionarios.data = {};
            let newWid = null;
            if (res) { const r = await res.json(); if (r?.name) { newWid = r.name; cache.funcionarios.data[newWid] = {nome}; } }
            else { newWid = `_tmp_${Date.now()}`; cache.funcionarios.data[newWid] = {nome}; }
            $id('worker-name').value = '';
            if (typeof motionButtonDone === 'function') motionButtonDone(btn, 'Adicionado', { holdMs: 800 });
            await renderWorkers();
            if (newWid && typeof motionArrive === 'function') {
                const row = document.querySelector(`#workers-list [data-worker-id="${CSS.escape(newWid)}"]`);
                if (row) motionArrive(row);
            }
            showToast('Funcionário adicionado');
        } catch(_e) { invalidateCache('funcionarios'); if (typeof motionShake === 'function') motionShake(btn); showToast('Erro ao adicionar funcionário','error'); }
    });

    // Form: Registar Ferramenta
    $id('form-tool-reg')?.addEventListener('submit', async e => {
        e.preventDefault();
        if (!requireManagerAccess()) return;
        const rawNum = ($id('reg-tool-num')?.value || '').replace(/\D/g, '');
        let   nome   = $id('reg-tool-name').value.trim().toUpperCase();
        const btn = e.target.querySelector('button[type=submit]');
        if (!nome) {
            showToast('Nome obrigatório', 'error');
            if (typeof motionShake === 'function') motionShake($id('reg-tool-name'));
            $id('reg-tool-name')?.focus();
            return;
        }

        let numero = rawNum;
        if (numero && (numero.length < 3 || numero.length > 4)) {
            showToast('O nº da ferramenta deve ter 3 ou 4 dígitos', 'error');
            if (typeof motionShake === 'function') motionShake($id('reg-tool-num'));
            $id('reg-tool-num')?.focus();
            return;
        }
        if (!numero) {
            const parsed = _parseToolIdentity({ nome });
            if (parsed.numero) {
                numero = parsed.numero;
                if (parsed.nome) nome = parsed.nome;
            }
        } else {
            const cleaned = _parseToolIdentity({ numero, nome });
            if (cleaned.nome) nome = cleaned.nome;
        }

        if (numero) {
            const dup = _findDuplicateToolNum(numero);
            if (dup) {
                showToast(`Já existe uma ferramenta com o nº ${numero} (${_toolDisplayLabel(dup.tool)})`, 'error');
                if (typeof motionShake === 'function') motionShake($id('reg-tool-num'));
                $id('reg-tool-num')?.focus();
                return;
            }
        }

        const payload = { nome, numero: numero || '', status: 'disponivel' };
        try {
            const res = await apiFetch(`${BASE_URL}/ferramentas.json`, { method: 'POST', body: JSON.stringify(payload) });
            if (!cache.ferramentas.data) cache.ferramentas.data = {};
            let newTid = null;
            if (res) { const r = await res.json(); if (r?.name) { newTid = r.name; cache.ferramentas.data[newTid] = payload; } }
            else { newTid = `_tmp_${Date.now()}`; cache.ferramentas.data[newTid] = payload; }
            if ($id('reg-tool-num')) $id('reg-tool-num').value = '';
            $id('reg-tool-name').value = '';
            if (typeof motionButtonDone === 'function') motionButtonDone(btn, 'Registada', { holdMs: 800 });
            await renderAdminTools(); renderTools(); renderDashboard();
            if (newTid && typeof motionArrive === 'function') {
                const row = document.querySelector(`#admin-tools-list [data-tool-id="${CSS.escape(newTid)}"]`);
                if (row) motionArrive(row);
            }
            showToast(numero ? `Ferramenta #${numero} registada` : 'Ferramenta registada');
        } catch(_e) { invalidateCache('ferramentas'); showToast('Erro ao registar ferramenta', 'error'); }
    });

    // Form: Editar Ferramenta
    $id('form-edit-tool')?.addEventListener('submit', async e => {
        e.preventDefault();
        await saveEditTool();
    });

    // Desktop layout — o CSS gere sidebar e main-content via media query
    // Aqui apenas gerimos o fab-add que o CSS não controla
    function applyDesktopLayout() {
        const isDesktop = window.innerWidth >= 768;
        const fab = $id('fab-add');
        if (fab) fab.style.display = isDesktop ? 'none' : '';
    }
    applyDesktopLayout();
    window.addEventListener('resize', applyDesktopLayout);
});

// REGISTO PWA
// ATENÇÃO: estas duas constantes TÊM de subir em cada bump de versão.
// SW_EXPECTED_VERSION deve bater certo com SW_VERSION em sw.js, senão o
// client deteta sempre "SW desactualizado" e fica em loop de update.
// SW_SCRIPT_URL tem de mudar de query string ou o browser não re-baixa o SW.
const SW_EXPECTED_VERSION = 'hiperfrio-v7.04';
const SW_SCRIPT_URL = 'sw.js?v=7.04';

if ('serviceWorker' in navigator) {
    // Forçar limpeza de SW desactualizados
    /* preserva o SW actual */
    // Limpar todas as caches
    /* preserva cache do SW activo */
    window.addEventListener('load', () => {
        // 1 — Regista o SW novo
        navigator.serviceWorker.register(SW_SCRIPT_URL)
            .then(reg => {
                reg.update().catch(() => {});
                // 2 — Verifica se o SW activo é a versão correcta
                // Se for uma versão antiga (cache-first), força update imediato
                if (reg.active) {
                    const msgChannel = new MessageChannel();
                    msgChannel.port1.onmessage = e => {
                        if (e.data && e.data.version !== SW_EXPECTED_VERSION) {
                            console.warn('SW desactualizado — a forçar update...');
                            reg.update().then(() => {
                                // Após update, recarrega para aplicar
                                navigator.serviceWorker.addEventListener('controllerchange', () => {
                                    window.location.reload();
                                }, { once: true });
                            });
                        }
                    };
                    reg.active.postMessage({ type: 'GET_VERSION' }, [msgChannel.port2]);
                }
            })
            .catch(e => console.warn('PWA SW erro:', e));

        // 3 — Se o SW mudar enquanto a app está aberta, recarrega automaticamente
        let swRefreshing = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (!swRefreshing) {
                swRefreshing = true;
                window.location.reload();
            }
        });
    });
}


// ── Calculadora de Stock por Peso ─────────────────────────────────────────

function openWeightCalc() {
    weightCalcReset();
    modalOpen('weight-calc-modal');
    focusModal('weight-calc-modal');
    setTimeout(() => $id('wc-sample-units').focus(), 120);
}

function weightCalcReset() {
    ['wc-sample-units','wc-sample-weight','wc-total-weight'].forEach(id => {
        const el = $id(id);
        if (el) el.value = '';
    });
    $id('wc-unit-weight').textContent = '';
    $id('wc-result').style.display = 'none';
}

function weightCalcUpdate() {
    const sampleUnits  = parseFloat($id('wc-sample-units').value);
    const sampleWeight = parseFloat($id('wc-sample-weight').value);
    const totalWeight  = parseFloat($id('wc-total-weight').value);

    const unitWeightEl = $id('wc-unit-weight');
    const resultEl     = $id('wc-result');
    const resultValEl  = $id('wc-result-value');
    const resultSubEl  = $id('wc-result-sub');

    // Mostrar peso por unidade
    if (sampleUnits > 0 && sampleWeight > 0) {
        const unitGrams = sampleWeight / sampleUnits;
        unitWeightEl.textContent = `≈ ${unitGrams % 1 === 0 ? unitGrams : unitGrams.toFixed(2)} g por unidade`;
    } else {
        unitWeightEl.textContent = '';
    }

    // Calcular resultado
    if (sampleUnits > 0 && sampleWeight > 0 && totalWeight > 0) {
        const unitGrams = sampleWeight / sampleUnits;
        const units     = totalWeight / unitGrams;
        const rounded   = Math.round(units);
        const exact     = units % 1 === 0;

        resultValEl.textContent = rounded.toLocaleString('pt-PT');
        resultSubEl.textContent = exact
            ? `${totalWeight}g ÷ ${unitGrams % 1 === 0 ? unitGrams : unitGrams.toFixed(2)}g = ${rounded} unidades exactas`
            : `${totalWeight}g ÷ ${unitGrams.toFixed(2)}g = ${units.toFixed(2)} → arredondado para ${rounded}`;
        resultEl.style.display = 'flex';
    } else {
        resultEl.style.display = 'none';
    }
}

// ─── Web Share Target: processar PDF partilhado de outra app ────────────────
// Fluxo: Android partilha PDF → SW intercepta POST → redirige para ?share=ready
// → bootApp chama esta função → pede o ficheiro ao SW → pergunta ao utilizador
// se é Guia ou Encomenda → chama a pipeline correspondente.
async function _handleSharedPdf() {
    // Limpa o parâmetro da URL para não re-disparar em refresh
    if (window.history?.replaceState) {
        window.history.replaceState({}, '', location.pathname);
    }

    if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) {
        // Primeiro boot após instalação ainda não tem controller. Raro mas
        // acontece — avisa o utilizador em vez de silenciosamente ignorar.
        console.warn('[share] sem service worker activo');
        showToast('Partilha não disponível — tenta novamente daqui a uns segundos', 'error');
        return;
    }

    // Pedir o ficheiro ao SW via MessageChannel
    const file = await new Promise((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = (ev) => resolve(ev.data?.file || null);
        navigator.serviceWorker.controller.postMessage(
            { type: 'GET_SHARED_FILE' },
            [ch.port2]
        );
        // Fallback timeout
        setTimeout(() => resolve(null), 3000);
    });

    if (!file) {
        showToast('Ficheiro partilhado expirou ou não foi recebido', 'error');
        return;
    }

    // Pergunta ao utilizador que tipo de documento é
    const tipo = await _askShareType();
    if (!tipo) return; // cancelou

    // Monta um input fake que tem .files[0] e .value — as pipelines existentes
    // esperam um <input type=file> mas nós só precisamos destes 2 atributos.
    const dt = new DataTransfer();
    dt.items.add(file);
    const fakeInp = { files: dt.files, value: '' };

    if (tipo === 'guia')      await guiaImportPdf(fakeInp);
    else if (tipo === 'enc')  await encImportPdf(fakeInp);
}

// Modal simples que pergunta "Guia ou Encomenda?" e devolve 'guia' / 'enc' / null
function _askShareType() {
    return new Promise((resolve) => {
        const overlay = $el('div', { className: 'modal-overlay active share-type-modal' });
        overlay.innerHTML = `
            <div class="modal-content" style="max-width:380px">
                <div class="modal-header">
                    <span class="modal-icon">${ico('file-text', { size: 20, strokeWidth: 2 })}</span>
                    <h3 class="modal-title">PDF partilhado — que tipo?</h3>
                </div>
                <div style="padding:8px 4px 20px;display:flex;flex-direction:column;gap:10px">
                    <button class="btn-primary" data-choice="guia" style="padding:14px;font-size:0.95rem">
                        ${ico('file-text', { size: 16, strokeWidth: 2 })} Guia Técnica
                    </button>
                    <button class="btn-primary" data-choice="enc" style="padding:14px;font-size:0.95rem;background:#059669">
                        ${ico('box', { size: 16, strokeWidth: 2 })} Encomenda
                    </button>
                    <button class="btn-cancel" data-choice="cancel" style="padding:12px;font-size:0.88rem">Cancelar</button>
                </div>
            </div>`;
        document.body.appendChild(overlay);
        overlay.addEventListener('click', (ev) => {
            const b = ev.target.closest('[data-choice]');
            if (!b) return;
            const choice = b.dataset.choice;
            overlay.remove();
            resolve(choice === 'cancel' ? null : choice);
        });
    });
}
