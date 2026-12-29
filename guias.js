// ─────────────────────────────────────────────────────────────────────────────
// guias.js — Gestão Armazém v6.99
// Guias Técnicos: separação de material para técnicos.
//
// Fluxo: pendente → (todas linhas recolhidas) → separado → (30 dias) → histórico
// Entrada manual ou por PDF (OCR via Claude Vision, mesma pipeline das encomendas).
// Cada recolha decrementa /stock e regista movimento (tipo: saida_guia).
//
// Firebase:
//   /guias/{id}
//     numero, tecnico, data (YYYY-MM-DD), status, criadoEm, separadoEm
//     linhas: { {lineId}: { codigo, nome, quantidade, unidade, recolhido, recolhidoEm } }
//
// Dependências:
//   utils.js → BASE_URL, $id, $el, escapeHtml, showToast, modalOpen/Close, _calcDias, _fetchWithTimeout
//   auth.js  → authUrl, getAuthToken
//   app.js   → apiFetch, cache, fetchCollection, invalidateCache, _getAnthropicKey, _isProxyUrl
//   reports.js → registarMovimento
// ─────────────────────────────────────────────────────────────────────────────

const GUIAS_URL = `${BASE_URL}/guias`;
const GUIAS_TTL = 60_000;
const GUIAS_HIST_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias

const _guiasCache = { data: null, lastFetch: 0 };

let _guiasTab      = 'pendentes'; // 'pendentes' | 'separadas' | 'historico'
let _guiasEditId   = null;        // id da guia aberta em detalhe
let _guiasSearchQ  = '';

// Mapa codigo→localização construído uma vez por render de guias.
// Evita scan linear sobre cache.stock.data por cada linha de cada guia.
// Se a cache do stock não estiver carregada, devolve mapa vazio (sem localização).
function _buildStockLocMap() {
    const map = {};
    const stockData = cache?.stock?.data;
    if (!stockData) return map;
    Object.values(stockData).forEach(item => {
        if (!item?.codigo) return;
        const loc = (item.localizacao || '').trim();
        if (loc) map[item.codigo.toUpperCase()] = loc.toUpperCase();
    });
    return map;
}

// ─── Fetch ────────────────────────────────────────────────────────────────────
async function _fetchGuias(force = false) {
    const now = Date.now();
    if (!force && _guiasCache.data && now - _guiasCache.lastFetch < GUIAS_TTL) {
        return _guiasCache.data;
    }
    try {
        const url = await authUrl(`${GUIAS_URL}.json`);
        const res = await _fetchWithTimeout(url, {}, 15000);
        if (!res.ok) throw new Error(res.status);
        _guiasCache.data = (await res.json()) || {};
        _guiasCache.lastFetch = now;
        // Auto-move: separado há >30 dias vai para histórico
        _autoMoverParaHistorico();
    } catch(e) {
        console.warn('[Guias] fetch falhou:', e?.message);
        _guiasCache.data = _guiasCache.data || {};
    }
    return _guiasCache.data;
}

async function _autoMoverParaHistorico() {
    const agora = Date.now();
    const candidatas = Object.entries(_guiasCache.data || {}).filter(([, g]) =>
        g.status === 'separado' && g.separadoEm && (agora - g.separadoEm) > GUIAS_HIST_TTL_MS
    );
    if (!candidatas.length) return;
    const updates = {};
    candidatas.forEach(([id]) => { updates[`${id}/status`] = 'historico'; });
    try {
        await apiFetch(`${GUIAS_URL}.json`, { method: 'PATCH', body: JSON.stringify(updates) });
        candidatas.forEach(([, g]) => { g.status = 'historico'; });
    } catch (_ePatch) {
        await Promise.allSettled(candidatas.map(async ([id, g]) => {
            try {
                await apiFetch(`${GUIAS_URL}/${id}.json`, {
                    method: 'PATCH',
                    body: JSON.stringify({ status: 'historico' }),
                });
                g.status = 'historico';
            } catch (e) {
                console.warn('[Guias] auto-move falhou:', id, e?.message);
            }
        }));
    }
}

