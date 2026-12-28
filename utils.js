// ─────────────────────────────────────────────────────────────────────────────
// utils.js — Hiperfrio v6.61
// Fase 1 da modularização: utilitários puros sem dependências externas.
// Carrega ANTES de auth.js e app.js.
//
// BASE_URL está aqui para ser acessível a auth.js e app.js.
// ─────────────────────────────────────────────────────────────────────────────

// NOTA DE SEGURANÇA: a apiKey do Firebase é pública por design.
// A protecção real é feita pelas Firebase Security Rules (exigem Anonymous Auth).
const BASE_URL = "https://stock-f477e-default-rtdb.europe-west1.firebasedatabase.app";

// Contém:
//   • Constantes SVG
//   • Helpers DOM ($id, $el, modalOpen, modalClose, focusModal)
//   • Recuperação de IndexedDB corrompido
//   • _calcDias, _debounce, _fetchWithTimeout
//   • Lazy loading de XLSX
//   • escapeHtml, showToast, formatDate, fmtQty
//   • toggleMenu, avatar dropdown
//   • UNITS, UNIT_SHORT, selectUnit, setUnitSelector, toggleUnitMenu
// ─────────────────────────────────────────────────────────────────────────────

// ── SVG CONSTANTS — delegados para icons.js (compatibilidade total) ───────────
const SVG_EDIT   = ico('edit',    { size: 13, strokeWidth: 2 });
const SVG_DEL    = ico('trash',   { size: 13, strokeWidth: 2 });
const SVG_CHECK  = ico('check',   { size: 11, strokeWidth: 3, color: 'white' });
const SVG_ARROW  = ico('arrow-right', { size: 14, strokeWidth: 2.4 });
const SVG_USER   = ico('user',    { size: 12, strokeWidth: 1.9 });
const SVG_CAL    = ico('calendar',{ size: 12, strokeWidth: 1.9 });
const SVG_MAP    = ico('map',     { size: 12, strokeWidth: 2 });
const SVG_SEARCH = ico('search',  { size: 14, strokeWidth: 2.2 });
const SVG_SPIN   = ico('refresh', { size: 14, strokeWidth: 2.2, style: 'animation:dash-spin .7s linear infinite' });

// ── DOM HELPERS ───────────────────────────────────────────────────────────────

/** Atalho para document.getElementById */
const $id = id => document.getElementById(id);

/** Cria um elemento e aplica propriedades de uma só vez.
 *  Exemplo: $el('div', { className: 'card', textContent: 'Olá' }) */
function $el(tag, props = {}) {
    const el = document.createElement(tag);
    Object.assign(el, props);
    return el;
}

/** Abre um modal: adiciona 'active' e foca o primeiro elemento focável */
function modalOpen(id) {
    $id(id)?.classList.add('active');
    focusModal(id);
}

/** Fecha um modal: remove 'active' */
function modalClose(id) {
    $id(id)?.classList.remove('active');
}

/** Foca o primeiro elemento interactivo dentro de um modal */
function focusModal(id) {
    const modal = $id(id);
    if (!modal) return;
    const focusable = modal.querySelector('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])');
    if (focusable) setTimeout(() => focusable.focus(), 50);
}

// ── Recuperação automática de IndexedDB corrompido ────────────────────────────
(function _guardIDB() {
    const _origOpen = indexedDB.open.bind(indexedDB);
    indexedDB.open = function(name, version) {
        const req = _origOpen(name, version);
        req.addEventListener('error', function(e) {
            if (e.target?.error?.name === 'UnknownError') {
                console.warn('[IDB] corrupção detectada, a limpar e recarregar...');
                Promise.all([
                    'caches' in window ? caches.keys().then(ks => Promise.all(ks.map(k => caches.delete(k)))) : Promise.resolve(),
                    'serviceWorker' in navigator ? navigator.serviceWorker.getRegistrations().then(regs => Promise.all(regs.map(r => r.unregister()))) : Promise.resolve(),
                    indexedDB.databases ? indexedDB.databases().then(dbs => Promise.all(dbs.map(db => indexedDB.deleteDatabase(db.name)))) : Promise.resolve(),
                ]).then(() => window.location.reload(true));
            }
        });
        return req;
    };
})();

