// ─────────────────────────────────────────────────────────────────────────────
// stock.js — Gestão Armazém v6.96
// Gestão de stock: cards limpos (mobile + desktop) sem botões +/-,
// abertura do produto para consulta/edição, filtros rápidos, pesquisa sem
// acentos e multi-palavra, ordenação, gravação atómica (para PATs/Encomendas)
// e exportação CSV.
// Carrega DEPOIS de reports.js e ANTES de tools.js, pats.js.
//
// Dependências:
//   utils.js   → BASE_URL, $id, $el, fmtQty, UNIT_SHORT, escapeHtml, showToast,
//                modalOpen, modalClose, focusModal, openImageViewer,
//                setRefreshSpinning
//   auth.js    → currentRole, requireManagerAccess, authUrl
//   reports.js → registarMovimento
//   app.js     → cache, fetchCollection, invalidateCache, apiFetch,
//                renderDashboard, openConfirmModal, openDeleteModal,
//                openEditModal, nav
// ─────────────────────────────────────────────────────────────────────────────

// ORDENAÇÃO E FILTROS DO STOCK
let _stockSort         = 'recente'; // 'recente' | 'nome' | 'ref' | 'qtd-asc' | 'qtd-desc' | 'local'
let _stockFilter       = 'all';     // 'all' | 'stock' | 'zero' | 'nolocal'
let _desktopFilter     = 'all';     // alias mantido sincronizado com _stockFilter
let _zeroFilterActive  = false;     // alias mantido sincronizado com _stockFilter === 'zero'
let _pendingZeroFilter = false;     // activado pelo Dashboard antes de nav('view-search')
let _bulkCount         = 0;         // contador de produtos adicionados no lote actual

const _STOCK_LOW_THRESHOLD = 5;

const _STK_PIN_SVG        = ico('map-pin',       { size: 11, weight: 'filled' });
const _STK_CHEV_SVG       = ico('chevron-right', { size: 15, strokeWidth: 2.2 });
const _STK_SWIPE_EDIT_SVG = ico('edit',          { size: 20, strokeWidth: 2.2 });
const _STK_SWIPE_DEL_SVG  = ico('trash',         { size: 20, strokeWidth: 2.2 });

// Normaliza texto para pesquisa sem acentos e case-insensitive
function _normStockText(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim();
}

// Formata quantidade separando número principal e unidade discreta
function _fmtQtyPartsHtml(quantidade, unidade) {
    const qty  = quantidade ?? 0;
    const unit = (unidade && unidade !== 'un') ? (UNIT_SHORT[unidade] || unidade) : 'un';
    return `<span class="stk-qty-num">${escapeHtml(String(qty))}</span><span class="stk-qty-unit">${escapeHtml(unit)}</span>`;
}

// Oculta na grelha notas automáticas de importação (continuam visíveis ao abrir o produto)
function _isAutoImportNote(notas) {
    return /^importado\s+do\s+excel\b/i.test(String(notas || '').trim());
}

function _syncSortSelect() {
    const sel = $id('sort-select');
    if (sel && sel.value !== _stockSort) sel.value = _stockSort;
}

function setStockSort(val) {
    _stockSort = val;
    _syncSortSelect();
    renderList(window._searchInputEl?.value || '', false);
}

function setStockFilter(filter) {
    _stockFilter      = filter || 'all';
    _desktopFilter    = _stockFilter;
    _zeroFilterActive = _stockFilter === 'zero';
    renderList(window._searchInputEl?.value || '', false);
}

function getSortedEntries(entries) {
    const copy = [...entries];
    switch (_stockSort) {
        case 'nome':     return copy.sort((a, b) => (a[1].nome || '').localeCompare(b[1].nome || '', 'pt', { numeric: true }));
        case 'ref':      return copy.sort((a, b) => {
            const ra = String(a[1].codigo || '').trim(), rb = String(b[1].codigo || '').trim();
            if (!ra && !rb) return 0;
            if (!ra) return 1;
            if (!rb) return -1;
            return ra.localeCompare(rb, 'pt', { numeric: true, sensitivity: 'base' });
        });
        case 'qtd-asc':  return copy.sort((a, b) => (a[1].quantidade || 0) - (b[1].quantidade || 0));
        case 'qtd-desc': return copy.sort((a, b) => (b[1].quantidade || 0) - (a[1].quantidade || 0));
        case 'local':    return copy.sort((a, b) => (a[1].localizacao || '').localeCompare(b[1].localizacao || '', 'pt'));
        default:         return copy.reverse(); // mais recente primeiro
    }
}

// Cache do sort — reutiliza o array ordenado enquanto dados + modo não mudam.
let _sortedCache    = null;
let _sortedCacheKey = '';
function _getSortedEntriesCached(entries) {
    const key = `${cache.stock.lastFetch}|${_stockSort}|${entries.length}`;
    if (_sortedCache && _sortedCacheKey === key) return _sortedCache;
    _sortedCache    = getSortedEntries(entries);
    _sortedCacheKey = key;
    return _sortedCache;
}
function _invalidateSortedCache() { _sortedCache = null; _sortedCacheKey = ''; }