// ─── Render principal ─────────────────────────────────────────────────────────
async function renderGuias() {
    const el = $id('guias-list');
    if (!el) return;
    el.innerHTML = '<div class="pat-loading">A carregar...</div>';

    // Sync tab UI
    ['pendentes', 'separadas', 'historico'].forEach(t => {
        $id(`guias-tab-${t}`)?.classList.toggle('active', _guiasTab === t);
    });

    const data = await _fetchGuias();
    const q = _guiasSearchQ.toLowerCase().trim();

    let entries = Object.entries(data || {})
        .filter(([, g]) => {
            if (_guiasTab === 'pendentes') return g.status !== 'separado' && g.status !== 'historico';
            if (_guiasTab === 'separadas') return g.status === 'separado';
            if (_guiasTab === 'historico') return g.status === 'historico';
            return false;
        })
        .filter(([, g]) => {
            if (!q) return true;
            return (g.numero || '').toLowerCase().includes(q) ||
                   (g.tecnico || '').toLowerCase().includes(q);
        })
        .sort((a, b) => (b[1].criadoEm || 0) - (a[1].criadoEm || 0));

    if (entries.length === 0) {
        const msgs = {
            pendentes: 'Nenhuma guia pendente.',
            separadas: 'Nenhuma guia separada.',
            historico: 'Sem histórico.',
        };
        el.innerHTML = `<div class="pat-empty">${msgs[_guiasTab] || ''}</div>`;
        updateGuiasCount();
        return;
    }

    el.innerHTML = '';
    const frag = document.createDocumentFragment();

    if (_guiasTab === 'pendentes') {
        const total = entries.length;
        const countBar = $el('div', { className: 'pat-count-bar' });
        countBar.innerHTML = `<span class="pat-count-lbl">${total} guia${total !== 1 ? 's' : ''} pendente${total !== 1 ? 's' : ''}</span>`;
        frag.appendChild(countBar);
    }

    // Agrupar por técnico — técnicos com 2+ guias ganham header de grupo.
    // Técnicos com 1 só guia aparecem avulsos (evita poluir com headers triviais).
    const porTec = {};
    entries.forEach(([id, g]) => {
        const key = (g.tecnico || 'Sem técnico').toUpperCase();
        (porTec[key] = porTec[key] || []).push([id, g]);
    });

    // Separar em dois baldes: grupos (2+) e avulsos (1)
    const grupos  = [];
    const avulsos = [];
    Object.entries(porTec).forEach(([tec, arr]) => {
        if (arr.length >= 2) grupos.push([tec, arr]);
        else avulsos.push(...arr);
    });

    // Grupos ordenados por maior primeiro; dentro do grupo mantém ordem já vinda de entries
    grupos.sort((a, b) => b[1].length - a[1].length);

    // Construir mapa codigo→localização uma vez (partilhado por todos os cards)
    const locMap = _buildStockLocMap();

    grupos.forEach(([tec, arr]) => {
        const header = $el('div', { className: 'guia-group-header' });
        const avatar = $el('span', { className: 'guia-group-avatar' });
        avatar.textContent = tec === 'SEM TÉCNICO' ? '?' : tec[0];
        const name = $el('span', { className: 'guia-group-name' });
        name.textContent = tec;
        const count = $el('span', { className: 'guia-group-count' });
        count.textContent = arr.length;
        header.appendChild(avatar);
        header.appendChild(name);
        header.appendChild(count);
        frag.appendChild(header);
        arr.forEach(([id, g]) => {
            const card = _buildGuiaCard(id, g, { grouped: true, locMap });
            frag.appendChild(card);
        });
    });

    // Avulsos mantêm a ordem original (mais recentes primeiro)
    avulsos
        .sort((a, b) => (b[1].criadoEm || 0) - (a[1].criadoEm || 0))
        .forEach(([id, g]) => frag.appendChild(_buildGuiaCard(id, g, { locMap })));

    el.appendChild(frag);

    // Actualizar contador de tab
    const tabEl = $id(`guias-tab-${_guiasTab}`);
    if (tabEl) {
        let cnt = tabEl.querySelector('.pat-tab-cnt');
        if (!cnt) { cnt = $el('span'); cnt.className = 'pat-tab-cnt'; tabEl.appendChild(cnt); }
        cnt.textContent = entries.length;
    }
    updateGuiasCount();
}