// ── _calcDias — dias de calendário entre dois pontos ─────────────────────────
// tsEnd opcional — se omitido usa hoje. Conta 1 dia a partir das 00:00.
function _calcDias(tsOrStr, tsEnd) {
    if (!tsOrStr) return 0;
    let origem;
    if (typeof tsOrStr === 'string') {
        if (tsOrStr.includes('T') || tsOrStr.includes(' ')) {
            const dt = new Date(tsOrStr);
            origem = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
        } else {
            const [y, m, d] = tsOrStr.split('-').map(Number);
            origem = new Date(y, m - 1, d);
        }
    } else {
        const dt = new Date(tsOrStr);
        origem = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
    }
    if (isNaN(origem.getTime())) return 0;
    const fim = tsEnd ? new Date(tsEnd) : new Date();
    const fimZero = new Date(fim.getFullYear(), fim.getMonth(), fim.getDate());
    return Math.max(0, Math.round((fimZero - origem) / 86400000));
}

// ── _debounce — função utilitária centralizada ────────────────────────────────
function _debounce(fn, ms = 300) {
    let timer;
    return (...args) => {
        clearTimeout(timer);
        timer = setTimeout(() => fn(...args), ms);
    };
}

// ── _fetchWithTimeout — evita botões bloqueados se a API não responder ─────────
function _fetchWithTimeout(url, opts, timeoutMs = 30000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return fetch(url, { ...opts, signal: controller.signal })
        .finally(() => clearTimeout(timer));
}

// ── Lazy loading de XLSX (~1 MB) — só carrega quando necessário ───────────────
function _loadScript(src) {
    return new Promise((resolve, reject) => {
        const s = $el('script');
        s.src = src; s.onload = resolve; s.onerror = reject;
        document.head.appendChild(s);
    });
}
function _loadStyle(href) {
    return new Promise((resolve, reject) => {
        const l = document.createElement('link');
        l.rel = 'stylesheet';
        l.href = href;
        l.onload = resolve; l.onerror = reject;
        document.head.appendChild(l);
    });
}
let _xlsxLoading = null;
async function loadXlsx() {
    if (typeof XLSX !== 'undefined') return;
    if (!_xlsxLoading) _xlsxLoading = _loadScript('https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js');
    await _xlsxLoading;
}

// Chart.js (~70 KB gzip) — só carrega ao entrar em Relatórios
let _chartLoading = null;
async function loadChart() {
    if (typeof Chart !== 'undefined') return;
    if (!_chartLoading) _chartLoading = _loadScript('https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js');
    await _chartLoading;
}

// Leaflet + MarkerCluster (~50 KB gzip + 3 CSS) — só carrega ao abrir o mapa de PATs
let _leafletLoading = null;
async function loadLeaflet() {
    if (typeof L !== 'undefined' && L.markerClusterGroup) return;
    if (!_leafletLoading) _leafletLoading = (async () => {
        // CSS em paralelo (não bloqueiam entre si)
        await Promise.all([
            _loadStyle('https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css'),
            _loadStyle('https://cdnjs.cloudflare.com/ajax/libs/leaflet.markercluster/1.5.3/MarkerCluster.min.css'),
            _loadStyle('https://cdnjs.cloudflare.com/ajax/libs/leaflet.markercluster/1.5.3/MarkerCluster.Default.min.css'),
        ]).catch(() => {}); // CSS em falha não é fatal
        // JS sequencial — markercluster depende de L
        await _loadScript('https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js');
        await _loadScript('https://cdnjs.cloudflare.com/ajax/libs/leaflet.markercluster/1.5.3/leaflet.markercluster.min.js');
    })();
    await _leafletLoading;
}

