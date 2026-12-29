// ─────────────────────────────────────────────────────────────────────────────
// tools.js — Gestão Armazém v6.96
// Ferramentas (com identificação destacada por nº único de 3 ou 4 dígitos),
// histórico, funcionários, timeline e modais partilhados.
// Carrega DEPOIS de reports.js e stock.js, ANTES de pats.js.
//
// Dependências:
//   utils.js  → BASE_URL, $id, $el, escapeHtml, showToast, modalOpen, modalClose,
//               focusModal, _calcDias, formatDate, SVG_EDIT, SVG_DEL, SVG_USER
//   auth.js   → requireManagerAccess, authUrl
//   app.js    → cache, fetchCollection, invalidateCache, apiFetch,
//               renderDashboard, nav
// ─────────────────────────────────────────────────────────────────────────────

const _TOOL_ALERT_DAYS = 7; // alinhado com dashboard.js (≥ 7 dias fora = em atraso)

let _toolsStatusFilter = 'all'; // 'all' | 'disponivel' | 'alocada' | 'overdue'
let _toolsSearchQuery  = '';

// Normaliza texto para pesquisa sem acentos e case-insensitive
function _normToolText(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim();
}

// Extrai o número único (3 ou 4 dígitos) e o nome limpo de uma ferramenta.
// Suporta tanto o campo dedicado `tool.numero` como registos antigos onde o
// número estava dentro de `tool.nome` (ex.: "BERBEQUIM 123", "1042 - BERBEQUIM",
// "MANÓMETROS (0321)"). Se `tool.numero === ''` (limpo explicitamente na edição),
// respeita a escolha e não volta a extrair dígitos do nome.
function _parseToolIdentity(tool) {
    const hasExplicitNum = tool != null && typeof tool.numero === 'string';
    const rawNum  = String(tool?.numero ?? '').trim();
    const rawNome = String(tool?.nome   ?? '').trim();

    const mNum = rawNum.match(/(?:^|[^A-Za-z0-9])(\d{3,4})(?![A-Za-z0-9])/);
    let numero = mNum ? mNum[1] : '';
    let nome   = rawNome;

    if (!numero && !hasExplicitNum && rawNome) {
        let m = rawNome.match(/^\s*#?(\d{3,4})(?![A-Za-z0-9])\s*[-–—:\/·]?\s*(.*)$/);
        if (m) {
            numero = m[1];
            nome   = m[2];
        } else {
            m = rawNome.match(/^(.*?)(?:^|[^A-Za-z0-9])(\d{3,4})(?:\)|\])?\s*$/);
            if (m) {
                numero = m[2];
                nome   = m[1];
            } else {
                // Evita apanhar medidas/especificações no meio do nome (ex.: 100 KG, 230 V, 180 MM)
                m = rawNome.match(/(?:^|[^A-Za-z0-9])(\d{3,4})(?![A-Za-z0-9])(?!\s*(?:W|KW|V|VA|A|AH|MA|MAH|HZ|MM|CM|DM|M|KM|KG|G|GR|MG|L|ML|CL|BAR|PSI|RPM|NM|POL)\b)/i);
                if (m) {
                    numero = m[1];
                    const idx = m.index + m[0].indexOf(numero);
                    nome = rawNome.slice(0, idx) + ' ' + rawNome.slice(idx + numero.length);
                }
            }
        }
    } else if (numero && rawNome) {
        // Evita repetir o mesmo nº de 3 ou 4 dígitos se também estiver no nome
        const reStart = new RegExp(`^\\s*#?${numero}(?![A-Za-z0-9])\\s*[-–—:\\/·]?\\s*`);
        const reEnd   = new RegExp(`(?:^|[^A-Za-z0-9])${numero}(?:\\)|\\])?\\s*$`);
        nome = nome.replace(reStart, '').replace(reEnd, '');
    }

    nome = nome
        .replace(/\(\s*\)|\[\s*\]/g, '')
        .replace(/^[\s\-–—:\/·#(\[]+|[\s\-–—:\/·#(\[]+$/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();

    return { numero, nome };
}

// Etiqueta textual unificada para modais, alertas, dashboard, relatórios e CSV
function _toolDisplayLabel(tool) {
    const { numero, nome } = _parseToolIdentity(tool);
    if (numero && nome) return `#${numero} · ${nome}`;
    if (numero)         return `#${numero}`;
    return nome || '—';
}

// Verifica se já existe outra ferramenta com o mesmo nº de 3 ou 4 dígitos
function _findDuplicateToolNum(numero, ignoreId = null) {
    if (!numero) return null;
    const data = cache.ferramentas.data || {};
    for (const [id, t] of Object.entries(data)) {
        if (id === ignoreId || !t) continue;
        const { numero: existingNum } = _parseToolIdentity(t);
        if (existingNum === numero) return { id, tool: t };
    }
    return null;
}

function toolsFilterSet(btn, filter) {
    _toolsStatusFilter = filter || 'all';
    renderTools();
}

function toolsSearchClear() {
    _toolsSearchQuery = '';
    const inp = $id('inp-tools-search');
    if (inp) { inp.value = ''; inp.focus(); }
    const clr = $id('inp-tools-search-clear');
    if (clr) clr.classList.add('hidden');
    renderTools();
}

async function renderTools() {
    const list = $id('tools-list');
    if (!list) return;
    const data = await fetchCollection('ferramentas');

    const entries = Object.entries(data || {});
    const isOverdueTool = t => t.status === 'alocada' && t.dataEntrega && _calcDias(t.dataEntrega) >= _TOOL_ALERT_DAYS;

    // Stat chips
    const totalCount = entries.length;
    const dispCount  = entries.filter(([, t]) => t.status !== 'alocada').length;
    const alocCount  = entries.filter(([, t]) => t.status === 'alocada').length;
    const overCount  = entries.filter(([, t]) => isOverdueTool(t)).length;

    const setTxt = (id, v) => {
        const e = $id(id);
        if (!e) return;
        const prev = parseInt(e.textContent, 10);
        if (typeof motionRollText === 'function' && Number.isFinite(prev) && prev !== v) {
            motionRollText(e, String(v), v > prev ? 'up' : 'down');
        } else {
            e.textContent = v;
            e.dataset.mVal = String(v);
        }
    };
    setTxt('ts-total', totalCount);
    setTxt('ts-disp',  dispCount);
    setTxt('ts-aloc',  alocCount);
    setTxt('ts-over',  overCount);

    // Se não há ferramentas em atraso, esconde o filtro de atraso (e se estava seleccionado, volta a 'all')
    if (overCount === 0 && _toolsStatusFilter === 'overdue') _toolsStatusFilter = 'all';
    const overStat = document.querySelector('.tools-stat.ts-red');
    if (overStat) overStat.style.display = overCount > 0 ? '' : 'none';

    // Sincronizar destaque na barra única de filtros
    document.querySelectorAll('.tools-stat[data-filter]').forEach(stat => {
        stat.classList.toggle('active', stat.dataset.filter === _toolsStatusFilter);
    });

    list.innerHTML = '';
    if (totalCount === 0) {
        list.innerHTML = `<div class="empty-state"><div class="empty-state-icon">${ico('wrench', { size: 34, strokeWidth: 1.5 })}</div><div class="empty-state-title">Sem ferramentas</div><div class="empty-state-sub">Adiciona ferramentas em Administração → Ferramentas.</div></div>`;
        return;
    }

    const qNorm = _normToolText(_toolsSearchQuery);

    // Ordenação numérica crescente (3 ou 4 dígitos; ferramentas sem número ficam depois, por nome)
    const _sortByNum = ([, a], [, b]) => {
        const ia = _parseToolIdentity(a);
        const ib = _parseToolIdentity(b);
        if (ia.numero && ib.numero) {
            return ia.numero.localeCompare(ib.numero, undefined, { numeric: true }) || ia.numero.localeCompare(ib.numero);
        }
        if (ia.numero) return -1;
        if (ib.numero) return 1;
        return (ia.nome || '').localeCompare(ib.nome || '', 'pt');
    };

    const overdueList = entries.filter(([, t]) => isOverdueTool(t)).sort(([, a], [, b]) => _calcDias(b.dataEntrega) - _calcDias(a.dataEntrega));
    const alocList    = entries.filter(([, t]) => t.status === 'alocada' && !isOverdueTool(t)).sort(_sortByNum);
    const dispList    = entries.filter(([, t]) => t.status !== 'alocada').sort(_sortByNum);

    const TOOL_SVG   = ico('wrench',        { size: 18, strokeWidth: 2 });
    const RETURN_SVG = ico('undo',          { size: 14, strokeWidth: 2.2 });
    const USER_SVG   = ico('user',          { size: 11, strokeWidth: 2.2 });
    const CLOCK_SVG  = ico('clock',         { size: 11, strokeWidth: 2.2 });
    const CHEV_SVG   = ico('chevron-right', { size: 14, strokeWidth: 2.4 });

    function _matchesFilters(t) {
        const isAv      = t.status !== 'alocada';
        const isOverdue = isOverdueTool(t);

        if (_toolsStatusFilter === 'disponivel' && !isAv) return false;
        if (_toolsStatusFilter === 'alocada'    && isAv)  return false;
        if (_toolsStatusFilter === 'overdue'    && !isOverdue) return false;

        if (qNorm) {
            const { numero, nome } = _parseToolIdentity(t);
            const hay = _normToolText(`${numero} ${nome} ${t.nome || ''} ${t.colaborador || ''}`);
            const tokens = qNorm.split(/\s+/).filter(Boolean);
            if (!tokens.every(tok => hay.includes(tok))) return false;
        }
        return true;
    }

    function _makeCard(id, t) {
        if (!_matchesFilters(t)) return null;

        const { numero, nome } = _parseToolIdentity(t);
        const displayLabel     = _toolDisplayLabel(t);
        const isAv             = t.status !== 'alocada';
        const isOverdue        = isOverdueTool(t);
        const statusCls        = isAv ? 'tool-available' : (isOverdue ? 'tool-overdue' : 'tool-allocated');

        const card = $el('div', { className: `tool-card ${statusCls}` });
        card.dataset.toolId = id;

        // Long-press (mobile) / clique direito (desktop) → histórico
        let lpTimer = null;
        let lpFired = false;
        card.addEventListener('contextmenu', e => {
            e.preventDefault();
            openHistoryModal(id, displayLabel);
        });
        card.addEventListener('touchstart', () => {
            lpFired = false;
            lpTimer = setTimeout(() => {
                lpFired = true;
                openHistoryModal(id, displayLabel);
            }, 600);
        }, { passive: true });
        card.addEventListener('touchend',  () => clearTimeout(lpTimer), { passive: true });
        card.addEventListener('touchmove', () => clearTimeout(lpTimer), { passive: true });

        // Placa de identificação destacada (nº de 3 ou 4 dígitos)
        const idPlate = $el('div', { className: 'tool-id-badge' + (numero ? '' : ' no-num') });
        if (numero) {
            const lbl = $el('span', { className: 'tool-id-prefix', textContent: 'Nº' });
            const val = $el('span', { className: 'tool-id-num',    textContent: numero });
            idPlate.appendChild(lbl);
            idPlate.appendChild(val);
        } else {
            idPlate.innerHTML = `${TOOL_SVG}<span class="tool-id-none">S/Nº</span>`;
        }
        card.appendChild(idPlate);

        // Informação principal (nome + estado/técnico)
        const info = $el('div', { className: 'tool-info' });

        const nomeEl = $el('div', { className: 'tool-nome' });
        nomeEl.textContent = nome || 'Ferramenta';
        info.appendChild(nomeEl);

        const subRow = $el('div', { className: 'tool-sub' });
        if (isAv) {
            const availPill = $el('span', { className: 'tool-pill tool-pill-avail' });
            availPill.innerHTML = `<span class="tool-status-dot"></span>Em armazém`;
            subRow.appendChild(availPill);
        } else {
            const days = t.dataEntrega ? _calcDias(t.dataEntrega) : null;

            const colabBadge = $el('span', { className: `tool-badge ${isOverdue ? 'tool-badge-overdue' : 'tool-badge-colab'}` });
            colabBadge.innerHTML = `${USER_SVG}<span>${escapeHtml((t.colaborador || '—').toUpperCase())}</span>`;
            subRow.appendChild(colabBadge);

            if (days !== null) {
                const daysBadge = $el('span', { className: `tool-badge ${isOverdue ? 'tool-badge-overdue' : 'tool-badge-days'}` });
                const daysTxt = days === 0 ? 'Hoje' : days === 1 ? '1d fora' : `${days}d fora`;
                daysBadge.innerHTML = `${CLOCK_SVG}<span>${daysTxt}</span>`;
                subRow.appendChild(daysBadge);
            }

            if (isOverdue) {
                const ovd = $el('span', { className: 'tool-badge tool-badge-overdue tool-badge-alert', textContent: 'Em atraso' });
                subRow.appendChild(ovd);
            }
        }
        info.appendChild(subRow);
        card.appendChild(info);

        // Acção à direita
        if (isAv) {
            card.onclick = () => {
                if (lpFired) { lpFired = false; return; }
                openModal(id);
            };
            const deliverBtn = $el('span', { className: 'tool-deliver-pill' });
            deliverBtn.innerHTML = `<span class="tool-deliver-txt">Entregar</span>${CHEV_SVG}`;
            card.appendChild(deliverBtn);
        } else {
            card.onclick = () => {
                if (lpFired) { lpFired = false; return; }
                openHistoryModal(id, displayLabel);
            };
            const retBtn = $el('button', { type: 'button', className: 'tool-return-btn' });
            retBtn.innerHTML = `${RETURN_SVG}<span class="tool-return-txt">Devolver</span>`;
            retBtn.title     = 'Devolver ferramenta';
            retBtn.onclick   = e => {
                e.stopPropagation();
                openConfirmModal({
                    title: 'Confirmar devolução?',
                    desc: `"${displayLabel}" será marcada como disponível em armazém.`,
                    type: 'success', okLabel: 'Devolver',
                    onConfirm: () => returnTool(id)
                });
            };
            card.appendChild(retBtn);
        }

        return card;
    }

    const listFrag = document.createDocumentFragment();

    function _addSection(label, items, toneCls = '') {
        const cards = [];
        items.forEach(([id, t]) => {
            const card = _makeCard(id, t);
            if (card) cards.push(card);
        });
        if (!cards.length) return 0;

        const secHead = $el('div', { className: `tools-section-head ${toneCls}` });
        const lbl = $el('span', { className: 'tools-section-label', textContent: label });
        const cnt = $el('span', { className: 'tools-section-count', textContent: String(cards.length) });
        secHead.appendChild(lbl);
        secHead.appendChild(cnt);
        listFrag.appendChild(secHead);

        const grid = $el('div', { className: 'tools-section-grid' });
        cards.forEach(c => grid.appendChild(c));
        listFrag.appendChild(grid);
        return cards.length;
    }

    let rendered = 0;
    rendered += _addSection('Em atraso',   overdueList, 'tone-overdue');
    rendered += _addSection('Em campo',    alocList,    'tone-allocated');
    rendered += _addSection('Em armazém',  dispList,    'tone-available');

    list.appendChild(listFrag);

    if (rendered === 0) {
        list.innerHTML = `<div class="empty-state"><div class="empty-state-icon">${ico('search', { size: 34, strokeWidth: 1.5 })}</div><div class="empty-state-title">Sem resultados</div><div class="empty-state-sub">Nenhuma ferramenta corresponde à pesquisa ou filtro.</div></div>`;
    }
}

async function renderAdminTools() {
    if (!requireManagerAccess({ silent: true })) return;
    const data = await fetchCollection('ferramentas');
    const list = $id('admin-tools-list');
    if (!list) return;
    list.innerHTML = '';
    if (!data || Object.keys(data).length === 0) {
        list.innerHTML = '<div class="empty-msg">Nenhuma ferramenta registada.</div>'; return;
    }

    const HIST_SVG = ico('clock', { size: 13, strokeWidth: 2.2 });

    const sorted = Object.entries(data).sort(([, a], [, b]) => {
        const ia = _parseToolIdentity(a);
        const ib = _parseToolIdentity(b);
        if (ia.numero && ib.numero) {
            return ia.numero.localeCompare(ib.numero, undefined, { numeric: true }) || ia.numero.localeCompare(ib.numero);
        }
        if (ia.numero) return -1;
        if (ib.numero) return 1;
        return (ia.nome || '').localeCompare(ib.nome || '', 'pt');
    });

    sorted.forEach(([id, t]) => {
        const { numero, nome } = _parseToolIdentity(t);
        const displayLabel = _toolDisplayLabel(t);

        const row = $el('div', { className: 'admin-list-row admin-tool-row' });
        row.dataset.toolId = id;

        // Identidade: nº de 3 ou 4 dígitos + nome
        const head = $el('div', { className: 'admin-tool-head' });
        if (numero) {
            const numPill = $el('span', { className: 'tool-admin-num', textContent: `#${numero}` });
            head.appendChild(numPill);
        } else {
            const noNum = $el('span', { className: 'tool-admin-num tool-admin-num-empty', textContent: 'S/Nº' });
            head.appendChild(noNum);
        }
        const lbl = $el('span', { className: 'admin-list-label', textContent: nome || 'Ferramenta' });
        head.appendChild(lbl);

        // Barra de acções
        const actions = $el('div', { className: 'admin-tool-actions' });

        const editBtn = $el('button', { type: 'button', className: 'admin-tool-btn admin-tool-btn-edit' });
        editBtn.innerHTML = `${SVG_EDIT} <span>Editar</span>`;
        editBtn.onclick   = () => openEditToolModal(id, t);

        const histBtn = $el('button', { type: 'button', className: 'admin-tool-btn admin-tool-btn-hist' });
        histBtn.innerHTML = `${HIST_SVG} <span>Histórico</span>`;
        histBtn.onclick   = () => openHistoryModal(id, displayLabel);

        const delBtn = $el('button', { type: 'button', className: 'admin-tool-btn admin-tool-btn-del' });
        delBtn.innerHTML = `${SVG_DEL} <span>Eliminar</span>`;
        delBtn.onclick   = () => openConfirmModal({
            title: 'Apagar ferramenta?',
            desc: `"${displayLabel}" será removida permanentemente.`,
            type: 'danger',
            onConfirm: () => deleteTool(id)
        });

        actions.appendChild(editBtn);
        actions.appendChild(histBtn);
        actions.appendChild(delBtn);
        row.appendChild(head);
        row.appendChild(actions);
        list.appendChild(row);
    });
}

// HISTÓRICO DAS FERRAMENTAS
const HISTORY_MAX = 50; // máximo de registos por ferramenta

async function addToolHistoryEvent(toolId, acao, colaborador) {
    const event = { acao, colaborador: colaborador || '', data: new Date().toISOString() };
    try {
        await apiFetch(`${BASE_URL}/ferramentas/${toolId}/historico.json`, {
            method: 'POST', body: JSON.stringify(event)
        });
        const histCache = cache.ferramentas.data?.[toolId]?.historico;
        const histCount = histCache ? Object.keys(histCache).length : 0;
        if (histCount >= HISTORY_MAX) {
            try {
                const url = await authUrl(`${BASE_URL}/ferramentas/${toolId}/historico.json`);
                const res = await _fetchWithTimeout(url, {}, 15000);
                if (res.ok) {
                    const data = await res.json();
                    if (data && Object.keys(data).length > HISTORY_MAX) {
                        const sorted = Object.entries(data).sort((a, b) => new Date(a[1].data) - new Date(b[1].data));
                        await apiFetch(`${BASE_URL}/ferramentas/${toolId}/historico/${sorted[0][0]}.json`, { method: 'DELETE' });
                    }
                }
            } catch (e) { console.warn('Limpeza histórico:', e?.message || e); }
        }
    } catch (e) { console.warn('addToolHistoryEvent:', e?.message || e); /* best-effort */ }
}

async function openHistoryModal(toolId, toolName) {
    const toolObj = cache.ferramentas.data?.[toolId];
    const label   = toolObj ? _toolDisplayLabel(toolObj) : (toolName || '—');
    $id('history-modal-tool-name').textContent = label;
    const listEl = $id('history-list');
    listEl.innerHTML = '<div class="empty-msg">A carregar...</div>';
    modalOpen('history-modal');
    focusModal('history-modal');

    try {
        if (!navigator.onLine) {
            listEl.innerHTML = '<div class="empty-msg">Sem ligação — histórico indisponível offline.</div>';
            return;
        }
        const url  = await authUrl(`${BASE_URL}/ferramentas/${toolId}/historico.json`);
        const res  = await _fetchWithTimeout(url, {}, 15000);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        listEl.innerHTML = '';

        if (!data) {
            listEl.innerHTML = '<div class="empty-msg">Sem registos de histórico.</div>';
            return;
        }

        const events = Object.values(data).sort((a, b) => new Date(b.data) - new Date(a.data));

        events.forEach(ev => {
            const row = $el('div');
            row.className = `history-row ${ev.acao === 'atribuida' ? 'history-out' : 'history-in'}`;
            const icon = ev.acao === 'atribuida' ? '→' : '↩';
            const txt = ev.acao === 'atribuida'
                ? `Entregue a ${ev.colaborador || '?'}`
                : `Devolvida${ev.colaborador ? ` por ${ev.colaborador}` : ''}`;
            const date = formatDate(ev.data);
            const iconEl = $el('span', { className: 'history-icon', textContent: icon });
            const info   = $el('div',  { className: 'history-info' });
            const lbl    = $el('span', { className: 'history-label', textContent: txt });
            const dt     = $el('span', { className: 'history-date',  textContent: date });
            info.appendChild(lbl);
            info.appendChild(dt);
            row.appendChild(iconEl);
            row.appendChild(info);
            listEl.appendChild(row);
        });
    } catch (e) {
        listEl.innerHTML = '<div class="empty-msg">Erro ao carregar histórico.</div>';
    }
}

async function assignTool(worker) {
    if (!requireManagerAccess()) return;
    const dataEntrega = new Date().toISOString();
    const id = toolToAllocate;
    cache.ferramentas.data[id] = {
        ...cache.ferramentas.data[id], status: 'alocada', colaborador: worker, dataEntrega
    };
    modalClose('worker-modal');
    await renderTools();
    renderDashboard();
    if (typeof motionArrive === 'function') {
        const movedCard = document.querySelector(`#tools-list .tool-card[data-tool-id="${CSS.escape(id)}"]`);
        if (movedCard) motionArrive(movedCard);
    }
    showToast(`Entregue a ${worker}!`);
    try {
        await apiFetch(`${BASE_URL}/ferramentas/${id}.json`, {
            method: 'PATCH', body: JSON.stringify({ status: 'alocada', colaborador: worker, dataEntrega })
        });
        await addToolHistoryEvent(id, 'atribuida', worker);
    } catch(_e) { invalidateCache('ferramentas'); showToast('Erro ao guardar.', 'error'); }
}

async function returnTool(id) {
    if (!requireManagerAccess()) return;
    const prevTool        = cache.ferramentas.data[id] ? { ...cache.ferramentas.data[id] } : null;
    const colaborador     = prevTool?.colaborador || '';
    const dataEntregaOrig = prevTool?.dataEntrega || '';
    const label           = prevTool ? _toolDisplayLabel(prevTool) : 'Ferramenta';
    cache.ferramentas.data[id] = {
        ...cache.ferramentas.data[id], status: 'disponivel', colaborador: '', dataEntrega: ''
    };

    const cardEl = document.querySelector(`#tools-list .tool-card[data-tool-id="${CSS.escape(id)}"]`);
    const retBtn = cardEl?.querySelector('.tool-return-btn');
    if (retBtn && typeof motionRollText === 'function') {
        retBtn.style.minWidth = Math.round(retBtn.getBoundingClientRect().width) + 'px';
        motionRollText(retBtn, 'Devolvida ✓', 'up');
    }
    if (cardEl && typeof motionCollapse === 'function') {
        cardEl.classList.remove('tool-allocated', 'tool-overdue');
        cardEl.classList.add('tool-available');
        await new Promise(resolve => setTimeout(() => motionCollapse(cardEl, resolve), 150));
    }

    renderTools(); renderDashboard();
    showToast(`${label} devolvida`, 'success', colaborador ? {
        undoLabel: 'Desfazer',
        onUndo: async () => {
            if (!cache.ferramentas.data?.[id]) return;
            cache.ferramentas.data[id] = {
                ...cache.ferramentas.data[id],
                status: 'alocada', colaborador, dataEntrega: dataEntregaOrig
            };
            renderTools(); renderDashboard();
            try {
                await apiFetch(`${BASE_URL}/ferramentas/${id}.json`, {
                    method: 'PATCH',
                    body: JSON.stringify({ status: 'alocada', colaborador, dataEntrega: dataEntregaOrig })
                });
                showToast('Devolução anulada', 'info');
            } catch (_) {
                invalidateCache('ferramentas'); showToast('Erro ao desfazer.', 'error');
            }
        }
    } : null);

    try {
        await apiFetch(`${BASE_URL}/ferramentas/${id}.json`, {
            method: 'PATCH', body: JSON.stringify({ status: 'disponivel', colaborador: '', dataEntrega: '' })
        });
        await addToolHistoryEvent(id, 'devolvida', colaborador);
    } catch (e) {
        console.warn('returnTool erro:', e?.message || e);
        cache.ferramentas.data[id] = {
            ...cache.ferramentas.data[id], status: 'alocada', colaborador, dataEntrega: dataEntregaOrig
        };
        invalidateCache('ferramentas'); renderTools(); showToast('Erro ao guardar.', 'error');
    }
}

function openEditToolModal(id, tool) {
    const liveTool = cache.ferramentas.data?.[id] || tool || {};
    const { numero, nome } = _parseToolIdentity(liveTool);
    $id('edit-tool-id').value   = id;
    const numEl = $id('edit-tool-num');
    if (numEl) numEl.value      = numero;
    $id('edit-tool-name').value = nome || liveTool.nome || '';
    modalOpen('edit-tool-modal');
    focusModal('edit-tool-modal');
}

async function saveEditTool() {
    if (!requireManagerAccess()) return;
    const id     = $id('edit-tool-id').value;
    const rawNum = ($id('edit-tool-num')?.value || '').replace(/\D/g, '');
    let   nome   = $id('edit-tool-name').value.trim().toUpperCase();

    if (!nome) {
        showToast('Nome obrigatório', 'error');
        if (typeof motionShake === 'function') motionShake($id('edit-tool-name'));
        $id('edit-tool-name')?.focus();
        return;
    }

    const numero = rawNum;
    if (numero && (numero.length < 3 || numero.length > 4)) {
        showToast('O nº da ferramenta deve ter 3 ou 4 dígitos', 'error');
        if (typeof motionShake === 'function') motionShake($id('edit-tool-num'));
        $id('edit-tool-num')?.focus();
        return;
    }

    // Se o utilizador indicou nº, remove-o do nome caso venha repetido
    if (numero) {
        const cleaned = _parseToolIdentity({ numero, nome });
        if (cleaned.nome) nome = cleaned.nome;

        const dup = _findDuplicateToolNum(numero, id);
        if (dup) {
            showToast(`Já existe uma ferramenta com o nº ${numero} (${_toolDisplayLabel(dup.tool)})`, 'error');
            $id('edit-tool-num')?.focus();
            return;
        }
    }

    // Guarda '' quando limpo explicitamente para não voltar a extrair dígitos do nome
    const patch = { nome, numero: numero || '' };
    const prev  = cache.ferramentas.data?.[id] ? { ...cache.ferramentas.data[id] } : null;
    if (cache.ferramentas.data?.[id]) {
        cache.ferramentas.data[id] = { ...cache.ferramentas.data[id], ...patch };
    }
    modalClose('edit-tool-modal');
    renderAdminTools();
    renderTools();
    renderDashboard();
    showToast('Ferramenta actualizada!');
    try {
        await apiFetch(`${BASE_URL}/ferramentas/${id}.json`, {
            method: 'PATCH', body: JSON.stringify(patch)
        });
    } catch(_e) {
        if (prev && cache.ferramentas.data) cache.ferramentas.data[id] = prev;
        invalidateCache('ferramentas');
        renderAdminTools();
        renderTools();
        renderDashboard();
        showToast('Erro ao guardar', 'error');
    }
}

async function deleteTool(id) {
    if (!requireManagerAccess()) return;
    const tool = cache.ferramentas.data?.[id];
    const _doDelete = async () => {
        const admRow = document.querySelector(`#admin-tools-list [data-tool-id="${CSS.escape(id)}"]`);
        if (admRow && typeof motionDestructiveCollapse === 'function') {
            await new Promise(resolve => motionDestructiveCollapse(admRow, resolve));
        }
        delete cache.ferramentas.data[id]; renderAdminTools(); renderTools(); renderDashboard();
        try {
            await apiFetch(`${BASE_URL}/ferramentas/${id}.json`, { method: 'DELETE' });
            showToast('Ferramenta apagada');
        } catch(_e) { invalidateCache('ferramentas'); showToast('Erro ao apagar.', 'error'); }
    };
    if (tool?.status === 'alocada') {
        openConfirmModal({
            title: 'Ferramenta alocada!',
            desc: `"${_toolDisplayLabel(tool)}" está com ${tool.colaborador || '?'}. Apagar irá forçar a devolução sem registo. Confirmas?`,
            type: 'warn', okLabel: 'Forçar apagar',
            onConfirm: _doDelete
        });
    } else {
        await _doDelete();
    }
}

// FUNCIONÁRIOS
async function renderWorkers() {
    if (!requireManagerAccess({ silent: true })) return;
    const data    = await fetchCollection('funcionarios');
    const workers = data ? Object.entries(data).map(([id, v]) => ({ id, nome: v.nome })) : [];
    const list    = $id('workers-list');
    if (!list) return;

    const badge = $id('workers-count-badge');
    if (badge) badge.textContent = workers.length ? `${workers.length} registados` : '';

    list.innerHTML = '';
    if (workers.length === 0) {
        list.innerHTML = '<div class="empty-msg">Nenhum funcionário adicionado.</div>'; return;
    }
    workers.forEach(w => {
        const row = $el('div', { className: 'admin-list-row' });
        row.dataset.workerId = w.id;

        const avatar = $el('div', { className: 'admin-list-avatar' });
        const initials = w.nome.trim().split(/\s+/).map(p => p[0]).slice(0, 2).join('').toUpperCase();
        avatar.textContent = initials || '?';

        const lbl = $el('span', { className: 'admin-list-label', textContent: w.nome });
        const btn = $el('button', { className: 'admin-list-delete' });
        btn.innerHTML = ico('trash', { size: 13, strokeWidth: 2 });
        btn.onclick = () => openConfirmModal({
            title: 'Apagar funcionário?',
            desc: `"${w.nome}" será removido permanentemente.`,
            type: 'danger',
            onConfirm: () => deleteWorker(w.id)
        });
        row.appendChild(avatar); row.appendChild(lbl); row.appendChild(btn);
        list.appendChild(row);
    });
}

async function deleteWorker(id) {
    if (!requireManagerAccess()) return;
    const rowEl = document.querySelector(`#workers-list [data-worker-id="${CSS.escape(id)}"]`);
    if (rowEl && typeof motionDestructiveCollapse === 'function') {
        await new Promise(resolve => motionDestructiveCollapse(rowEl, resolve));
    }
    if (cache.funcionarios.data) delete cache.funcionarios.data[id];
    renderWorkers();
    try {
        await apiFetch(`${BASE_URL}/funcionarios/${id}.json`, { method: 'DELETE' });
    } catch(_e) { invalidateCache('funcionarios'); showToast('Erro ao apagar.', 'error'); }
}

// MODAL — entregar ferramenta
let toolToAllocate = null;

async function openModal(id) {
    if (!requireManagerAccess()) return;
    const data    = await fetchCollection('funcionarios');
    const workers = data ? Object.entries(data).map(([wid, v]) => ({ id: wid, nome: v.nome })) : [];
    if (workers.length === 0) return showToast('Adicione funcionários na Administração', 'error');
    toolToAllocate = id;

    const toolData = cache.ferramentas.data?.[id];
    const { numero, nome } = _parseToolIdentity(toolData || {});
    const toolDesc = $id('worker-modal-tool-name');
    if (toolDesc) {
        if (numero) {
            toolDesc.innerHTML = `<span class="tool-modal-num">#${escapeHtml(numero)}</span><span>${escapeHtml(nome || 'Ferramenta')}</span>`;
        } else {
            toolDesc.textContent = nome || '';
        }
    }

    const sel = $id('worker-select-list');
    sel.innerHTML = '';
    workers.sort((a, b) => a.nome.localeCompare(b.nome, 'pt'));
    workers.forEach(w => {
        const opt = $el('div', { className: 'worker-option', textContent: w.nome });
        opt.onclick = () => assignTool(w.nome);
        sel.appendChild(opt);
    });
    modalOpen('worker-modal');
    focusModal('worker-modal');
}

// MODAL — confirmação genérica
let confirmCallback = null;

const _CONFIRM_ICONS = {
    danger:  { svg: ico('trash',          { size: 18, strokeWidth: 2,   color: '#dc2626' }), color: '#dc2626' },
    success: { svg: ico('check',          { size: 18, strokeWidth: 2.5, color: '#16a34a' }), color: '#16a34a' },
    confirm: { svg: ico('clock',          { size: 18, strokeWidth: 2,   color: '#2563eb' }), color: '#2563eb' },
    warn:    { svg: ico('alert-triangle', { size: 18, strokeWidth: 2,   color: '#ca8a04' }), color: '#ca8a04' },
};

function openConfirmModal({ title, desc, onConfirm, type = 'danger', okLabel = null, hideCancel = false }) {
    confirmCallback = onConfirm;
    const cfg = _CONFIRM_ICONS[type] || _CONFIRM_ICONS.danger;

    const iconWrap = $id('confirm-modal-icon-wrap');
    if (iconWrap) {
        iconWrap.innerHTML = cfg.svg;
        iconWrap.className = 'confirm-modal-icon-wrap type-' + type;
    }
    $id('confirm-modal-title').textContent = title;
    $id('confirm-modal-desc').textContent  = desc || '';

    const okBtn = $id('confirm-modal-ok');
    okBtn.className = 'confirm-btn-ok type-' + type;
    okBtn.textContent = okLabel || (type === 'danger' ? 'Apagar' : 'Confirmar');

    const slot = $id('confirm-modal-slot');
    if (slot) slot.innerHTML = '';

    const cancelBtn = document.querySelector('#confirm-modal .confirm-btn-cancel');
    if (cancelBtn) cancelBtn.style.display = hideCancel ? 'none' : '';

    modalOpen('confirm-modal');
    focusModal('confirm-modal');
}
function closeConfirmModal() {
    confirmCallback = null;
    const slot = $id('confirm-modal-slot');
    if (slot) slot.innerHTML = '';
    const cancelBtn = document.querySelector('#confirm-modal .confirm-btn-cancel');
    if (cancelBtn) cancelBtn.style.display = '';
    modalClose('confirm-modal');
}

// MODAL — apagar produto (swipe left)
let pendingDeleteId = null;

function openDeleteModal(id, item) {
    pendingDeleteId = id;
    openConfirmModal({
        title: 'Apagar produto?',
        desc: `"${String(item.codigo || '').toUpperCase()} — ${item.nome}" será removido permanentemente.`,
        type: 'danger',
        okLabel: 'Apagar',
        onConfirm: () => {
            pendingDeleteId = null;
            if (typeof window._deleteProductCallback === 'function') window._deleteProductCallback(id, item);
        }
    });
}

// MODAL — editar produto (swipe right)
function openEditModal(id, item) {
    $id('edit-id').value     = id;
    $id('edit-codigo').value = item.codigo || '';
    $id('edit-nome').value   = item.nome || '';
    $id('edit-loc').value    = item.localizacao || '';
    $id('edit-qtd').value    = item.quantidade ?? 0;
    setUnitSelector('edit', item.unidade || 'un');
    $id('edit-notas').value  = item.notas || '';
    const editGasMax   = $id('edit-gas-max');
    const editGasAlert = $id('edit-gas-alerta');
    if (editGasMax)   editGasMax.value   = item.gasMax    != null ? item.gasMax    : '';
    if (editGasAlert) editGasAlert.value = item.gasAlerta != null ? item.gasAlerta : '';
    _loadImgEdit(item.imgUrl || '');
    modalOpen('edit-modal');
    focusModal('edit-modal');
}

// EXPORTAR HISTÓRICO E TIMELINE
async function exportToolHistoryCSV() {
    const btn = $id('export-hist-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'A exportar...'; }
    try {
        const ferrData = await fetchCollection('ferramentas', true);
        if (!ferrData || Object.keys(ferrData).length === 0) {
            showToast('Sem ferramentas para exportar', 'error');
            return;
        }
        const headers = ['Nº', 'Ferramenta', 'Ação', 'Colaborador', 'Data'];
        const rows = [];
        for (const [, t] of Object.entries(ferrData)) {
            if (!t.historico) continue;
            const { numero, nome } = _parseToolIdentity(t);
            for (const ev of Object.values(t.historico)) {
                rows.push({
                    ts: ev.data ? new Date(ev.data).getTime() : 0,
                    cols: [
                        `"${numero}"`,
                        `"${(nome || t.nome || '').replace(/"/g, '""')}"`,
                        `"${ev.acao || ''}"`,
                        `"${(ev.colaborador || '').replace(/"/g, '""')}"`,
                        `"${ev.data ? new Date(ev.data).toLocaleString('pt-PT') : ''}"`
                    ]
                });
            }
        }
        if (rows.length === 0) {
            showToast('Sem histórico para exportar', 'error');
            return;
        }
        rows.sort((a, b) => b.ts - a.ts);
        const csv  = [headers.join(';'), ...rows.map(r => r.cols.join(';'))].join('\n');
        const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
        const url  = URL.createObjectURL(blob);
        Object.assign($el('a'), {
            href: url,
            download: `gestao-armazem-historico-ferramentas-${new Date().toISOString().slice(0, 10)}.csv`
        }).click();
        URL.revokeObjectURL(url);
        showToast(`${rows.length} registos exportados!`);
        if (btn && typeof motionButtonDone === 'function') {
            motionButtonDone(btn, 'Exportado', { restoreHtml: 'Exportar Histórico', holdMs: 950 });
        } else if (btn) {
            btn.disabled = false; btn.textContent = 'Exportar Histórico';
        }
        return;
    } catch(e) {
        showToast('Erro ao exportar histórico', 'error');
        if (btn && typeof motionShake === 'function') motionShake(btn);
    }
    if (btn && !btn.classList.contains('motion-btn-done')) { btn.disabled = false; btn.textContent = 'Exportar Histórico'; }
}

async function openToolTimeline() {
    const el = $id('timeline-list');
    el.innerHTML = '<div class="empty-msg">A carregar...</div>';
    modalOpen('timeline-modal');
    focusModal('timeline-modal');

    try {
        if (!navigator.onLine) {
            el.innerHTML = '<div class="empty-msg">Sem ligação — timeline indisponível offline.</div>';
            return;
        }
        const ferrData = await fetchCollection('ferramentas', true);
        if (!ferrData) { el.innerHTML = '<div class="empty-msg">Sem dados.</div>'; return; }

        const events = [];
        for (const [id, t] of Object.entries(ferrData)) {
            const { numero, nome } = _parseToolIdentity(t);
            if (t.historico) {
                for (const ev of Object.values(t.historico)) {
                    events.push({ ...ev, toolNum: numero, toolNome: nome || t.nome, toolId: id });
                }
            }
            if (t.status === 'alocada' && t.dataEntrega) {
                const days = _calcDias(t.dataEntrega);
                events.push({
                    data: t.dataEntrega,
                    acao: 'alocada_agora',
                    colaborador: t.colaborador,
                    toolNum: numero,
                    toolNome: nome || t.nome,
                    toolId: id,
                    _dias: days
                });
            }
        }
        events.sort((a, b) => new Date(b.data) - new Date(a.data));

        el.innerHTML = '';
        if (events.length === 0) {
            el.innerHTML = '<div class="empty-msg">Sem eventos registados.</div>'; return;
        }

        let lastDate = '';
        events.slice(0, 100).forEach(ev => {
            const d       = new Date(ev.data);
            const dateStr = d.toLocaleDateString('pt-PT', { day: 'numeric', month: 'short', year: 'numeric' });
            if (dateStr !== lastDate) {
                const sep = $el('div', { className: 'tl-date-sep', textContent: dateStr });
                el.appendChild(sep);
                lastDate = dateStr;
            }
            const isOut = ev.acao === 'atribuida' || ev.acao === 'alocada_agora';
            const row   = $el('div', { className: `tl-event ${isOut ? 'tl-out' : 'tl-in'}` });

            const icoEl = $el('span', { className: 'tl-tool-icon' });
            if (ev.toolNum) {
                icoEl.className   = 'tl-tool-num';
                icoEl.textContent = ev.toolNum;
            } else {
                icoEl.innerHTML = ico('wrench', { size: 15, strokeWidth: 2 });
            }

            const info = $el('div', { className: 'tl-info' });
            const name = $el('span', { className: 'tl-tool-name', textContent: ev.toolNome || '?' });

            const action = $el('span', { className: 'tl-action' });
            if (ev.acao === 'alocada_agora') {
                action.textContent = `Com ${ev.colaborador || '?'} há ${ev._dias}d`;
                if (ev._dias >= _TOOL_ALERT_DAYS) action.className += ' tl-action-overdue';
            } else if (ev.acao === 'atribuida') {
                action.textContent = `→ Entregue a ${ev.colaborador || '?'}`;
            } else {
                action.textContent = `↩ Devolvida${ev.colaborador ? ' por ' + ev.colaborador : ''}`;
            }

            const time = $el('span', { className: 'tl-time', textContent: d.toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' }) });

            info.appendChild(name);
            info.appendChild(action);
            row.appendChild(icoEl);
            row.appendChild(info);
            row.appendChild(time);
            el.appendChild(row);
        });
    } catch(e) {
        el.innerHTML = '<div class="empty-msg">Erro ao carregar timeline.</div>';
    }
}