function _buildGuiaCard(id, g, { grouped = false, locMap = null } = {}) {
    const linhas = g.linhas || {};
    const linhasArr = Object.entries(linhas);
    const totalL = linhasArr.length;
    const recolhidasL = linhasArr.filter(([, l]) => l.recolhido).length;
    const pct = totalL > 0 ? Math.round((recolhidasL / totalL) * 100) : 0;
    const dataFmt = g.data ? g.data.split('-').reverse().join('/') : '—';
    // locMap pode chegar a null se _buildGuiaCard for chamado de outro sítio
    // sem passar o mapa — fallback a construir agora (raro).
    const _locMap = locMap || _buildStockLocMap();

    const card = $el('div', { className: 'guia-card' });
    if (grouped) card.classList.add('guia-card-grouped');
    card.dataset.guiaId = id;

    // ── Header: técnico + nº + data à esquerda, badge + progresso à direita ──
    const hdr = $el('div', { className: 'guia-card-hdr' });
    const hdrLeft = $el('div', { className: 'guia-card-hdr-left' });
    // Dentro de um grupo o técnico já está no header do grupo — não repetir
    if (!grouped) {
        const tec = $el('span', { className: 'guia-card-tec' });
        tec.textContent = (g.tecnico || 'SEM TÉCNICO').toUpperCase();
        hdrLeft.appendChild(tec);
    }
    // No histórico o número da guia é ruído — só mostramos técnico + data
    if (_guiasTab !== 'historico') {
        const numSpan = $el('span', { className: 'guia-card-num' });
        numSpan.textContent = `Guia ${g.numero || '—'}`;
        hdrLeft.appendChild(numSpan);
    }
    const dtSpan = $el('span', { className: 'guia-card-date' });
    dtSpan.textContent = dataFmt;
    hdrLeft.appendChild(dtSpan);

    const hdrRight = $el('div', { className: 'guia-card-hdr-right' });
    const badge = $el('span', { className: `guia-badge guia-badge-${g.status || 'pendente'}` });
    badge.textContent = g.status === 'separado' ? 'Separada' : g.status === 'historico' ? 'Histórico' : 'Pendente';

    const progress = $el('span', { className: 'guia-card-progress' });
    progress.textContent = `${recolhidasL}/${totalL} · ${pct}%`;
    hdrRight.appendChild(badge);
    hdrRight.appendChild(progress);

    // Na tab Separadas, adicionar botão "Arquivar" → move para histórico
    if (_guiasTab === 'separadas' && currentRole !== 'worker') {
        const archiveBtn = $el('button', { className: 'guia-card-btn guia-card-btn-archive' });
        archiveBtn.innerHTML = SVG_CHECK + ' Arquivar';
        archiveBtn.title = 'Mover para histórico';
        archiveBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            arquivarGuia(id);
        });
        hdrRight.appendChild(archiveBtn);
    }

    hdr.appendChild(hdrLeft);
    hdr.appendChild(hdrRight);
    card.appendChild(hdr);

    // ── Tabela de materiais ────────────────────────────────────────────
    const table = $el('div', { className: 'guia-card-table' });

    // Header da tabela
    const thead = $el('div', { className: 'guia-card-thead' });
    const cols = ['REFERÊNCIA', 'DESIGNAÇÃO', 'QTD.', 'ESTADO'];
    cols.forEach(c => {
        const th = $el('div', { className: 'guia-card-th', textContent: c });
        thead.appendChild(th);
    });
    table.appendChild(thead);

    // Linhas
    if (linhasArr.length === 0) {
        const empty = $el('div', { className: 'guia-card-empty', textContent: 'Sem materiais.' });
        table.appendChild(empty);
    } else {
        linhasArr.forEach(([lid, l]) => {
            const row = $el('div', { className: 'guia-card-tr' + (l.recolhido ? ' is-recolhido' : '') });

            // Cell da ref: código + localização (se existir no stock).
            // Localização aparece como pill discreta a seguir ao código para
            // acelerar o workflow do separador (evita saltar ao stock).
            const ref = $el('div', { className: 'guia-card-td guia-card-td-ref' });
            const codSpan = $el('span', { className: 'guia-card-td-ref-code' });
            codSpan.textContent = l.codigo || '—';
            ref.appendChild(codSpan);
            const codU = (l.codigo || '').toUpperCase();
            const loc = codU && _locMap[codU];
            if (loc) {
                const locPill = $el('span', { className: 'guia-card-td-ref-loc' });
                locPill.textContent = loc;
                ref.appendChild(locPill);
            }

            const nome = $el('div', { className: 'guia-card-td guia-card-td-nome' });
            nome.textContent = l.nome || '';

            const qty = $el('div', { className: 'guia-card-td guia-card-td-qty' });
            qty.textContent = fmtQty(l.quantidade, l.unidade);

            const estado = $el('div', { className: 'guia-card-td guia-card-td-estado' });
            const btn = $el('button', { className: 'guia-card-btn' });

            if (l.recolhido) {
                btn.className += ' recolhido';
                btn.innerHTML = SVG_CHECK + ' Recolhido';
            } else {
                btn.textContent = 'Recolher';
            }

            // Em Pendentes, botões são funcionais (só gestor).
            // Em Separadas/Histórico, todos são read-only — nenhum clique desfaz.
            row.dataset.guiaLinha = `${id}:${lid}`;
            if (_guiasTab === 'pendentes' && currentRole !== 'worker') {
                btn.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    if (typeof motionRollText === 'function') {
                        btn.style.minWidth = Math.round(btn.getBoundingClientRect().width) + 'px';
                        motionRollText(btn, !l.recolhido ? '✓ Recolhido' : 'Recolher', 'up');
                    }
                    toggleLinhaRecolhida(id, lid, !l.recolhido);
                });
            } else {
                btn.disabled = true;
                btn.style.opacity = '0.65';
                btn.style.cursor = 'default';
            }

            estado.appendChild(btn);

            row.appendChild(ref);
            row.appendChild(nome);
            row.appendChild(qty);
            row.appendChild(estado);
            table.appendChild(row);
        });
    }

    card.appendChild(table);

    // Click no header (fora dos botões) abre detalhe para apagar/editar
    hdr.addEventListener('click', () => openGuiaDetail(id));

    return card;
}