// ── XSS — escapar sempre dados do utilizador ──────────────────────────────────
function escapeHtml(str) {
    if (str == null) return '';
    return String(str)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ── Toast de feedback ─────────────────────────────────────────────────────────
function showToast(msg, type = 'success', opts = null) {
    const container = $id('toast-container');
    if (!container) return;
    const t = $el('div', { className: 'toast' });
    if (type === 'error') t.style.borderLeftColor = 'var(--danger)';
    else if (type === 'info') t.style.borderLeftColor = 'var(--primary)';
    const icon = $el('span');
    icon.style.cssText = 'display:inline-flex;align-items:center;flex-shrink:0';
    icon.innerHTML = type === 'error'
        ? ico('alert-circle', { size: 16, strokeWidth: 2.2, color: 'var(--danger)' })
        : type === 'info'
            ? ico('info', { size: 16, strokeWidth: 2.2, color: 'var(--primary)' })
            : ico('check-circle', { size: 16, strokeWidth: 2.2, color: 'var(--success)' });
    const text = $el('span', { className: 'toast-msg' });
    text.textContent = msg;
    t.appendChild(icon);
    t.appendChild(text);

    const hasUndo = !!(opts && typeof opts.onUndo === 'function');
    const ttl = (opts && opts.duration) || (hasUndo ? 4500 : 3000);
    let dismissed = false;
    const dismiss = () => {
        if (dismissed) return;
        dismissed = true;
        t.classList.add('toast-out');
        setTimeout(() => t.remove(), 240);
    };

    if (hasUndo) {
        const btn = $el('button', {
            type: 'button',
            className: 'toast-undo-btn',
            textContent: opts.undoLabel || 'Desfazer',
        });
        btn.addEventListener('click', () => {
            btn.disabled = true;
            dismiss();
            try { opts.onUndo(); } catch (e) { console.warn('[Toast] undo erro:', e?.message); }
        });
        t.appendChild(btn);
    }

    container.appendChild(t);
    setTimeout(dismiss, ttl);
}

// ── Formatar data ISO para pt-PT ──────────────────────────────────────────────
function formatDate(iso) {
    if (!iso) return 'Data desconhecida';
    const d = new Date(iso), pad = n => String(n).padStart(2, '0');
    return `${pad(d.getDate())}/${pad(d.getMonth()+1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ── Indicador de refresh ──────────────────────────────────────────────────────
function setRefreshSpinning(s) { $id('btn-refresh')?.classList.toggle('spinning', s); }

// ── Menu lateral ──────────────────────────────────────────────────────────────
function toggleMenu() {
    $id('side-menu').classList.toggle('open');
    $id('menu-overlay')?.classList.toggle('active');
}

// ── Avatar dropdown (header) ──────────────────────────────────────────────────
function toggleAvatarMenu() {
    const dd = $id('avatar-dropdown');
    if (!dd) return;
    const isOpen = dd.classList.contains('open');
    isOpen ? closeAvatarMenu() : dd.classList.add('open');
}
function closeAvatarMenu() {
    $id('avatar-dropdown')?.classList.remove('open');
}
// Fecha ao clicar fora
document.addEventListener('click', function(e) {
    const wrap = $id('header-avatar-wrap');
    if (wrap && !wrap.contains(e.target)) closeAvatarMenu();
});

// ── Unidades de medida ────────────────────────────────────────────────────────
// Fonte única de verdade — adicionar aqui para afectar toda a app
const UNITS = [
    { value: 'un', label: 'Unidade',      short: 'Unidade' },
    { value: 'kg', label: 'Quilos (kg)',  short: 'kg'      },
    { value: 'L',  label: 'Litros (L)',   short: 'Litros'  },
    { value: 'm',  label: 'Metros (m)',   short: 'm'       },
    { value: 'm2', label: 'Metros² (m²)', short: 'm²'      },
];
const UNIT_SHORT    = Object.fromEntries(UNITS.map(u => [u.value, u.short]));
const UNIT_PREFIXES = ['inp', 'bulk', 'edit'];

/** Formata quantidade — só mostra unidade se não for "un" */
function fmtQty(quantidade, unidade) {
    const qty = quantidade ?? 0;
    if (!unidade || unidade === 'un') return String(qty);
    return `${qty} ${UNIT_SHORT[unidade] || unidade}`;
}

// Fecha todos os menus de unidade abertos
function _closeAllUnitMenus() {
    UNIT_PREFIXES.forEach(p => {
        $id(`${p}-unit-menu`)?.classList.remove('open');
        $id(`${p}-unit-btn`)?.classList.remove('active');
    });
}

// Listener nomeado para poder ser removido com segurança
function _onOutsideUnitClick(e) {
    const isInsideAny = UNIT_PREFIXES.some(p =>
        $id(`${p}-unit-wrap`)?.contains(e.target)
    );
    if (!isInsideAny) {
        _closeAllUnitMenus();
        document.removeEventListener('click', _onOutsideUnitClick);
    }
}

function toggleUnitMenu(prefix) {
    const menu   = $id(`${prefix}-unit-menu`);
    const btn    = $id(`${prefix}-unit-btn`);
    const isOpen = menu.classList.contains('open');
    _closeAllUnitMenus();
    document.removeEventListener('click', _onOutsideUnitClick);
    if (!isOpen) {
        menu.classList.add('open');
        btn.classList.add('active');
        setTimeout(() => document.addEventListener('click', _onOutsideUnitClick), 0);
    }
}

function selectUnit(prefix, unit) {
    $id(`${prefix}-unidade`).value = unit;
    const label = $id(`${prefix}-unit-label`);
    if (label) label.textContent = UNIT_SHORT[unit] || unit;
    document.querySelectorAll(`#${prefix}-unit-menu .unit-option`).forEach(btn => {
        btn.classList.toggle('active', btn.dataset.unit === unit);
    });
    const gasFields = $id(`${prefix}-gas-fields`);
    if (gasFields) gasFields.style.display = unit === 'kg' ? '' : 'none';
    $id(`${prefix}-unit-menu`)?.classList.remove('open');
    $id(`${prefix}-unit-btn`)?.classList.remove('active');
}