// ── Histórico de zonas para o Lote ──────────────────────────────────────────
const ZONE_HISTORY_KEY = 'hiperfrio-zone-history';
function _loadZoneHistory() {
    try {
        const parsed = JSON.parse(localStorage.getItem(ZONE_HISTORY_KEY) || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch(_e) {
        localStorage.removeItem(ZONE_HISTORY_KEY);
        return [];
    }
}
function _saveZoneToHistory(zona) {
    if (!zona) return;
    const hist = _loadZoneHistory();
    const updated = [zona, ...hist.filter(z => z !== zona)].slice(0, 8);
    try { localStorage.setItem(ZONE_HISTORY_KEY, JSON.stringify(updated)); }
    catch(e) { console.warn('[Stock] falha a guardar histórico de zonas:', e?.message); }
    _refreshZoneDatalist();
}
function _refreshZoneDatalist() {
    const dl = $id('zone-datalist');
    if (!dl) return;
    const hist = _loadZoneHistory();
    dl.innerHTML = hist.map(z => `<option value="${escapeHtml(z)}">`).join('');
}

function closeBatch() {
    if (_bulkCount === 0) { nav('view-search'); return; }
    const zona = $id('bulk-loc')?.value?.trim() || '?';
    openConfirmModal({
        type: 'confirm',
        title: 'Fechar lote?',
        desc: `${_bulkCount} produto${_bulkCount > 1 ? 's' : ''} adicionado${_bulkCount > 1 ? 's' : ''} na zona "${zona}". Fechar e ir para o stock?`,
        onConfirm: () => {
            $id('form-bulk')?.reset();
            setUnitSelector('bulk', 'un');
            $id('bulk-notas').value = '';
            _bulkCount = 0; _updateBulkCounter();
            nav('view-search');
        }
    });
}

function _updateBulkCounter() {
    const el = $id('bulk-counter');
    if (!el) return;
    const txt = _bulkCount === 0 ? '' : `${_bulkCount} produto${_bulkCount > 1 ? 's' : ''} adicionado${_bulkCount > 1 ? 's' : ''}`;
    el.style.display = _bulkCount > 0 ? 'block' : 'none';
    if (_bulkCount > 1 && typeof motionRollText === 'function') {
        motionRollText(el, txt, 'up');
    } else {
        el.textContent = txt;
        el.dataset.mVal = txt;
    }
}

function clearSearch() {
    const inp = $id('inp-search');
    if (inp) { inp.value = ''; inp.dispatchEvent(new Event('input')); inp.focus(); }
}

// ── Pré-indexação de pesquisa (evita normalize('NFD') por tecla em 1000+ artigos) ──
function _indexStockItem(item) {
    if (!item || typeof item !== 'object') return '';
    const key = _normStockText(
        `${item.codigo || ''} ${item.nome || ''} ${item.localizacao || ''} ${item.notas || ''}`
    );
    Object.defineProperty(item, '_q', { value: key, writable: true, configurable: true, enumerable: false });
    return key;
}

function _indexStockMap(data) {
    if (!data || typeof data !== 'object') return;
    for (const k in data) {
        if (Object.prototype.hasOwnProperty.call(data, k)) _indexStockItem(data[k]);
    }
}

// ── Filtragem (texto sem acentos/multi-palavra + estado) ────────────────────
function _itemMatchesQuery(item, tokens) {
    if (!tokens.length) return true;
    const hay = typeof item._q === 'string' ? item._q : _indexStockItem(item);
    return tokens.every(tok => hay.includes(tok));
}

function _itemMatchesStatus(item, filter = _stockFilter) {
    const qty = Number(item.quantidade) || 0;
    switch (filter) {
        case 'stock':   return qty > 0;
        case 'zero':    return qty === 0;
        case 'nolocal': return !(item.localizacao || '').trim();
        default:        return true;
    }
}

function _stockDesktopActive() {
    return window.innerWidth >= 768;
}

// Actualiza os contadores das pills de filtro e os KPIs desktop em passagem única O(N)
function _updateStockFilterCounts(data) {
    let total = 0, zero = 0, noLocal = 0;
    for (const k in data) {
        if (!Object.prototype.hasOwnProperty.call(data, k)) continue;
        const it = data[k];
        if (!it) continue;
        total++;
        if ((Number(it.quantidade) || 0) === 0) zero++;
        if (!(it.localizacao || '').trim()) noLocal++;
    }
    const inStock = total - zero;

    const setTxt = (id, v) => { const e = $id(id); if (e) e.textContent = v; };
    setTxt('sf-n-all',     total);
    setTxt('sf-n-stock',   inStock);
    setTxt('sf-n-zero',    zero);
    setTxt('sf-n-nolocal', noLocal);

    const noLocBtn = $id('sf-btn-nolocal');
    if (noLocBtn) noLocBtn.style.display = (noLocal > 0 || _stockFilter === 'nolocal') ? '' : 'none';

    const zeroBtn = $id('sf-btn-zero');
    if (zeroBtn) zeroBtn.classList.toggle('has-zero', zero > 0);

    document.querySelectorAll('.stock-filter-btn[data-filter]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.filter === _stockFilter);
    });

    return { total, zero, inStock, noLocal };
}

// ── Header Desktop (título único; filtros e contadores ficam na barra logo abaixo) ──
function _renderDesktopHeader() {
    if ($id('stock-desktop-hdr')) return;
    const hdr = $el('div', { className: 'sdh' });
    hdr.id = 'stock-desktop-hdr';
    hdr.innerHTML = `<div class="sdh-top"><h1 class="sdh-title">Stock</h1></div>`;
    const viewSearch = $id('view-search');
    const firstChild = viewSearch?.firstElementChild;
    if (viewSearch && firstChild) viewSearch.insertBefore(hdr, firstChild);
}

// ── Card Desktop (limpo, clicável para abrir/editar, sem botões +/-) ───────
function _buildDesktopCard(id, item) {
    const qty    = Number(item.quantidade) || 0;
    const isZero = qty === 0;
    const isLow  = !isZero && qty <= _STOCK_LOW_THRESHOLD;

    const wrapper = $el('div', { className: 'sdc-wrapper' });
    wrapper.dataset.id = id;

    const card = $el('div', {
        className: 'sdc' + (isZero ? ' sdc-zero' : isLow ? ' sdc-low' : '')
    });
    card.setAttribute('role', 'button');
    card.tabIndex = 0;

    // ── Cabeçalho: ref chip + badge + nome + nota manual | miniatura ──────
    const hdr  = $el('div', { className: 'sdc-hdr' });
    const meta = $el('div', { className: 'sdc-meta' });

    const refRow = $el('div', { className: 'sdc-ref-row' });
    const ref    = $el('span', { className: 'sdc-ref', textContent: (item.codigo || 'SEM REF').toUpperCase() });
    refRow.appendChild(ref);

    if (isZero) {
        refRow.appendChild($el('span', { className: 'sdc-badge sdc-badge-out', textContent: 'SEM STOCK' }));
    } else if (isLow) {
        refRow.appendChild($el('span', { className: 'sdc-badge sdc-badge-low', textContent: 'BAIXO' }));
    }
    meta.appendChild(refRow);

    const nome = $el('div', { className: 'sdc-nome', textContent: (item.nome || '').toUpperCase() });
    meta.appendChild(nome);

    // Só mostra na grelha observações manuais (notas automáticas de importação ficam no detalhe)
    if (item.notas && !_isAutoImportNote(item.notas)) {
        const notas = $el('div', { className: 'sdc-notas', textContent: item.notas });
        notas.title = item.notas;
        meta.appendChild(notas);
    }

    hdr.appendChild(meta);

    if (item.imgUrl) {
        const imgThumb = $el('div', { className: 'sdc-img-thumb' });
        const img = $el('img');
        img.src     = item.imgUrl;
        img.alt     = item.nome || '';
        img.loading = 'lazy';
        img.onerror = () => { imgThumb.style.display = 'none'; };
        imgThumb.appendChild(img);
        imgThumb.setAttribute('role', 'button');
        imgThumb.tabIndex = 0;
        imgThumb.title    = 'Ver imagem maior';
        hdr.appendChild(imgThumb);
    }

    card.appendChild(hdr);

    // ── Rodapé: stock actual | localização + indicador abrir ─────────────
    const foot = $el('div', { className: 'sdc-foot' });

    const stockInfo = $el('div', { className: 'sdc-stock-info' });
    stockInfo.appendChild($el('div', { className: 'sdc-stock-label', textContent: 'STOCK' }));
    const stockVal = $el('div', { className: 'sdc-qty' + (isZero ? ' is-zero' : '') });
    stockVal.innerHTML = _fmtQtyPartsHtml(qty, item.unidade);
    stockInfo.appendChild(stockVal);

    const footRight = $el('div', { className: 'sdc-foot-right' });
    if ((item.localizacao || '').trim()) {
        const loc = $el('span', { className: 'sdc-loc' });
        loc.innerHTML = _STK_PIN_SVG;
        loc.appendChild(document.createTextNode(item.localizacao.toUpperCase()));
        footRight.appendChild(loc);
    }
    const openHint = $el('span', { className: 'sdc-open-hint' });
    openHint.innerHTML = _STK_CHEV_SVG;
    footRight.appendChild(openHint);

    foot.appendChild(stockInfo);
    foot.appendChild(footRight);
    card.appendChild(foot);

    wrapper.appendChild(card);
    return wrapper;
}

// ── Card Mobile (limpo, toque abre produto para editar, sem botões +/-) ─────
function _buildStockCardMobile(id, item) {
    const qty    = Number(item.quantidade) || 0;
    const isZero = qty === 0;
    const isLow  = !isZero && qty <= _STOCK_LOW_THRESHOLD;

    const wrapper = $el('div', { className: 'swipe-wrapper' });
    wrapper.dataset.id = id;

    // Swipe backgrounds (atalho rápido para gestores)
    const bgL = $el('div', { className: 'swipe-bg swipe-bg-left' });
    bgL.innerHTML = `<span class="swipe-bg-content"><span>Apagar</span>${_STK_SWIPE_DEL_SVG}</span>`;
    const bgR = $el('div', { className: 'swipe-bg swipe-bg-right' });
    bgR.innerHTML = `<span class="swipe-bg-content">${_STK_SWIPE_EDIT_SVG}<span>Editar</span></span>`;
    wrapper.appendChild(bgL);
    wrapper.appendChild(bgR);

    const card = $el('div', {
        className: 'item-card' + (isZero ? ' item-zero' : isLow ? ' item-low' : '')
    });

    // Topo: ref chip + badge + nome + nota manual | miniatura opcional
    const top  = $el('div', { className: 'mc-top' });
    const main = $el('div', { className: 'mc-main' });

    const refRow = $el('div', { className: 'mc-ref-row' });
    refRow.appendChild($el('span', { className: 'mc-ref', textContent: String(item.codigo || 'SEM REF').toUpperCase() }));

    if (isZero) {
        refRow.appendChild($el('span', { className: 'sdc-badge sdc-badge-out', textContent: 'SEM STOCK' }));
    } else if (isLow) {
        refRow.appendChild($el('span', { className: 'sdc-badge sdc-badge-low', textContent: 'BAIXO' }));
    }
    main.appendChild(refRow);

    main.appendChild($el('div', { className: 'mc-nome', textContent: (item.nome || '').toUpperCase() }));

    if (item.notas && !_isAutoImportNote(item.notas)) {
        const notasRow = $el('div', { className: 'mc-notas', textContent: item.notas });
        notasRow.title = item.notas;
        main.appendChild(notasRow);
    }

    top.appendChild(main);

    if (item.imgUrl) {
        const thumb = $el('div', { className: 'mc-thumb' });
        thumb.setAttribute('role', 'button');
        thumb.title = 'Ver imagem';
        const img = $el('img');
        img.src     = item.imgUrl;
        img.alt     = item.nome || '';
        img.loading = 'lazy';
        img.onerror = () => { thumb.style.display = 'none'; };
        thumb.appendChild(img);
        top.appendChild(thumb);
    }

    card.appendChild(top);

    // Rodapé: localização à esquerda | stock + chevron à direita
    const foot = $el('div', { className: 'mc-foot' });

    const hasLoc = !!(item.localizacao || '').trim();
    const pill   = $el('div', { className: 'loc-pill' + (hasLoc ? '' : ' loc-pill-empty') });
    pill.innerHTML = _STK_PIN_SVG;
    pill.appendChild(document.createTextNode(hasLoc ? item.localizacao.toUpperCase() : 'SEM LOCAL'));

    const qtyWrap = $el('div', { className: 'mc-qty-wrap' });
    const qtyEl   = $el('div', { className: 'mc-qty' + (isZero ? ' is-zero' : '') });
    qtyEl.innerHTML = _fmtQtyPartsHtml(qty, item.unidade);
    const chev = $el('span', { className: 'mc-chev' });
    chev.innerHTML = _STK_CHEV_SVG;
    qtyWrap.appendChild(qtyEl);
    qtyWrap.appendChild(chev);

    foot.appendChild(pill);
    foot.appendChild(qtyWrap);
    card.appendChild(foot);

    wrapper.appendChild(card);
    return wrapper;
}

// ── Render principal ────────────────────────────────────────────────────────
let _stockDeferredEntries = [];

async function renderList(filter = '', forceFetch = false) {
    const listEl = $id('stock-list');
    if (!listEl) return;

    _ensureStockListDelegation();

    if (_pendingZeroFilter) {
        _pendingZeroFilter = false;
        _stockFilter       = 'zero';
        _desktopFilter     = 'zero';
        _zeroFilterActive  = true;
    }

    if (!cache.stock.data) listEl.innerHTML = '<div class="empty-msg">A carregar...</div>';

    const data    = await fetchCollection('stock', forceFetch);
    const entries = Object.entries(data || {});

    _updateStockFilterCounts(data);
    _syncSortSelect();

    const qNorm  = _normStockText(filter);
    const tokens = qNorm ? qNorm.split(/\s+/).filter(Boolean) : [];
    const sorted = _getSortedEntriesCached(entries);

    // Aplicar filtro de estado + pesquisa ANTES da paginação
    const matched = [];
    for (const entry of sorted) {
        const item = entry[1];
        if (!item) continue;
        if (!_itemMatchesStatus(item, _stockFilter)) continue;
        if (!_itemMatchesQuery(item, tokens))        continue;
        matched.push(entry);
    }

    const isDesktop = _stockDesktopActive();

    // ── Vista Desktop (>= 768px) — paginado em lotes para manter <50ms/frame ──
    if (isDesktop) {
        _renderDesktopHeader();
        listEl.className = 'stock-grid';
        listEl.innerHTML = '';

        if (entries.length === 0) {
            listEl.innerHTML = '<div class="empty-msg">Nenhum produto registado.</div>';
            return;
        }
        if (matched.length === 0) {
            listEl.className = '';
            listEl.innerHTML = _buildEmptyStockState(!!qNorm || _stockFilter !== 'all');
            return;
        }

        const DESKTOP_PAGE_SIZE = 100;
        const shownD            = matched.slice(0, DESKTOP_PAGE_SIZE);
        _stockDeferredEntries   = matched.slice(DESKTOP_PAGE_SIZE);

        const fragD = document.createDocumentFragment();
        for (const [id, item] of shownD) {
            fragD.appendChild(_buildDesktopCard(id, item));
        }
        listEl.appendChild(fragD);
        _renderLoadMoreBtn(listEl, true);
        return;
    }

    // ── Vista Mobile (< 768px) ────────────────────────────────────────────
    listEl.className = '';
    $id('stock-desktop-hdr')?.remove();
    listEl.innerHTML = '';

    if (entries.length === 0) {
        listEl.innerHTML = '<div class="empty-msg">Nenhum produto registado.</div>';
        return;
    }

    const hintKey = currentRole === 'worker' ? 'worker-hint-seen' : 'swipe-hint-seen';
    if (!qNorm && _stockFilter === 'all' && !localStorage.getItem(hintKey)) {
        const hint = $el('div', { className: 'swipe-hint' });
        if (currentRole === 'worker') {
            hint.innerHTML = '<span>Modo consulta — toca num artigo para ver detalhes</span>';
        } else {
            hint.innerHTML = '<span>Toca num artigo para abrir · desliza para editar ou apagar</span>';
        }
        listEl.appendChild(hint);
        localStorage.setItem(hintKey, '1');
    }

    if (matched.length === 0) {
        listEl.innerHTML = _buildEmptyStockState(!!qNorm || _stockFilter !== 'all');
        return;
    }

    const PAGE_SIZE = 80;
    const shown     = matched.slice(0, PAGE_SIZE);
    _stockDeferredEntries = matched.slice(PAGE_SIZE);

    const frag = document.createDocumentFragment();
    for (const [id, item] of shown) {
        frag.appendChild(_buildStockCardMobile(id, item));
    }
    listEl.appendChild(frag);
    _renderLoadMoreBtn(listEl, false);
}

function _buildEmptyStockState(hasActiveFilter) {
    return `
        <div class="empty-state">
            <div class="empty-state-icon">${ico('search', { size: 34, strokeWidth: 1.5 })}</div>
            <div class="empty-state-title">Nenhum artigo encontrado</div>
            <div class="empty-state-sub">${hasActiveFilter ? 'Nenhum produto corresponde à pesquisa ou filtro activo.' : 'Sem produtos registados no armazém.'}</div>
            ${hasActiveFilter ? '<button type="button" class="empty-state-btn" onclick="resetStockFilters()">Limpar filtros</button>' : ''}
        </div>`;
}

function resetStockFilters() {
    _stockFilter      = 'all';
    _desktopFilter    = 'all';
    _zeroFilterActive = false;
    const inp = $id('inp-search');
    if (inp) inp.value = '';
    $id('inp-search-clear')?.classList.add('hidden');
    renderList('', false);
}

function _renderLoadMoreBtn(listEl, isDesktop = false) {
    $id('load-more-btn')?.remove();
    if (_stockDeferredEntries.length === 0) return;
    const PAGE_SIZE = isDesktop ? 100 : 80;
    const n   = _stockDeferredEntries.length;
    const btn = $el('button', { type: 'button', className: 'btn-load-more' });
    btn.id          = 'load-more-btn';
    btn.textContent = `Mostrar mais ${n} produto${n > 1 ? 's' : ''}`;
    btn.onclick     = () => {
        const batch = _stockDeferredEntries.splice(0, PAGE_SIZE);
        const frag  = document.createDocumentFragment();
        const builder = isDesktop ? _buildDesktopCard : _buildStockCardMobile;
        for (const [id, item] of batch) {
            frag.appendChild(builder(id, item));
        }
        btn.remove();
        listEl.appendChild(frag);
        _renderLoadMoreBtn(listEl, isDesktop);
    };
    listEl.appendChild(btn);
}

async function forceRefresh() {
    setRefreshSpinning(true);
    await Promise.all([
        renderList($id('inp-search')?.value || '', true),
        renderDashboard()
    ]);
    setRefreshSpinning(false);
    if (typeof motionRefreshDone === 'function') motionRefreshDone($id('btn-refresh'));
    showToast('Stock atualizado!');
}

// ── Helpers partilhados de stock (usados por PATs e Encomendas) ─────────────
async function _readServerStockQty(id, fallbackQty = 0) {
    if (!navigator.onLine) return fallbackQty;
    try {
        const url = await authUrl(`${BASE_URL}/stock/${id}/quantidade.json`);
        const res = await _fetchWithTimeout(url, {}, 12000);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const qty    = await res.json();
        const parsed = typeof qty === 'number' ? qty : parseFloat(qty);
        return Number.isFinite(parsed) ? parsed : fallbackQty;
    } catch (e) {
        console.warn('[Stock] fallback para cache local:', id, e?.message);
        return fallbackQty;
    }
}

// Compara sem espaços e sem diferença de maiúsculas.
// → { status: 'empty' | 'none' | 'one' | 'multi', id?, item?, count? }
function findStockByCodigo(codigo) {
    const key = String(codigo || '').replace(/\s+/g, '').toUpperCase();
    if (!key) return { status: 'empty' };
    const ids = Object.entries(cache.stock.data || {})
        .filter(([id, it]) => !id.startsWith('_tmp_') && String(it?.codigo || '').replace(/\s+/g, '').toUpperCase() === key)
        .map(([id]) => id);
    if (ids.length === 0) return { status: 'none' };
    if (ids.length > 1)   return { status: 'multi', count: ids.length };
    return { status: 'one', id: ids[0], item: cache.stock.data[ids[0]] };
}

const _stRound3  = n => Math.round(n * 1000) / 1000;
const _stIncBody = n => JSON.stringify({ quantidade: { '.sv': { increment: n } } });

async function _stSavedQty(res, id, fallback) {
    try {
        const j = await res.clone().json();
        if (j && typeof j.quantidade === 'number' && Number.isFinite(j.quantidade)) return j.quantidade;
    } catch (e) { console.warn('[Stock] parse resposta PATCH falhou:', e?.message); }
    return await _readServerStockQty(id, fallback);
}

async function _commitStockDelta(id, baseQty, finalQty) {
    if (finalQty === undefined) return { saved: baseQty, applied: 0 };
    const delta = _stRound3(finalQty - baseQty);
    if (delta === 0) return { saved: baseQty, applied: 0 };
    const url = `${BASE_URL}/stock/${id}.json`;

    if (!navigator.onLine) {
        await apiFetch(url, { method: 'PATCH', body: _stIncBody(delta) });
        return { saved: finalQty, applied: delta, queued: true };
    }

    const res = await apiFetch(url, { method: 'PATCH', body: _stIncBody(delta) });
    if (!res) return { saved: finalQty, applied: delta, queued: true };

    let saved   = await _stSavedQty(res, id, _stRound3(baseQty + delta));
    let applied = delta;
    if (saved < 0) {
        const fix = _stRound3(-saved);
        try { await apiFetch(url, { method: 'PATCH', body: _stIncBody(fix) }); }
        catch (e) { console.warn('[Stock] correcção a 0 falhou:', id, e?.message); }
        applied = _stRound3(delta + fix);
        saved   = 0;
    }
    return { saved, applied };
}

// ── SWIPE GESTURES & DELEGATION (mobile) ────────────────────────────────────
const SWIPE_THRESHOLD = 80;
let _swipeCard     = null;
let _swipeWrapper  = null;
let _swipeStartX   = 0;
let _swipeStartY   = 0;
let _swipeCurrentX = 0;
let _swipeDragging = false;
let _swipeArmed    = null; // 'left' | 'right' | null
let _swipeMeta     = null; // { id, item }
let _swipeIntent   = null; // 'horizontal' | 'vertical' | null

function _onDocSwipeMouseMove(e) {
    if (!_swipeDragging) return;
    _onSwipeMove(e.clientX, e.clientY);
}
function _onDocSwipeMouseUp() {
    _detachSwipeMouseListeners();
    if (!_swipeDragging) return;
    _onSwipeEnd();
}
function _attachSwipeMouseListeners() {
    document.addEventListener('mousemove', _onDocSwipeMouseMove);
    document.addEventListener('mouseup',   _onDocSwipeMouseUp);
}
function _detachSwipeMouseListeners() {
    document.removeEventListener('mousemove', _onDocSwipeMouseMove);
    document.removeEventListener('mouseup',   _onDocSwipeMouseUp);
}

let _stockDelegationReady = false;
function _ensureStockListDelegation() {
    if (_stockDelegationReady) return;
    const listEl = $id('stock-list');
    if (!listEl) return;
    _stockDelegationReady = true;

    function _resolveCtx(target) {
        const wrapper = target.closest('.swipe-wrapper[data-id]');
        if (!wrapper) return null;
        const id   = wrapper.dataset.id;
        const item = cache.stock.data?.[id];
        if (!item) return null;
        const card = wrapper.querySelector('.item-card');
        return { wrapper, card, id, item };
    }

    function _resolveDesktopCtx(target) {
        const wrapper = target.closest('.sdc-wrapper[data-id]');
        if (!wrapper) return null;
        const id   = wrapper.dataset.id;
        const item = cache.stock.data?.[id];
        return item ? { id, item } : null;
    }

    listEl.addEventListener('click', e => {
        // Miniatura desktop → lightbox directo (delegado)
        const dThumb = e.target.closest('.sdc-img-thumb');
        if (dThumb) {
            e.stopPropagation();
            const dCtx = _resolveDesktopCtx(dThumb);
            if (dCtx?.item?.imgUrl) openImageViewer(dCtx.item.imgUrl, dCtx.item.nome, dCtx.item.codigo);
            return;
        }
        // Card desktop → detalhe do produto (delegado)
        const dCard = e.target.closest('.sdc');
        if (dCard) {
            const dCtx = _resolveDesktopCtx(dCard);
            if (dCtx) openProductDetail(dCtx.id, dCtx.item);
            return;
        }
        // Miniatura mobile → lightbox directo
        const thumb = e.target.closest('.mc-thumb');
        if (thumb) {
            e.stopPropagation();
            const ctx = _resolveCtx(thumb);
            if (ctx?.item?.imgUrl) openImageViewer(ctx.item.imgUrl, ctx.item.nome, ctx.item.codigo);
            return;
        }
        // Worker: click no card abre detalhe
        if (currentRole === 'worker') {
            const ctx = _resolveCtx(e.target);
            if (ctx) openProductDetail(ctx.id, ctx.item);
        }
    });

    listEl.addEventListener('keydown', e => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const dThumb = e.target.closest('.sdc-img-thumb');
        if (dThumb) {
            e.preventDefault();
            e.stopPropagation();
            const dCtx = _resolveDesktopCtx(dThumb);
            if (dCtx?.item?.imgUrl) openImageViewer(dCtx.item.imgUrl, dCtx.item.nome, dCtx.item.codigo);
            return;
        }
        const dCard = e.target.closest('.sdc');
        if (dCard) {
            e.preventDefault();
            const dCtx = _resolveDesktopCtx(dCard);
            if (dCtx) openProductDetail(dCtx.id, dCtx.item);
        }
    });

    listEl.addEventListener('touchstart', e => {
        if (currentRole === 'worker') return;
        if (e.target.closest('.mc-thumb')) return;
        const ctx = _resolveCtx(e.target);
        if (!ctx || !ctx.card) return;
        _onSwipeStart(ctx.card, ctx.wrapper, ctx.id, ctx.item, e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: true });

    listEl.addEventListener('touchmove', e => {
        if (!_swipeDragging) return;
        if (e.target.closest('.mc-thumb')) return;
        _onSwipeMove(e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: true });

    listEl.addEventListener('touchend', e => {
        if (!_swipeDragging) return;
        if (e.target.closest('.mc-thumb')) return;
        _onSwipeEnd();
    }, { passive: true });

    listEl.addEventListener('touchcancel', () => {
        if (!_swipeDragging) return;
        _onSwipeCancel();
    }, { passive: true });

    listEl.addEventListener('mousedown', e => {
        if (currentRole === 'worker') return;
        if (e.target.closest('.mc-thumb')) return;
        const ctx = _resolveCtx(e.target);
        if (!ctx || !ctx.card) return;
        _attachSwipeMouseListeners();
        _onSwipeStart(ctx.card, ctx.wrapper, ctx.id, ctx.item, e.clientX, e.clientY);
        e.preventDefault();
    });
}

function _onSwipeStart(card, wrapper, id, item, x, y = 0) {
    _swipeCard     = card;
    _swipeWrapper  = wrapper;
    _swipeMeta     = { id, item };
    _swipeStartX   = x;
    _swipeStartY   = y;
    _swipeCurrentX = 0;
    _swipeDragging = true;
    _swipeArmed    = null;
    _swipeIntent   = null;
}

function _onSwipeMove(x, y = 0) {
    if (!_swipeDragging || !_swipeCard) return;
    const dx = x - _swipeStartX;
    const dy = y - _swipeStartY;

    if (_swipeIntent === null && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
        _swipeIntent = Math.abs(dx) > Math.abs(dy) ? 'horizontal' : 'vertical';
        if (_swipeIntent === 'horizontal') _swipeCard.classList.add('is-swiping');
    }
    if (_swipeIntent !== 'horizontal') return;

    _swipeCurrentX = dx;
    const clamped  = Math.max(-140, Math.min(140, dx));
    _swipeCard.style.transform = `translateX(${clamped}px)`;
    _swipeWrapper.classList.remove('swiping-left', 'swiping-right');
    if (clamped < -20)     _swipeWrapper.classList.add('swiping-left');
    else if (clamped > 20) _swipeWrapper.classList.add('swiping-right');

    // Detent táctil e visual ao cruzar o limiar de acção
    const nextArmed = clamped <= -SWIPE_THRESHOLD ? 'left'
                    : clamped >=  SWIPE_THRESHOLD ? 'right'
                    : null;
    if (nextArmed !== _swipeArmed) {
        _swipeArmed = nextArmed;
        _swipeWrapper.classList.toggle('is-armed', !!nextArmed);
        if (nextArmed && navigator.vibrate) {
            try { navigator.vibrate(10); } catch (_) {}
        }
    }
}

function _onSwipeCancel() {
    if (!_swipeDragging || !_swipeCard) return;
    _swipeDragging = false;
    _swipeCard.classList.remove('is-swiping');
    _swipeWrapper.classList.remove('swiping-left', 'swiping-right', 'is-armed');
    snapBack(_swipeCard);
    _swipeCard = _swipeWrapper = _swipeMeta = null;
    _swipeArmed = _swipeIntent = null;
}

function _onSwipeEnd() {
    if (!_swipeDragging || !_swipeCard) return;
    _swipeDragging = false;
    _swipeCard.classList.remove('is-swiping');
    _swipeWrapper.classList.remove('swiping-left', 'swiping-right', 'is-armed');
    if (_swipeIntent === 'horizontal') {
        snapBack(_swipeCard);
        if      (_swipeCurrentX < -SWIPE_THRESHOLD) openDeleteModal(_swipeMeta.id, _swipeMeta.item);
        else if (_swipeCurrentX >  SWIPE_THRESHOLD) openEditModal(_swipeMeta.id, _swipeMeta.item);
    } else if (_swipeIntent === null) {
        openProductDetail(_swipeMeta.id, _swipeMeta.item);
    }
    _swipeCard = _swipeWrapper = _swipeMeta = null;
    _swipeArmed = _swipeIntent = null;
}

function snapBack(card) {
    card.classList.add('snap-back');
    card.style.transform = 'translateX(0)';
    card.addEventListener('transitionend', () => card.classList.remove('snap-back'), { once: true });
}

// ── Popup de detalhe do produto (mobile & desktop) ──────────────────────────
let _pdmOpenedAt = 0;

function openProductDetail(id, item) {
    const data   = cache.stock.data?.[id] || item;
    _pdmOpenedAt = performance.now();

    const imgWrap = $id('pdm-img-wrap');
    const img     = $id('pdm-img');
    if (data.imgUrl) {
        img.src = data.imgUrl;
        img.alt = data.nome || '';
        imgWrap.style.display = '';
        imgWrap.title   = 'Ver imagem maior';
        imgWrap.onclick = e => {
            if (performance.now() - _pdmOpenedAt < 600) { e.stopPropagation(); return; }
            openImageViewer(data.imgUrl, data.nome, data.codigo);
        };
    } else {
        imgWrap.style.display = 'none';
    }

    $id('pdm-ref').textContent  = (data.codigo || 'SEM REF').toUpperCase();
    $id('pdm-nome').textContent = (data.nome || '').toUpperCase();

    const locWrap = $id('pdm-loc-wrap');
    if (data.localizacao) {
        $id('pdm-loc').textContent = data.localizacao.toUpperCase();
        locWrap.style.display = '';
    } else {
        locWrap.style.display = 'none';
    }

    const qty   = Number(data.quantidade) || 0;
    const qtyEl = $id('pdm-qty');
    qtyEl.innerHTML = _fmtQtyPartsHtml(qty, data.unidade);
    qtyEl.className = 'pdm-value pdm-qty' + (qty === 0 ? ' pdm-qty-zero' : '');

    const notasWrap = $id('pdm-notas-wrap');
    if (data.notas) {
        $id('pdm-notas').textContent = data.notas;
        notasWrap.style.display = '';
    } else {
        notasWrap.style.display = 'none';
    }

    const actions = $id('pdm-actions');
    if (currentRole === 'manager') {
        actions.style.display = '';
        $id('pdm-btn-edit').onclick = () => {
            modalClose('product-detail-modal');
            openEditModal(id, data);
        };
        $id('pdm-btn-del').onclick = () => {
            modalClose('product-detail-modal');
            openDeleteModal(id, data);
        };
    } else {
        actions.style.display = 'none';
    }

    modalOpen('product-detail-modal');
    focusModal('product-detail-modal');
}

// ── EXPORTAR CSV ────────────────────────────────────────────────────────────
async function exportCSV() {
    const btn = $id('export-csv-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'A exportar...'; }
    const data = await fetchCollection('stock', false);
    if (!data || Object.keys(data).length === 0) {
        showToast('Sem produtos para exportar', 'error');
        if (btn) { btn.disabled = false; btn.textContent = 'Exportar'; }
        return;
    }
    const headers   = ['Referência', 'Nome', 'Localização', 'Quantidade', 'Unidade'];
    const cleanData = Object.fromEntries(Object.entries(data).filter(([k]) => !k.startsWith('_tmp_')));
    const rows = Object.values(cleanData).map(item => [
        `"${(item.codigo || '').toUpperCase()}"`,
        `"${(item.nome || '').replace(/"/g, '""')}"`,
        `"${(item.localizacao || '').toUpperCase()}"`,
        item.quantidade ?? 0,
        item.unidade || 'un'
    ]);
    const csv  = [headers.join(';'), ...rows.map(r => r.join(';'))].join('\n');
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url  = URL.createObjectURL(blob);
    Object.assign($el('a'), {
        href: url,
        download: `gestao-armazem-stock-${new Date().toISOString().slice(0, 10)}.csv`
    }).click();
    URL.revokeObjectURL(url);
    if (btn && typeof motionButtonDone === 'function') {
        motionButtonDone(btn, 'Exportado', { restoreHtml: 'Exportar', holdMs: 950 });
    } else if (btn) {
        btn.disabled = false; btn.textContent = 'Exportar';
    }
    showToast(`${Object.keys(cleanData).length} produtos exportados!`);
}

// ── DETECÇÃO DE CÓDIGO DUPLICADO ────────────────────────────────────────────
function checkDuplicateCodigo(codigo, onConfirm) {
    if (!codigo || codigo.toUpperCase() === 'SEMREF') {
        onConfirm(); return;
    }
    const stock = cache.stock.data || {};
    const dupes = Object.values(stock).filter(
        item => (item.codigo || '').toUpperCase() === codigo.toUpperCase()
    );
    if (dupes.length === 0) {
        onConfirm(); return;
    }
    const names = dupes.map(d => d.nome || '(sem nome)').join(', ');
    $id('dup-modal-desc').textContent =
        `O código "${codigo.toUpperCase()}" já existe em: ${names}. Queres registar mesmo assim?`;
    $id('dup-confirm-btn').onclick = () => { modalClose('dup-modal'); onConfirm(); };
    modalOpen('dup-modal');
    focusModal('dup-modal');
}