function guiasSetTab(tab) {
    _guiasTab = tab;
    renderGuias();
}

const _debouncedGuiasSearch = _debounce(v => {
    _guiasSearchQ = v || '';
    renderGuias();
}, 300);
function guiasSearchFilter(v) { _debouncedGuiasSearch(v); }

async function updateGuiasCount() {
    // Usado pelo badge no menu/bottom nav, se existir
    await _fetchGuias();
    const pend = Object.values(_guiasCache.data || {})
        .filter(g => g.status !== 'separado' && g.status !== 'historico').length;
    const badges = document.querySelectorAll('.guias-count-badge');
    badges.forEach(b => {
        b.textContent = pend;
        b.style.display = pend > 0 ? '' : 'none';
    });
}

// ─── Modal Nova Guia (manual) ─────────────────────────────────────────────────
function openNovaGuia() {
    if (!requireManagerAccess()) return;
    _guiasEditId = null;
    $id('guia-modal-title').textContent = 'Nova Guia';
    $id('guia-numero').value = '';
    $id('guia-data').value = new Date().toISOString().split('T')[0];
    $id('guia-tecnico').value = '';
    $id('guia-linhas-wrap').innerHTML = '';
    guiaAddLinha();
    _refreshGuiaTecnicosDatalist();
    modalOpen('guia-modal');
    focusModal('guia-modal');
}

function closeGuiaModal() { modalClose('guia-modal'); }

async function _refreshGuiaTecnicosDatalist() {
    // Reutiliza /funcionarios como lista de técnicos
    const dl = $id('guia-tecnicos-datalist');
    if (!dl) return;
    try {
        const func = await fetchCollection('funcionarios');
        dl.innerHTML = '';
        Object.values(func || {}).forEach(f => {
            if (!f?.nome) return;
            const opt = $el('option');
            opt.value = f.nome;
            dl.appendChild(opt);
        });
    } catch(e) { console.warn('[Guias] datalist técnicos:', e?.message); }
}

function guiaAddLinha(codigo = '', nome = '', qtd = '', unidade = 'un') {
    const wrap = $id('guia-linhas-wrap');
    const div = $el('div', { className: 'guia-linha' });
    div.innerHTML = `
        <input class="blue-input guia-linha-ref"  type="text"   placeholder="Ref."       value="${escapeHtml(String(codigo))}" autocomplete="off" data-lpignore="true" data-form-type="other" spellcheck="false" oninput="this.value=this.value.toUpperCase()">
        <input class="blue-input guia-linha-nome" type="text"   placeholder="Designação" value="${escapeHtml(String(nome))}"   autocomplete="off" data-lpignore="true" data-form-type="other" spellcheck="false" oninput="this.value=this.value.toUpperCase()">
        <input class="blue-input guia-linha-qtd"  type="number" placeholder="Qtd."       value="${qtd}" min="0" step="0.01" inputmode="decimal">
        <input class="guia-linha-un" type="hidden" value="${escapeHtml(String(unidade))}">
        <button class="guia-linha-del" onclick="this.closest('.guia-linha').remove()" aria-label="Remover linha">✕</button>`;
    wrap.appendChild(div);
}