function setUnitSelector(prefix, unit) {
    const val = unit || 'un';
    $id(`${prefix}-unidade`).value = val;
    const label = $id(`${prefix}-unit-label`);
    if (label) label.textContent = UNIT_SHORT[val] || val;
    document.querySelectorAll(`#${prefix}-unit-menu .unit-option`).forEach(btn => {
        btn.classList.toggle('active', btn.dataset.unit === val);
    });
    const gasFields = $id(`${prefix}-gas-fields`);
    if (gasFields) gasFields.style.display = val === 'kg' ? '' : 'none';
}

// ── Visualizador de imagem (lightbox) ─────────────────────────────────────────
// openImageViewer(url, titulo?, ref?) — mostra a imagem inteira, a ecrã completo.
//   • Toque/clique na imagem → amplia (e volta ao normal). Ampliada, desloca-se
//     com o dedo/rato. (A página bloqueia o zoom com dois dedos, daí o toque.)
//   • Fecha com ✕, toque fora da imagem, Esc ou o botão "voltar" do telemóvel.
let _imgViewer = null;

function openImageViewer(url, titulo = '', ref = '') {
    if (!url || _imgViewer) return;

    const ov = document.createElement('div');
    ov.className = 'imgv';
    ov.setAttribute('role', 'dialog');
    ov.setAttribute('aria-modal', 'true');
    ov.setAttribute('aria-label', titulo || 'Imagem do produto');

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'imgv-close';
    closeBtn.setAttribute('aria-label', 'Fechar');
    closeBtn.innerHTML = ico('close', { size: 20, strokeWidth: 2.4 });
    closeBtn.onclick = closeImageViewer;

    const stage = document.createElement('div');
    stage.className = 'imgv-stage';
    stage.addEventListener('click', e => { if (e.target === stage) closeImageViewer(); });   // toque fora da imagem

    const img = document.createElement('img');
    img.className = 'imgv-img';
    img.alt = titulo || '';
    img.draggable = false;
    img.onerror = () => {
        img.remove();
        const err = document.createElement('div');
        err.className = 'imgv-err';
        err.textContent = 'Não foi possível carregar a imagem.';
        stage.appendChild(err);
    };
    img.addEventListener('click', e => {
        e.stopPropagation();
        const r  = img.getBoundingClientRect();
        const fx = r.width  ? (e.clientX - r.left) / r.width  : 0.5;
        const fy = r.height ? (e.clientY - r.top)  / r.height : 0.5;
        const zoomed = ov.classList.toggle('imgv-zoomed');
        if (zoomed) {
            // centra a zona onde tocaste
            requestAnimationFrame(() => {
                stage.scrollLeft = fx * img.offsetWidth  - stage.clientWidth  / 2;
                stage.scrollTop  = fy * img.offsetHeight - stage.clientHeight / 2;
            });
        } else {
            stage.scrollLeft = 0; stage.scrollTop = 0;
        }
    });
    img.src = url;
    stage.appendChild(img);

    ov.appendChild(closeBtn);
    ov.appendChild(stage);

    if (titulo || ref) {
        const cap = document.createElement('div');
        cap.className = 'imgv-cap';
        if (titulo) { const t = document.createElement('strong'); t.textContent = titulo; cap.appendChild(t); }
        if (ref)    { const s = document.createElement('span');   s.textContent = 'REF: ' + String(ref).toUpperCase(); cap.appendChild(s); }
        ov.appendChild(cap);
    }

    const v = {
        ov,
        prevFocus:    document.activeElement,
        prevOverflow: document.body.style.overflow,
        pushed:       false,
        onKey: e => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); closeImageViewer(); } },
        onPop: () => _imgViewerTeardown(),
    };
    _imgViewer = v;
    document.body.appendChild(ov);
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', v.onKey, true);

    // O botão "voltar" do telemóvel fecha o visualizador em vez de sair da página
    try { history.pushState({ imgViewer: true }, ''); v.pushed = true; } catch (_) {}
    window.addEventListener('popstate', v.onPop);

    setTimeout(() => closeBtn.focus(), 30);
}

function _imgViewerTeardown() {
    const v = _imgViewer;
    if (!v) return;
    _imgViewer = null;
    document.removeEventListener('keydown', v.onKey, true);
    window.removeEventListener('popstate', v.onPop);
    v.ov.remove();
    document.body.style.overflow = v.prevOverflow;
    try { v.prevFocus?.focus?.(); } catch (_) {}
}

function closeImageViewer() {
    if (!_imgViewer) return;
    // fecha pela história (→ popstate → teardown) para não deixar entradas a mais
    if (_imgViewer.pushed && history.state && history.state.imgViewer) history.back();
    else _imgViewerTeardown();
}