async function saveGuia() {
    if (!requireManagerAccess()) return;
    const numero  = $id('guia-numero').value.trim();
    const data    = $id('guia-data').value;
    const tecnico = $id('guia-tecnico').value.trim();

    if (!numero)  { if (typeof motionShake === 'function') motionShake($id('guia-numero'));  showToast('Indica o número da guia', 'error'); return; }
    if (!tecnico) { if (typeof motionShake === 'function') motionShake($id('guia-tecnico')); showToast('Indica o técnico', 'error'); return; }
    if (!data)    { if (typeof motionShake === 'function') motionShake($id('guia-data'));    showToast('Indica a data', 'error'); return; }

    const linhaEls = document.querySelectorAll('#guia-linhas-wrap .guia-linha');
    const linhas = {};
    let i = 0;
    for (const el of linhaEls) {
        const codigo = el.querySelector('.guia-linha-ref').value.trim().toUpperCase();
        const nome   = el.querySelector('.guia-linha-nome').value.trim();
        const qtd    = parseFloat(el.querySelector('.guia-linha-qtd').value) || 0;
        const unidade = el.querySelector('.guia-linha-un')?.value || 'un';
        if (!nome && !codigo) continue;
        if (qtd <= 0) continue;
        linhas[`l${i}`] = { codigo, nome: nome.toUpperCase(), quantidade: qtd, unidade, recolhido: false };
        i++;
    }
    if (i === 0) { showToast('Adiciona pelo menos um material', 'error'); return; }

    const payload = {
        numero: numero.toUpperCase(),
        tecnico: tecnico.toUpperCase(),
        data,
        status: 'pendente',
        criadoEm: Date.now(),
        linhas,
    };

    try {
        const res = await apiFetch(`${GUIAS_URL}.json`, {
            method: 'POST',
            body: JSON.stringify(payload),
        });
        let newGuiaId = null;
        if (res) {
            const r = await res.json();
            if (r?.name) { newGuiaId = r.name; _guiasCache.data[newGuiaId] = payload; }
        }
        const saveBtn = document.querySelector('#guia-modal .btn-primary');
        if (saveBtn && typeof motionButtonDone === 'function') await motionButtonDone(saveBtn, 'Guia criada', { holdMs: 650, waitMs: 320 });
        showToast('Guia criada ✓', 'success');
        closeGuiaModal();
        await renderGuias();
        if (newGuiaId && typeof motionArrive === 'function') {
            const card = document.querySelector(`#guias-list .guia-card[data-guia-id="${CSS.escape(newGuiaId)}"]`);
            if (card) motionArrive(card);
        }
        updateGuiasCount();
        renderDashboard();
    } catch(e) {
        showToast('Erro ao guardar: ' + (e?.message || e), 'error');
    }
}

// ─── Drawer Detalhe (sem modais aninhados) ──────────────────────────────────
function closeGuiaDetail() {
    cancelDeleteGuia();
    modalClose('guia-detail-modal');
}

function openGuiaDetail(id) {
    const g = _guiasCache.data?.[id];
    if (!g) return;
    _guiasEditId = id;
    cancelDeleteGuia();

    const dataFmt = g.data ? g.data.split('-').reverse().join('/') : '—';
    $id('guia-detail-title').textContent = `Guia Nº ${g.numero || '—'}`;
    $id('guia-detail-sub').textContent = `${g.tecnico || '—'} · ${dataFmt}`;

    _renderGuiaDetailLinhas(g);
    modalOpen('guia-detail-modal');
    focusModal('guia-detail-modal');
}

function _renderGuiaDetailLinhas(g) {
    const wrap = $id('guia-detail-linhas');
    if (!wrap) return; // modal não aberto — recolha veio do card inline
    wrap.innerHTML = '';
    const linhas = g.linhas || {};
    const entries = Object.entries(linhas);

    if (entries.length === 0) {
        wrap.innerHTML = '<div class="pat-empty" style="padding:20px">Sem materiais.</div>';
        return;
    }

    // Mapa de localizações — mesmo padrão que em renderGuias.
    const locMap = _buildStockLocMap();

    entries.forEach(([lid, l]) => {
        const row = $el('div', { className: 'guia-detail-linha' + (l.recolhido ? ' is-recolhido' : '') });

        const info = $el('div', { className: 'guia-detail-linha-info' });
        const top = $el('div', { className: 'guia-detail-linha-top' });
        const ref = $el('span', { className: 'guia-detail-linha-ref' });
        ref.textContent = l.codigo || '—';
        top.appendChild(ref);
        // Localização à frente da ref (se existir) — evita consulta ao stock.
        const codU = (l.codigo || '').toUpperCase();
        const loc = codU && locMap[codU];
        if (loc) {
            const locPill = $el('span', { className: 'guia-detail-linha-loc' });
            locPill.textContent = loc;
            top.appendChild(locPill);
        }
        const qty = $el('span', { className: 'guia-detail-linha-qty' });
        qty.textContent = fmtQty(l.quantidade, l.unidade);
        top.appendChild(qty);
        const nome = $el('div', { className: 'guia-detail-linha-nome' });
        nome.textContent = l.nome || '';
        info.appendChild(top);
        info.appendChild(nome);

        const btn = $el('button', { className: 'guia-detail-linha-btn' });
        const canEditLine = g.status === 'pendente' && currentRole === 'manager';
        if (l.recolhido) {
            btn.className += ' recolhido';
            btn.innerHTML = SVG_CHECK + ' Recolhido';
            if (canEditLine) {
                btn.title = 'Toca para desfazer';
                btn.onclick = () => toggleLinhaRecolhida(_guiasEditId, lid, false);
            }
        } else {
            btn.textContent = 'Recolher';
            if (canEditLine) {
                btn.onclick = () => toggleLinhaRecolhida(_guiasEditId, lid, true);
            }
        }
        if (!canEditLine) {
            btn.disabled = true;
            btn.style.opacity = '0.65';
            btn.style.cursor = 'default';
        }

        row.appendChild(info);
        row.appendChild(btn);
        wrap.appendChild(row);
    });
}

const _guiasBusyLinhas = new Set();

async function toggleLinhaRecolhida(gid, lid, makeRecolhido) {
    if (!requireManagerAccess()) return;
    const g = _guiasCache.data?.[gid];
    if (!g || g.status !== 'pendente') return;
    const l = g.linhas?.[lid];
    if (!l) return;

    const busyKey = `${gid}:${lid}`;
    if (_guiasBusyLinhas.has(busyKey)) return;
    _guiasBusyLinhas.add(busyKey);

    let stockTouched = false;
    try {
        if (makeRecolhido) {
            // 1 — Refrescar stock (se online) e procurar artigo por código normalizado
            await fetchCollection('stock', navigator.onLine);
            const found = findStockByCodigo(l.codigo);

            let stockId = null, stockItem = null;
            if (found.status === 'one') {
                stockId   = found.id;
                stockItem = found.item;
                const disponivel = Number(stockItem.quantidade) || 0;
                const necessario = Number(l.quantidade) || 0;
                if (disponivel < necessario) {
                    const rowEl = document.querySelector(`[data-guia-linha="${CSS.escape(gid + ':' + lid)}"]`);
                    if (rowEl && typeof motionShake === 'function') motionShake(rowEl);
                    showToast(`Stock insuficiente (${disponivel} disponíveis, ${necessario} pedidos)`, 'error');
                    return;
                }
            } else if (found.status === 'multi') {
                showToast(`Referência "${l.codigo}" repetida no stock (${found.count} artigos) — linha marcada sem decrementar`, 'info');
            } else {
                showToast(`Produto "${l.codigo}" não existe em stock — linha marcada sem decrementar`, 'info');
            }

            // 2 — PATCH linha PRIMEIRO (bloqueia duplos cliques)
            const ts = Date.now();
            try {
                await apiFetch(`${GUIAS_URL}/${gid}/linhas/${lid}.json`, {
                    method: 'PATCH',
                    body: JSON.stringify({ recolhido: true, recolhidoEm: ts }),
                });
            } catch(e) {
                showToast('Erro ao guardar linha: ' + (e?.message || e), 'error');
                return;
            }

            l.recolhido = true;
            l.recolhidoEm = ts;

            // 3 — Decremento atómico do stock (_commitStockDelta) + movimento
            if (stockId && stockItem) {
                const base       = Number(stockItem.quantidade) || 0;
                const necessario = Number(l.quantidade) || 0;
                try {
                    const commit = await _commitStockDelta(stockId, base, base - necessario);
                    if (cache.stock.data?.[stockId]) cache.stock.data[stockId].quantidade = commit.saved;
                    if (typeof _invalidateSortedCache === 'function') _invalidateSortedCache();
                    stockTouched = true;
                    const movido = Math.max(0, -commit.applied);
                    if (movido > 0) {
                        registarMovimento('saida_guia', stockId, stockItem.codigo, stockItem.nome, movido);
                    }
                } catch(e) {
                    // 4 — Stock falhou → reverter linha
                    console.warn('[Guias] stock PATCH falhou, a tentar reverter linha:', e?.message);
                    try {
                        await apiFetch(`${GUIAS_URL}/${gid}/linhas/${lid}.json`, {
                            method: 'PATCH',
                            body: JSON.stringify({ recolhido: false, recolhidoEm: null }),
                        });
                        l.recolhido = false;
                        l.recolhidoEm = null;
                        showToast('Erro ao decrementar stock — linha não foi marcada', 'error');
                    } catch(_e2) {
                        showToast('Erro ao guardar — verifica a linha manualmente', 'error');
                    }
                    _renderGuiaDetailLinhas(g);
                    renderGuias();
                    return;
                }
            }
        } else {
            // ─── UNDO — desmarcar linha + repor stock de forma atómica ────
            try {
                await apiFetch(`${GUIAS_URL}/${gid}/linhas/${lid}.json`, {
                    method: 'PATCH',
                    body: JSON.stringify({ recolhido: false, recolhidoEm: null }),
                });
            } catch(e) {
                showToast('Erro ao guardar linha: ' + (e?.message || e), 'error');
                return;
            }
            l.recolhido = false;
            l.recolhidoEm = null;

            await fetchCollection('stock', navigator.onLine);
            const found = findStockByCodigo(l.codigo);
            if (found.status === 'one') {
                const stockId   = found.id;
                const stockItem = found.item;
                const base      = Number(stockItem.quantidade) || 0;
                const qtd       = Number(l.quantidade) || 0;
                try {
                    const commit = await _commitStockDelta(stockId, base, base + qtd);
                    if (cache.stock.data?.[stockId]) cache.stock.data[stockId].quantidade = commit.saved;
                    if (typeof _invalidateSortedCache === 'function') _invalidateSortedCache();
                    stockTouched = true;
                    registarMovimento('estorno_guia', stockId, stockItem.codigo, stockItem.nome, qtd);
                } catch(e) {
                    console.warn('[Guias] falha ao repôr stock:', e?.message);
                }
            }
        }

        // Se todas as linhas estão recolhidas → guia passa a "separado" automaticamente
        const todas = Object.values(g.linhas || {});
        const todasRecolhidas = todas.length > 0 && todas.every(x => x.recolhido);

        if (todasRecolhidas && g.status !== 'separado') {
            g.status = 'separado';
            g.separadoEm = Date.now();
            try {
                await apiFetch(`${GUIAS_URL}/${gid}.json`, {
                    method: 'PATCH',
                    body: JSON.stringify({ status: 'separado', separadoEm: g.separadoEm }),
                });
                showToast('Guia separada ✓', 'success');
                // Pausa de leitura: badge transita para Separada ✓, segura 450ms e colapsa o cartão
                const cardEl = document.querySelector(`#guias-list .guia-card[data-guia-id="${CSS.escape(gid)}"]`);
                if (cardEl && typeof motionCollapse === 'function' && !(typeof prefersReducedMotion === 'function' && prefersReducedMotion())) {
                    cardEl.classList.add('is-completing');
                    const badgeEl = cardEl.querySelector('.guia-badge');
                    if (badgeEl) {
                        badgeEl.className = 'guia-badge guia-badge-separado';
                        if (typeof motionRollText === 'function') motionRollText(badgeEl, 'Separada ✓', 'up');
                        else badgeEl.textContent = 'Separada ✓';
                    }
                    await new Promise(resolve => setTimeout(() => motionCollapse(cardEl, resolve), 450));
                }
            } catch(e) { console.warn('[Guias] falha status separado:', e?.message); }
        }

        _renderGuiaDetailLinhas(g);
        await renderGuias();
        const settledRow = document.querySelector(`[data-guia-linha="${CSS.escape(gid + ':' + lid)}"]`);
        if (settledRow && typeof motionPulseRow === 'function') motionPulseRow(settledRow);
        updateGuiasCount();
        if (stockTouched) {
            renderList(window._searchInputEl?.value || '', false);
            renderDashboard();
        }
    } finally {
        _guiasBusyLinhas.delete(busyKey);
    }
}

// Arquiva manualmente: move de 'separado' → 'historico'
async function arquivarGuia(gid) {
    if (!requireManagerAccess()) return;
    const g = _guiasCache.data?.[gid];
    if (!g) return;
    if (g.status !== 'separado') return;
    try {
        await apiFetch(`${GUIAS_URL}/${gid}.json`, {
            method: 'PATCH',
            body: JSON.stringify({ status: 'historico' }),
        });
        // Actualiza cache local imediatamente
        g.status = 'historico';
        _guiasCache.lastFetch = 0;
        const cardEl = document.querySelector(`#guias-list .guia-card[data-guia-id="${CSS.escape(gid)}"]`);
        if (cardEl && typeof motionCollapse === 'function') {
            await new Promise(resolve => motionCollapse(cardEl, resolve));
        }
        showToast('Guia arquivada ✓', 'success');
        await renderGuias();
        await updateGuiasCount();
    } catch(e) {
        showToast('Erro ao arquivar: ' + (e?.message || e), 'error');
    }
}

function deleteGuia() {
    if (!requireManagerAccess()) return;
    if (!_guiasEditId) return;
    const g   = _guiasCache.data?.[_guiasEditId];
    const box = $id('guia-delete-confirm');
    const msg = $id('guia-delete-confirm-msg');
    const row = $id('guia-footer-actions');
    if (!g || !box || !msg) return;
    msg.textContent = `Apagar permanentemente a Guia "${g.numero || '—'}" (${g.tecnico || '—'})?`;
    box.classList.add('open');
    box.setAttribute('aria-hidden', 'false');
    if (row) row.style.display = 'none';
}

function cancelDeleteGuia() {
    const box = $id('guia-delete-confirm');
    const row = $id('guia-footer-actions');
    if (box) { box.classList.remove('open'); box.setAttribute('aria-hidden', 'true'); }
    if (row) row.style.display = '';
}

async function confirmDeleteGuia() {
    if (!requireManagerAccess()) return;
    if (!_guiasEditId) return;
    const gid = _guiasEditId;
    const btn = $id('guia-delete-confirm-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'A apagar…'; }
    try {
        await apiFetch(`${GUIAS_URL}/${gid}.json`, { method: 'DELETE' });
        delete _guiasCache.data[gid];
        closeGuiaDetail();
        renderGuias();
        updateGuiasCount();
        renderDashboard();
        showToast('Guia apagada ✓', 'success');
    } catch(e) {
        showToast('Erro ao apagar: ' + (e?.message || e), 'error');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Apagar guia'; }
    }
}

// ─── Importar PDF via Claude Vision ──────────────────────────────────────────
async function guiaImportPdf(inp) {
    if (!requireManagerAccess()) { if (inp) inp.value = ''; return; }
    const file = inp?.files?.[0];
    if (!file) return;
    inp.value = '';

    const apiKey = _getAnthropicKey();
    if (!apiKey) {
        showToast('Configura o Worker em Definições → Leitura por fotografia', 'error');
        return;
    }

    const label = $id('guia-pdf-label');
    const originalHTML = label ? label.innerHTML : '';
    if (label) {
        label.innerHTML = '◷';
        label.style.pointerEvents = 'none';
        label.style.opacity = '0.6';
    }
    showToast('A analisar PDF…', 'info');

    try {
        const b64 = await new Promise((res, rej) => {
            const r = new FileReader();
            r.onload  = e => res(e.target.result.split(',')[1]);
            r.onerror = () => rej(new Error('Erro a ler o ficheiro'));
            r.readAsDataURL(file);
        });

        const prompt = `Analisa este documento PDF de guia de separação/transporte de material para um técnico.

Extrai os seguintes campos e responde APENAS com JSON válido, sem markdown:

{
  "numero": "número da guia ou separação ou null",
  "tecnico": "nome do técnico em MAIÚSCULAS ou null",
  "data": "data no formato YYYY-MM-DD ou null",
  "linhas": [
    { "codigo": "referência do produto ou string vazia", "nome": "designação do produto em MAIÚSCULAS", "qtd": número, "unidade": "un | kg | L | m | m2" }
  ]
}

REGRAS:
- numero: procura "Nº Guia", "N.º Separação", "Guia", "Separação", "Nº"
- tecnico: nome da pessoa a quem o material é entregue — procura "Técnico", "Para", "Destinatário", "Entregue a"
- data: data da guia no formato YYYY-MM-DD (converte DD/MM/YYYY se necessário)
- linhas: extrai TODAS as linhas de material com referência, designação e quantidade
- qtd deve ser número — usa coluna "Qtd", "Quantidade", "Qty"
- unidade: usa "un" por defeito; "kg" se vires kg; "L" se vires litros; "m" metros; "m2" metros quadrados
- Se qtd não existir, usa 1
- Responde APENAS com o JSON`;

        const isProxy  = _isProxyUrl(apiKey);
        const endpoint = isProxy ? apiKey : 'https://api.anthropic.com/v1/messages';
        const headers  = { 'Content-Type': 'application/json' };
        if (!isProxy) {
            headers['x-api-key'] = apiKey;
            headers['anthropic-version'] = '2023-06-01';
            headers['anthropic-dangerous-allow-browser'] = 'true';
        }

        const resp = await _fetchWithTimeout(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                model: 'claude-haiku-4-5-20251001',
                max_tokens: 1500,
                messages: [{ role: 'user', content: [
                    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } },
                    { type: 'text', text: prompt },
                ] }],
            }),
        });

        if (!resp.ok) {
            const e = await resp.json().catch(() => ({}));
            if (resp.status === 401) throw new Error('Chave API inválida — actualiza em Definições');
            throw new Error(e?.error?.message || `HTTP ${resp.status}`);
        }

        const data   = await resp.json();
        const raw    = data.content?.map(b => b.text || '').join('') || '';
        const result = JSON.parse(raw.replace(/```json|```/gi, '').trim());

        openNovaGuia();
        if (result.numero)  $id('guia-numero').value  = String(result.numero).toUpperCase();
        if (result.tecnico) $id('guia-tecnico').value = String(result.tecnico).toUpperCase();
        if (result.data)    $id('guia-data').value    = result.data;

        if (Array.isArray(result.linhas) && result.linhas.length > 0) {
            $id('guia-linhas-wrap').innerHTML = '';
            for (const l of result.linhas) {
                guiaAddLinha(l.codigo || '', l.nome || '', l.qtd ?? 1, l.unidade || 'un');
            }
        }

        const n = result.linhas?.length || 0;
        showToast(`PDF importado — ${n} material${n !== 1 ? 'ais' : ''} encontrado${n !== 1 ? 's' : ''}. Revê antes de guardar`, 'success');

    } catch(e) {
        showToast('Erro ao importar PDF: ' + (e?.message || e), 'error');
        console.error('[guiaImportPdf]', e);
    } finally {
        if (label) {
            label.innerHTML = originalHTML;
            label.style.pointerEvents = '';
            label.style.opacity = '';
        }
    }
}
