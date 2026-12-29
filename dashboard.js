// ─────────────────────────────────────────────────────────────────────────────
// dashboard.js — Gestão Armazém v7.04
// Dashboard v5 (Opção C.2 Split):
//   • KPI Strip compacto (64px) no topo — 5 indicadores clicáveis
//   • Hub Operacional unificado com abas à esquerda (Alertas · PATs ·
//     Encomendas · Ferramentas · Gases · Evolução 14d)
//   • Notas Rápidas fixas sempre visíveis à direita (tempo real /notas_rapidas)
//
// DEPENDÊNCIAS:
//   utils.js      — BASE_URL, $id, escapeHtml, _calcDias
//   auth.js       — authUrl
//   pats.js       — _patCache, _fetchPats, openPatDetail
//   encomendas.js — _encData, _encEstado, _encNextFilter, loadEncomendas, openEncDetail
//   stock.js      — _pendingZeroFilter
//   notas.js      — _dvNotasCard, fetchNotasRest, notasHandleAction
//   app.js        — cache, fetchCollection, apiFetch, nav
// ─────────────────────────────────────────────────────────────────────────────

// DASHBOARD — snapshot diário na Firebase
// Path: /dash-snapshots/{YYYY-MM-DD}
// Guardado 1x por dia, partilhado entre todos os dispositivos.
// Cleanup automático: mantém só os últimos 30 dias.

const DASH_SNAP_URL        = `${BASE_URL}/dash-snapshots`;
const _DASH_SNAP_WROTE_KEY = 'hiperfrio-dashsnap-wrote';

function _dashToday() {
    return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}
function _dashYesterday() {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return d.toISOString().slice(0, 10);
}

// Guarda snapshot do dia na Firebase — só 1x por dia por dispositivo
async function _saveDashSnapshot(total, semStock, alocadas, patPendentes, encActivas) {
    const today = _dashToday();
    const lastWrote = localStorage.getItem(_DASH_SNAP_WROTE_KEY);
    if (lastWrote === today) return;
    try {
        const snap = { date: today, total, semStock, alocadas, patPendentes, encActivas, ts: Date.now() };
        await apiFetch(`${DASH_SNAP_URL}/${today}.json`, {
            method: 'PUT',
            body:   JSON.stringify(snap),
        });
        localStorage.setItem(_DASH_SNAP_WROTE_KEY, today);
        _pruneDashSnapshots().catch(() => {});
    } catch(e) {
        console.warn('[dashSnap] falha ao guardar:', e?.message);
    }
}

// Calcula a diferença entre valor actual e o snapshot de ontem
function _getDashTrend(field, currentVal, snapYesterday) {
    if (!snapYesterday || snapYesterday[field] == null || currentVal == null) return null;
    const diff = currentVal - snapYesterday[field];
    return diff === 0 ? null : diff;
}

// Apaga snapshots com mais de 30 dias — corre 1x por semana no máximo
const _DASH_PRUNE_KEY = 'hiperfrio-dashsnap-pruned';
async function _pruneDashSnapshots() {
    const lastPrune = localStorage.getItem(_DASH_PRUNE_KEY) || '';
    const weekAgo   = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
    if (lastPrune >= weekAgo) return;
    try {
        const url  = await authUrl(`${DASH_SNAP_URL}.json`);
        const res  = await _fetchWithTimeout(url, {}, 15000);
        if (!res.ok) return;
        const data = await res.json();
        if (!data) return;
        const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
        const old    = Object.keys(data).filter(k => k < cutoff);
        await Promise.allSettled(
            old.map(k => apiFetch(`${DASH_SNAP_URL}/${k}.json`, { method: 'DELETE' }))
        );
        localStorage.setItem(_DASH_PRUNE_KEY, _dashToday());
    } catch(e) {
        console.warn('[dashSnap] prune error:', e?.message);
    }
}

// ── Estado do Dashboard v5 ───────────────────────────────────────────────────
const _DV_ALERTA_DIAS      = 7;    // ferramenta "em atraso" ao fim de N dias fora (≥)
const _DV_PAT_URGENTE_DIAS = 20;   // PAT "urgente" ao fim de N dias por levantar (≥)
const _DV_HISTORY_DAYS     = 14;   // janela da evolução

let _dashHistory   = null;         // { fetchedOn, rows } — snapshots diários (cache por dia)
let _dvLast        = null;         // { c, alerts, series } — último estado calculado para troca instantânea de abas
let _dvHubTab      = 'alertas';    // 'alertas' | 'pats' | 'enc' | 'tools' | 'gases' | 'evolucao'
let _dvChartMetric = 'patPendentes';
let _dvSeq         = 0;            // só a chamada mais recente de renderDashboard desenha
let _dvGasSelId    = null;         // garrafa seleccionada no modo Object-First
let _dvGasDraftQty = null;         // valor em edição antes de guardar na Firebase
let _dvPrevKpis    = null;         // snapshot dos últimos KPIs para roll suave

const _DV_METRICS = [
    { key: 'patPendentes', tab: 'PATs',        title: 'PATs pendentes',      tone: 'info', upBad: true  },
    { key: 'semStock',     tab: 'Sem stock',   title: 'Artigos sem stock',   tone: 'warn', upBad: true  },
    { key: 'encActivas',   tab: 'Encomendas',  title: 'Encomendas em curso', tone: 'info', upBad: false },
    { key: 'alocadas',     tab: 'Ferramentas', title: 'Ferramentas fora',    tone: 'info', upBad: false },
];

const _DV_ICO_MAP = {
    pat: 'clipboard', tool: 'wrench', gas: 'flask', box: 'box',
    truck: 'truck', check: 'check', chev: 'chevron-right', refresh: 'refresh',
};
function _dvIco(name, size = 18) {
    return ico(_DV_ICO_MAP[name] || name, { size, strokeWidth: 2 });
}

// ── Histórico (snapshots) ────────────────────────────────────────────────────

async function _loadDashHistory() {
    const today = _dashToday();
    if (_dashHistory && _dashHistory.fetchedOn === today) return _dashHistory.rows;
    try {
        const res  = await _fetchWithTimeout(await authUrl(`${DASH_SNAP_URL}.json`), {}, 15000);
        const data = res.ok ? await res.json() : null;
        const rows = Object.values(data || {}).filter(s => s && s.date).sort((a, b) => a.date < b.date ? -1 : 1);
        _dashHistory = { fetchedOn: today, rows };
        return rows;
    } catch (e) {
        return _dashHistory?.rows || [];
    }
}

function _dvSeries(rows, field, liveValue) {
    const today = _dashToday();
    const from  = new Date(Date.now() - (_DV_HISTORY_DAYS - 1) * 86400000).toISOString().slice(0, 10);
    const pts = rows.filter(r => r.date >= from && r.date < today && r[field] != null).map(r => ({ d: r.date, v: r[field] }));
    if (liveValue != null) pts.push({ d: today, v: liveValue });
    return pts;
}

// ── Helpers pequenos ─────────────────────────────────────────────────────────

const _dvPl = (n, s, p) => n === 1 ? s : p;
const _dvFmtKg = v => (Math.round(v * 10) / 10).toFixed(1).replace('.', ',');
const _dvFmtNum = v => Number(v).toLocaleString('pt-PT', { maximumFractionDigits: 2 });

function _dvEmpty(text) {
    return `<div class="dv4-empty">${_dvIco('check', 16)}<span>${escapeHtml(text)}</span></div>`;
}

function _dvMore(n, act, id) {
    return n > 0 ? `<button type="button" class="dv4-more" data-dv-act="${act}"${id ? ` data-dv-id="${id}"` : ''}>+ ${n} ${_dvPl(n, 'outro', 'outros')}</button>` : '';
}

function _dvCompactDelta(diff, upBad, fallbackText = '') {
    if (diff == null) return fallbackText ? `<span class="dv4-kpi-meta">${fallbackText}</span>` : '';
    const up  = diff > 0;
    const cls = upBad ? (up ? 'bad' : 'ok') : 'none';
    return `<span class="dv4-kpi-meta dv4-delta-${cls}">${up ? '▲' : '▼'}${Math.abs(diff)} vs ontem</span>`;
}

// ── Cálculo (sem tocar no DOM) ───────────────────────────────────────────────

function _dvCompute(stockData, ferrData) {
    const stockEntries = Object.entries(stockData || {});
    const ferra        = Object.values(ferrData  || {});

    const total    = stockEntries.length;
    const zero     = stockEntries.filter(([, i]) => (i.quantidade || 0) === 0).map(([, i]) => i);
    const semStock = zero.length;
    const comStock = total - semStock;

    const alocList = ferra.filter(t => t.status === 'alocada');
    const atraso   = alocList.filter(t => t.dataEntrega && _calcDias(t.dataEntrega) >= _DV_ALERTA_DIAS);

    const patsPend = Object.entries(_patCache.data || {})
        .filter(([, p]) => p.status !== 'levantado' && p.status !== 'historico')
        .sort((a, b) => _calcDias(b[1].criadoEm || Date.now()) - _calcDias(a[1].criadoEm || Date.now()));
    const patUrgentes = patsPend.filter(([, p]) => p.criadoEm && _calcDias(p.criadoEm) >= _DV_PAT_URGENTE_DIAS);

    const encAll       = Object.entries(_encData || {});
    const encPendentes = encAll.filter(([, e]) => _encEstado(e) === 'pendente').length;
    const encParciais  = encAll.filter(([, e]) => _encEstado(e) === 'parcial').length;
    const encAtivas    = encAll.filter(([, e]) => _encEstado(e) !== 'recebida')
                               .sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
    let faltam = 0;
    encAll.filter(([, e]) => _encEstado(e) === 'parcial').forEach(([, e]) => {
        Object.values(e.linhas || {}).forEach(l => {
            faltam += Math.max(0, (parseFloat(l.qtd) || 0) - (parseFloat(l.recebido) || 0));
        });
    });

    return {
        total, comStock, semStock, zero,
        alocadas: alocList.length, totalFerr: ferra.length, alocList, atraso,
        patPendentes: patsPend.length, patsPend, patUrgentes,
        patHoje:    patsPend.filter(([, p]) => p.criadoEm && _calcDias(p.criadoEm) === 0).length,
        encPendentes, encParciais, encActivas: encPendentes + encParciais, encAtivas, encFaltam: Math.round(faltam * 100) / 100,
        gases: _getGasItems(stockData),
    };
}

// ── Alertas ──────────────────────────────────────────────────────────────────

function _dvAlerts(c) {
    const out = [];
    const esc = escapeHtml;

    if (c.patUrgentes.length) {
        const [, p0] = c.patUrgentes[0];
        const n = c.patUrgentes.length;
        out.push({ sev: 'bad', ico: 'pat', act: 'pats',
            title: `${n} ${_dvPl(n, 'PAT', 'PATs')} com ${_DV_PAT_URGENTE_DIAS}+ dias por levantar`,
            sub: `Mais antiga: PAT ${esc(p0.numero || '—')} · ${esc(p0.estabelecimento || 'Sem estabelecimento')} (${_calcDias(p0.criadoEm)}d)` });
    }

    c.gases.filter(g => g.qty <= g.alertAt).forEach(g => {
        const pct = Math.round(Math.max(0, Math.min(1, g.qty / g.max)) * 100);
        out.push({ sev: 'bad', ico: 'gas', act: 'stock',
            title: `${esc(g.name)} baixo: ${_dvFmtKg(g.qty)} kg`,
            sub: `${pct}% da garrafa · alerta aos ${_dvFmtNum(g.alertAt)} kg` });
    });

    if (c.atraso.length) {
        const n = c.atraso.length;
        const nomes = [...new Set(c.atraso.map(t => t.colaborador).filter(Boolean))];
        const mais  = c.atraso.slice().sort((a, b) => _calcDias(b.dataEntrega) - _calcDias(a.dataEntrega))[0];
        out.push({ sev: 'warn', ico: 'tool', act: 'tools',
            title: `${n} ${_dvPl(n, 'ferramenta', 'ferramentas')} fora há ${_DV_ALERTA_DIAS}+ dias`,
            sub: `${esc(nomes.slice(0, 2).join(', ') || 'Sem colaborador')}${nomes.length > 2 ? ` e mais ${nomes.length - 2}` : ''} · mais antiga: ${esc(typeof _toolDisplayLabel === 'function' ? _toolDisplayLabel(mais) : (mais.nome || '—'))} (${_calcDias(mais.dataEntrega)}d)` });
    }

    if (c.semStock > 0) {
        const cods = c.zero.slice(0, 3).map(i => esc(i.codigo || i.nome || '?')).join(', ');
        out.push({ sev: 'warn', ico: 'box', act: 'zero',
            title: `${c.semStock} ${_dvPl(c.semStock, 'artigo sem stock', 'artigos sem stock')}`,
            sub: `${cods}${c.semStock > 3 ? ` e mais ${c.semStock - 3}` : ''}` });
    }

    if (c.encParciais > 0) {
        out.push({ sev: 'warn', ico: 'truck', act: 'enc', id: 'parcial',
            title: `${c.encParciais} ${_dvPl(c.encParciais, 'encomenda parcial', 'encomendas parciais')}`,
            sub: `Faltam receber ${_dvFmtNum(c.encFaltam)} un` });
    }
    if (c.encPendentes > 0) {
        out.push({ sev: 'info', ico: 'truck', act: 'enc', id: 'pendente',
            title: `${c.encPendentes} ${_dvPl(c.encPendentes, 'encomenda por receber', 'encomendas por receber')}`,
            sub: 'Ainda sem entradas registadas' });
    }
    const ord = { bad: 0, warn: 1, info: 2 };
    return out.sort((a, b) => ord[a.sev] - ord[b.sev]);
}

// ── Gases ────────────────────────────────────────────────────────────────────

function _getGasItems(stockData) {
    return Object.entries(stockData || {})
        .filter(([, item]) => item.unidade === 'kg')
        .map(([id, item]) => {
            const qty  = item.quantidade || 0;
            const maxKey  = 'hiperfrio-gasmax-' + id;
            let   maxHist = parseFloat(localStorage.getItem(maxKey) || '0');
            if (qty > maxHist) { maxHist = qty; localStorage.setItem(maxKey, qty); }
            const maxVal  = (item.gasMax != null && item.gasMax > 0)
                ? item.gasMax
                : (maxHist > 0 ? maxHist : Math.max(qty, 1));
            const alertVal = (item.gasAlerta != null && item.gasAlerta > 0)
                ? item.gasAlerta
                : Math.round(maxVal * 0.20 * 10) / 10;
            return {
                id,
                name:    (item.codigo || item.nome || id).toUpperCase(),
                qty,
                max:     maxVal,
                alertAt: alertVal,
            };
        })
        .sort((a, b) => a.name.localeCompare(b.name, 'pt'));
}

function _drawGasCylSvg(g) {
    const W=44, H=96, capH=10, neckW=16, neckH=10;
    const bodyY = capH + neckH, bodyH = H - bodyY - 2, rx = 7;
    const p       = Math.max(0, Math.min(1, g.qty / g.max));
    const fillH   = Math.round((bodyH - 6) * p);
    const fillY   = bodyY + (bodyH - 6) - fillH + 3;
    const low     = g.qty <= g.alertAt;
    const fill    = low ? '#E24B4A' : '#185FA5';
    const pctText = Math.round(p * 100);
    const cid     = 'gc' + g.id.replace(/[^a-z0-9]/gi,'') + pctText;

    const bodyFill   = '#DDE4F0';
    const bodyStroke = '#9BAAC4';
    const capFill    = '#B8C5DA';
    const topFill    = '#9BAAC4';
    const textFill   = p > 0.18 ? '#ffffff' : '#4A5A72';

    return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">
        <defs><clipPath id="${cid}"><rect x="3" y="${bodyY}" width="${W-6}" height="${bodyH}" rx="${rx}"/></clipPath></defs>
        <rect x="${(W-neckW)/2}" y="${capH}" width="${neckW}" height="${neckH}" rx="4" fill="${capFill}" stroke="${bodyStroke}" stroke-width="0.5"/>
        <rect x="${(W-neckW+4)/2}" y="2" width="${neckW-4}" height="${capH}" rx="3" fill="${topFill}"/>
        <rect x="3" y="${bodyY}" width="${W-6}" height="${bodyH}" rx="${rx}" fill="${bodyFill}" stroke="${bodyStroke}" stroke-width="1"/>
        ${p > 0 ? `<rect x="3" y="${fillY}" width="${W-6}" height="${fillH+6}" rx="${rx}" fill="${fill}" opacity="0.92" clip-path="url(#${cid})"/>` : ''}
        <text x="${W/2}" y="${bodyY + bodyH/2 + 1}" text-anchor="middle" dominant-baseline="middle"
            font-size="11" font-weight="500" font-family="'DM Mono','Courier New',monospace" fill="${textFill}">${pctText}%</text></svg>`;
}

// ── Evolução (gráfico com linhas retas + marcadores quadrados + 1 ponto) ─────

function _dvChartBody(key) {
    const m   = _DV_METRICS.find(x => x.key === key) || _DV_METRICS[0];
    const pts = _dvLast?.series?.[m.key] || [];
    if (pts.length === 0) {
        return `<div class="dv4-empty dv4-empty-chart"><span>Sem dados registados neste período.</span></div>`;
    }
    const vals = pts.map(p => p.v), lo = Math.min(...vals), hi = Math.max(...vals);
    const first = vals[0], last = vals[vals.length - 1], diff = last - first;
    const t0 = Date.parse(pts[0].d), t1 = Date.parse(pts[pts.length - 1].d), ts = (t1 - t0) || 1;
    const dias = pts.length > 1 ? Math.max(1, Math.round(ts / 86400000)) : 1;

    const W = 380, H = 148, L = 30, R = 10, T = 12, B = 24;
    const pad  = Math.ceil((hi - lo) * 0.2);
    let yMin = Math.max(0, lo - pad), yMax = hi + pad;
    if (yMax === yMin) yMax = yMin + 1;
    const X = (t) => pts.length === 1 ? (L + W - R) / 2 : L + ((t - t0) / ts) * (W - L - R);
    const Y = v => T + (1 - (v - yMin) / (yMax - yMin)) * (H - T - B);
    const xy = pts.map(p => [X(Date.parse(p.d)), Y(p.v)]);
    const line = pts.length > 1 ? xy.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ') : '';
    const mid = Math.round((yMin + yMax) / 2);
    const fmtD = s => s.slice(8, 10) + '/' + s.slice(5, 7);
    const grid = [yMax, mid, yMin].map(v => `<line class="dv4-ch-grid" x1="${L}" x2="${W - R}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}"/>
        <text class="dv4-ch-ylab" x="${L - 6}" y="${(Y(v) + 3).toFixed(1)}" text-anchor="end">${Math.round(v)}</text>`).join('');
    const dots = xy.map((p, i) => {
        const sz = i === xy.length - 1 ? 6.5 : 4.4;
        const half = sz / 2;
        return `<rect class="dv4-ch-dot${i === xy.length - 1 ? ' last' : ''}" x="${(p[0] - half).toFixed(1)}" y="${(p[1] - half).toFixed(1)}" width="${sz}" height="${sz}" rx="1"/>`;
    }).join('');

    const sgn = diff > 0 ? '+' : '';
    const dCls = pts.length < 2 || diff === 0 ? 'none' : (m.upBad ? (diff > 0 ? 'bad' : 'ok') : 'none');
    const dTxt = pts.length < 2 ? '1.º registo' : (diff === 0 ? 'Sem alteração' : `${sgn}${diff} em ${dias} ${_dvPl(dias, 'dia', 'dias')}`);

    return `<div class="dv4-ch-sum"><span class="dv4-ch-now">${last}</span><span class="dv4-delta dv4-delta-${dCls}">${dTxt}</span></div>
        <svg class="dv4-chart dv4-tone-${m.tone}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(m.title)} nos últimos ${dias} dias">
            ${grid}
            ${pts.length > 1 ? `<path class="dv4-ch-area" d="${line} L${xy[xy.length - 1][0].toFixed(1)} ${H - B} L${xy[0][0].toFixed(1)} ${H - B} Z"/><path class="dv4-ch-line" d="${line}"/>` : ''}
            ${dots}
            <text class="dv4-ch-xlab" x="${pts.length === 1 ? ((L + W - R) / 2).toFixed(1) : L}" y="${H - 6}" text-anchor="${pts.length === 1 ? 'middle' : 'start'}">${pts.length === 1 ? 'hoje' : fmtD(pts[0].d)}</text>
            ${pts.length > 1 ? `<text class="dv4-ch-xlab" x="${W - R}" y="${H - 6}" text-anchor="end">hoje</text>` : ''}
        </svg>`;
}

function _dvChartSet(key) {
    _dvChartMetric = key;
    document.querySelectorAll('#dv4-hub-body .dv4-tab').forEach(b => b.classList.toggle('active', b.dataset.dvId === key));
    const body = $id('dv4-chart-body');
    if (body) body.innerHTML = _dvChartBody(key);
}

// ── KPI Strip Compacto (64px) ────────────────────────────────────────────────

function _dvStrip(c, yest) {
    const pctOk = c.total > 0 ? Math.round(c.comStock / c.total * 100) : 0;
    const cells = [
        {
            act: 'stock', id: '', label: 'Stock',
            val: c.total.toLocaleString('pt-PT'),
            tone: pctOk >= 90 ? 'ok' : pctOk >= 75 ? 'warn' : 'bad',
            meta: `<span class="dv4-kpi-meta">${pctOk}% disponível</span>`,
            active: false,
        },
        {
            act: 'zero', id: '', label: 'Sem stock',
            val: String(c.semStock),
            tone: c.semStock ? 'warn' : 'ok',
            meta: _dvCompactDelta(_getDashTrend('semStock', c.semStock, yest), true, c.semStock ? 'Ver artigos' : 'Tudo com stock'),
            active: false,
        },
        {
            act: 'hub', id: 'pats', label: 'PATs',
            val: String(c.patPendentes),
            tone: c.patUrgentes.length ? 'bad' : 'info',
            meta: c.patUrgentes.length
                ? `<span class="dv4-kpi-meta dv4-delta-bad">${c.patUrgentes.length} ${_dvPl(c.patUrgentes.length, 'urgente', 'urgentes')}</span>`
                : _dvCompactDelta(_getDashTrend('patPendentes', c.patPendentes, yest), true, c.patHoje ? `${c.patHoje} hoje` : 'Em dia'),
            active: _dvHubTab === 'pats',
        },
        {
            act: 'hub', id: 'enc', label: 'Encomendas',
            val: String(c.encActivas),
            tone: c.encParciais ? 'warn' : 'info',
            meta: `<span class="dv4-kpi-meta">${c.encPendentes} pend. · ${c.encParciais} parc.</span>`,
            active: _dvHubTab === 'enc',
        },
        {
            act: 'hub', id: 'tools', label: 'Ferramentas',
            val: `${c.alocadas}<span class="dv4-of">/${c.totalFerr}</span>`,
            tone: c.atraso.length ? 'warn' : 'ok',
            meta: c.atraso.length
                ? `<span class="dv4-kpi-meta dv4-delta-bad">${c.atraso.length} em atraso</span>`
                : `<span class="dv4-kpi-meta">${c.alocadas ? 'Em campo' : 'Todas em armazém'}</span>`,
            active: _dvHubTab === 'tools',
        },
    ];

    return `<div class="dv4-strip" role="region" aria-label="Resumo operacional">${cells.map(k => `
        <button type="button" class="dv4-kpi-cell dv4-tone-${k.tone}${k.active ? ' is-active' : ''}" data-dv-act="${k.act}"${k.id ? ` data-dv-id="${k.id}"` : ''}>
            <span class="dv4-kpi-cell-top">
                <span class="dv4-kpi-cell-lbl">${k.label}</span>
                <span class="dv4-kpi-cell-dot"></span>
            </span>
            <span class="dv4-kpi-cell-row">
                <span class="dv4-kpi-cell-val">${k.val}</span>
                ${k.meta}
            </span>
        </button>`).join('')}</div>`;
}

// ── Hub Operacional Unificado com Abas ───────────────────────────────────────

function _dvHubPanelHtml(tab, c, alerts) {
    const esc = escapeHtml;

    if (tab === 'alertas') {
        const attn = alerts.filter(a => a.sev !== 'info');
        const info = alerts.filter(a => a.sev === 'info');
        const nAtt = attn.length;
        const hd = `<div class="dv4-hub-panel-hd">
            <span class="dv4-hub-panel-sub">${nAtt ? `${nAtt} ${_dvPl(nAtt, 'item requer atenção', 'itens requerem atenção')}` : 'Operação em dia'}</span>
        </div>`;
        if (!alerts.length) return hd + _dvEmpty('Sem alertas. Tudo em ordem.');
        const renderRow = a => `
            <button type="button" class="dv4-alert dv4-sev-${a.sev}" data-dv-act="${a.act}"${a.id ? ` data-dv-id="${a.id}"` : ''}>
                <span class="dv4-alert-ico">${_dvIco(a.ico, 17)}</span>
                <span class="dv4-alert-txt"><b>${a.title}</b><small>${a.sub}</small></span>
                <span class="dv4-alert-go">${_dvIco('chev', 16)}</span>
            </button>`;
        const attnHtml = attn.length ? attn.map(renderRow).join('') : _dvEmpty('Sem alertas críticos.');
        const infoHtml = info.length ? `<div class="dv4-alerts-sep">Informativo</div>${info.map(renderRow).join('')}` : '';
        return hd + `<div class="dv4-alerts">${attnHtml}${infoHtml}</div>`;
    }

    if (tab === 'pats') {
        const MAX = 8;
        const hd = `<div class="dv4-hub-panel-hd">
            <span class="dv4-hub-panel-sub">${c.patPendentes} ${_dvPl(c.patPendentes, 'PAT pendente', 'PATs pendentes')}${c.patUrgentes.length ? ` · ${c.patUrgentes.length} ${_dvPl(c.patUrgentes.length, 'urgente', 'urgentes')}` : ''}</span>
            <button type="button" class="dv4-link" data-dv-act="pats">Ver todas →</button>
        </div>`;
        if (!c.patsPend.length) return hd + _dvEmpty('Sem PATs pendentes');
        const rows = c.patsPend.slice(0, MAX).map(([id, p]) => {
            const dias = p.criadoEm ? _calcDias(p.criadoEm) : 0;
            const urg  = dias >= _DV_PAT_URGENTE_DIAS;
            return `<button type="button" class="dv4-row" data-dv-act="pat" data-dv-id="${esc(id)}">
                <span class="dv4-dot ${urg ? 'bad' : 'info'}"></span>
                <span class="dv4-row-main"><b>PAT ${esc(p.numero || '—')}</b><small>${esc(p.estabelecimento || 'Sem estabelecimento')}</small></span>
                <span class="dv4-age${urg ? ' urg' : ''}">${dias === 0 ? 'Hoje' : dias + 'd'}</span>
            </button>`;
        }).join('');
        return hd + `<div class="dv4-list">${rows}</div>${_dvMore(c.patsPend.length - MAX, 'pats')}`;
    }

    if (tab === 'enc') {
        const MAX = 6;
        const hd = `<div class="dv4-hub-panel-hd">
            <span class="dv4-hub-panel-sub">${c.encActivas} ${_dvPl(c.encActivas, 'encomenda ativa', 'encomendas ativas')}</span>
            <button type="button" class="dv4-link" data-dv-act="enc" data-dv-id="pendente">Ver todas →</button>
        </div>`;
        if (!c.encAtivas.length) return hd + _dvEmpty('Sem encomendas em curso');
        const rows = c.encAtivas.slice(0, MAX).map(([id, enc]) => {
            const linhas = Object.values(enc.linhas || {});
            const tot = linhas.reduce((s, l) => s + (parseFloat(l.qtd) || 0), 0);
            const rec = linhas.reduce((s, l) => s + Math.min(parseFloat(l.recebido) || 0, parseFloat(l.qtd) || 0), 0);
            const pct = tot > 0 ? Math.round(rec / tot * 100) : 0;
            const parcial = _encEstado(enc) === 'parcial';
            return `<button type="button" class="dv4-row dv4-row-col" data-dv-act="encdetail" data-dv-id="${esc(id)}">
                <span class="dv4-row-line"><span class="dv4-row-main"><b>Enc. ${esc(enc.num || '—')}</b><small>${esc(enc.fornecedor || '—')}</small></span>
                    <span class="dv4-badge ${parcial ? 'warn' : 'info'}">${parcial ? 'Parcial' : 'Pendente'}</span></span>
                <span class="dv4-prog"><span class="dv4-bar"><span class="dv4-bar-fill" style="width:${pct}%"></span></span><span class="dv4-pct">${pct}%</span></span>
            </button>`;
        }).join('');
        return hd + `<div class="dv4-list">${rows}</div>${_dvMore(c.encAtivas.length - MAX, 'enc', 'pendente')}`;
    }

    if (tab === 'tools') {
        const MAX = 7;
        const porColab = {};
        c.alocList.filter(t => t.colaborador).forEach(t => { (porColab[t.colaborador] = porColab[t.colaborador] || []).push(t); });
        const grupos = Object.entries(porColab).map(([colab, tools]) => ({
            colab, tools, dias: Math.max(...tools.map(t => t.dataEntrega ? _calcDias(t.dataEntrega) : 0)),
        })).sort((a, b) => b.dias - a.dias);
        const hd = `<div class="dv4-hub-panel-hd">
            <span class="dv4-hub-panel-sub">${c.alocadas} de ${c.totalFerr} ferramentas em campo</span>
            <button type="button" class="dv4-link" data-dv-act="tools">Ver painel →</button>
        </div>`;
        if (!grupos.length) return hd + _dvEmpty('Todas as ferramentas em armazém');
        const rows = grupos.slice(0, MAX).map(g => {
            const ini = g.colab.trim().split(/\s+/).map(p => p[0]).slice(0, 2).join('').toUpperCase();
            const late = g.dias >= _DV_ALERTA_DIAS;
            return `<button type="button" class="dv4-row" data-dv-act="tools">
                <span class="dv4-avatar">${esc(ini)}</span>
                <span class="dv4-row-main"><b>${esc(g.colab)}</b><small>${esc(g.tools.map(t => typeof _toolDisplayLabel === 'function' ? _toolDisplayLabel(t) : t.nome).join(' · '))}</small></span>
                <span class="dv4-badge ${late ? 'warn' : 'ok'}">${g.dias}d fora</span>
            </button>`;
        }).join('');
        return hd + `<div class="dv4-list">${rows}</div>${_dvMore(grupos.length - MAX, 'tools')}`;
    }

    if (tab === 'gases') {
        const gases = c.gases || [];
        const fmt   = _dvFmtKg;
        const isMgr = typeof currentRole !== 'undefined' && currentRole === 'manager';
        if (gases.length && (!_dvGasSelId || !gases.some(g => g.id === _dvGasSelId))) {
            _dvGasSelId = gases[0].id;
            _dvGasDraftQty = null;
        }
        const liveGases = gases.map(g => (g.id === _dvGasSelId && _dvGasDraftQty != null) ? { ...g, qty: _dvGasDraftQty } : g);
        const tot = liveGases.reduce((s, g) => s + g.qty, 0);
        const hd = `<div class="dv4-hub-panel-hd">
            <span class="dv4-hub-panel-sub" id="dv4-gas-total-sub">${liveGases.length} ${_dvPl(liveGases.length, 'tipo', 'tipos')} · ${fmt(tot)} kg no total${isMgr ? ' · arrasta a garrafa para ajustar' : ''}</span>
            <button type="button" class="dv4-link" data-dv-act="stock">Ver stock →</button>
        </div>`;
        if (!liveGases.length) return hd + _dvEmpty('Sem gases refrigerantes registados');
        const items = liveGases.map(g => {
            const isLow = g.qty <= g.alertAt;
            const isSel = g.id === _dvGasSelId;
            return `<div class="dv4-gas${isLow ? ' low' : ''}${isSel ? ' is-selected' : ''}" role="slider" tabindex="0"
                aria-label="${esc(g.name)}" aria-valuemin="0" aria-valuemax="${g.max}" aria-valuenow="${g.qty}"
                data-gas-id="${esc(g.id)}" data-gas-max="${g.max}" data-gas-alert="${g.alertAt}">
                <div class="dv4-gas-cyl-wrap">${_drawGasCylSvg(g)}</div>
                <span class="dv4-gas-name">${esc(g.name)}</span>
                <span class="dv4-gas-kg">${fmt(g.qty)} kg</span>
                ${isLow ? '<span class="dv4-chip dv4-chip-bad">Baixo</span>' : '<span class="dv4-gas-hint">OK</span>'}
            </div>`;
        }).join('');

        const selOrig = gases.find(g => g.id === _dvGasSelId);
        const selLive = liveGases.find(g => g.id === _dvGasSelId);
        const dirty   = !!(selOrig && selLive && Math.abs(selLive.qty - selOrig.qty) >= 0.05);
        const dockHtml = (isMgr && selLive) ? `<div class="dv4-gas-dock" id="dv4-gas-dock">
            <div class="dv4-gas-dock-info">
                <b>${esc(selLive.name)}</b>
                <span>${fmt(selLive.qty)} / ${fmt(selLive.max)} kg · alerta ≤ ${_dvFmtNum(selLive.alertAt)} kg</span>
            </div>
            <div class="dv4-gas-dock-ctrl">
                <button type="button" class="dv4-gas-step" data-dv-act="gas-step" data-dv-id="-1" aria-label="Retirar 1 kg">−1</button>
                <button type="button" class="dv4-gas-step" data-dv-act="gas-step" data-dv-id="-0.5" aria-label="Retirar 0,5 kg">−0,5</button>
                <button type="button" class="dv4-gas-step" data-dv-act="gas-step" data-dv-id="0.5" aria-label="Adicionar 0,5 kg">+0,5</button>
                <button type="button" class="dv4-gas-step" data-dv-act="gas-step" data-dv-id="1" aria-label="Adicionar 1 kg">+1</button>
                ${dirty ? `<button type="button" class="dv4-gas-save" data-dv-act="gas-save">Guardar</button>
                           <button type="button" class="dv4-gas-cancel" data-dv-act="gas-cancel" aria-label="Cancelar ajuste">✕</button>` : ''}
            </div>
        </div>` : '';

        return hd + `<div class="dv4-gases" id="dv4-gases-wrap">${items}</div>` + dockHtml;
    }

    // evolucao
    const tabs = _DV_METRICS.map(m =>
        `<button type="button" class="dv4-tab${m.key === _dvChartMetric ? ' active' : ''}" data-dv-act="chart" data-dv-id="${m.key}">${m.tab}</button>`
    ).join('');
    return `<div class="dv4-hub-panel-hd">
            <span class="dv4-hub-panel-sub">Evolução nos últimos ${_DV_HISTORY_DAYS} dias</span>
        </div>
        <div class="dv4-tabs" role="tablist">${tabs}</div>
        <div id="dv4-chart-body">${_dvChartBody(_dvChartMetric)}</div>`;
}

function _dvHubCard(c, alerts) {
    const nAtt   = alerts.filter(a => a.sev !== 'info').length;
    const hasBad = alerts.some(a => a.sev === 'bad');
    const lowGas = c.gases.filter(g => g.qty <= g.alertAt).length;

    const tabs = [
        { key: 'alertas',  label: 'Alertas',     cnt: nAtt,           tone: hasBad ? 'bad' : (nAtt ? 'warn' : 'ok') },
        { key: 'pats',     label: 'PATs',        cnt: c.patPendentes, tone: '' },
        { key: 'enc',      label: 'Encomendas',  cnt: c.encActivas,   tone: '' },
        { key: 'tools',    label: 'Ferramentas', cnt: c.alocadas,     tone: c.atraso.length ? 'warn' : '' },
    ];
    if (c.gases.length > 0) {
        tabs.push({ key: 'gases', label: 'Gases', cnt: lowGas || c.gases.length, tone: lowGas ? 'bad' : '' });
    }
    tabs.push({ key: 'evolucao', label: 'Evolução', cnt: null, tone: '' });

    if (!tabs.some(t => t.key === _dvHubTab)) _dvHubTab = 'alertas';

    const tabBtns = tabs.map(t => {
        const active = t.key === _dvHubTab;
        const cntCls = t.tone ? ` dv4-hub-cnt-${t.tone}` : '';
        const badge  = t.cnt !== null ? `<span class="dv4-hub-cnt${cntCls}">${t.cnt}</span>` : '';
        return `<button type="button" class="dv4-hub-tab${active ? ' active' : ''}" role="tab" aria-selected="${active}" data-dv-act="hub" data-dv-id="${t.key}">${t.label}${badge}</button>`;
    }).join('');

    return `<section class="dv4-card dv4-hub" id="dv4-hub-card">
        <div class="dv4-hub-tabs" role="tablist" aria-label="Secções operacionais">${tabBtns}</div>
        <div class="dv4-hub-body" id="dv4-hub-body">${_dvHubPanelHtml(_dvHubTab, c, alerts)}</div>
    </section>`;
}

function _dvHubSet(tab) {
    if (!tab) return;
    _dvHubTab = tab;
    if (tab !== 'gases') _dvGasDraftQty = null;
    document.querySelectorAll('#dv4-hub-card .dv4-hub-tab').forEach(b => {
        const isAct = b.dataset.dvId === tab;
        b.classList.toggle('active', isAct);
        b.setAttribute('aria-selected', String(isAct));
    });
    document.querySelectorAll('.dv4-strip .dv4-kpi-cell[data-dv-act="hub"]').forEach(k => {
        k.classList.toggle('is-active', k.dataset.dvId === tab);
    });
    const tabBar = document.querySelector('#dv4-hub-card .dv4-hub-tabs');
    if (tabBar?._mSlider) tabBar._mSlider.sync(false);
    const body = $id('dv4-hub-body');
    if (body && _dvLast?.c) {
        body.innerHTML = _dvHubPanelHtml(tab, _dvLast.c, _dvLast.alerts || []);
        body.classList.remove('dv4-hub-fade');
        void body.offsetWidth;
        body.classList.add('dv4-hub-fade');
        if (tab === 'gases') _dvBindGasControls();
    }
}

// ── Controlo Object-First das Garrafas de Gases (drag vertical + teclado) ────
function _dvRefreshGasView() {
    const body = $id('dv4-hub-body');
    if (!body || !_dvLast?.c || _dvHubTab !== 'gases') return;
    body.innerHTML = _dvHubPanelHtml('gases', _dvLast.c, _dvLast.alerts || []);
    _dvBindGasControls();
}

function _dvSetGasDraft(id, nextQty) {
    const g = _dvLast?.c?.gases?.find(x => x.id === id);
    if (!g) return;
    _dvGasSelId = id;
    const clamped = Math.max(0, Math.min(g.max, Math.round(nextQty * 10) / 10));
    _dvGasDraftQty = Math.abs(clamped - g.qty) < 0.05 ? null : clamped;
    _dvRefreshGasView();
}

async function _dvCommitGasDraft() {
    if (!requireManagerAccess()) return;
    const id = _dvGasSelId;
    const g  = _dvLast?.c?.gases?.find(x => x.id === id);
    if (!g || _dvGasDraftQty == null) return;
    const origQty = g.qty;
    const newQty  = _dvGasDraftQty;
    const saveBtn = document.querySelector('#dv4-gas-dock .dv4-gas-save');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = '…'; }
    try {
        const res = await _commitStockDelta(id, origQty, newQty);
        if (cache.stock.data?.[id]) cache.stock.data[id].quantidade = res.saved;
        if (typeof _invalidateSortedCache === 'function') _invalidateSortedCache();
        _dvGasDraftQty = null;
        renderDashboard(false);
        showToast(`${g.name}: ${_dvFmtKg(origQty)} → ${_dvFmtKg(res.saved)} kg`, 'success', {
            undoLabel: 'Desfazer',
            onUndo: async () => {
                try {
                    const back = await _commitStockDelta(id, res.saved, origQty);
                    if (cache.stock.data?.[id]) cache.stock.data[id].quantidade = back.saved;
                    renderDashboard(false);
                    showToast(`${g.name} reposto (${_dvFmtKg(back.saved)} kg)`, 'info');
                } catch (_) {
                    showToast('Erro ao repor gás', 'error');
                }
            }
        });
    } catch (e) {
        console.warn('[Dashboard] erro ao gravar gás:', e?.message);
        showToast('Erro ao atualizar garrafa', 'error');
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Guardar'; }
    }
}

function _dvBindGasControls() {
    const wrap = $id('dv4-gases-wrap');
    if (!wrap) return;
    const isMgr = typeof currentRole !== 'undefined' && currentRole === 'manager';

    wrap.querySelectorAll('.dv4-gas[data-gas-id]').forEach(el => {
        const gid   = el.dataset.gasId;
        const max   = parseFloat(el.dataset.gasMax) || 1;
        const alert = parseFloat(el.dataset.gasAlert) || 0;

        el.addEventListener('keydown', e => {
            if (!isMgr) return;
            const g = _dvLast?.c?.gases?.find(x => x.id === gid);
            if (!g) return;
            const cur = (gid === _dvGasSelId && _dvGasDraftQty != null) ? _dvGasDraftQty : g.qty;
            if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); _dvSetGasDraft(gid, cur + 0.5); }
            else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); _dvSetGasDraft(gid, cur - 0.5); }
            else if (e.key === 'Enter' && _dvGasDraftQty != null) { e.preventDefault(); _dvCommitGasDraft(); }
            else if (e.key === 'Escape' && _dvGasDraftQty != null) { e.preventDefault(); _dvGasDraftQty = null; _dvRefreshGasView(); }
        });

        let dragging = false, moved = false;
        const applyClientY = clientY => {
            const cyl = el.querySelector('.dv4-gas-cyl-wrap') || el;
            const r   = cyl.getBoundingClientRect();
            const topY = r.top + 20, botY = r.bottom - 4;
            const ratio = Math.max(0, Math.min(1, (botY - clientY) / Math.max(10, botY - topY)));
            const snapped = Math.round(ratio * max * 2) / 2; // passos de 0,5 kg
            _dvGasSelId = gid;
            _dvGasDraftQty = snapped;
            // Atualiza esta garrafa em 60fps sem desmontar o DOM durante o drag
            const gLive = { id: gid, name: el.querySelector('.dv4-gas-name')?.textContent || '', qty: snapped, max, alertAt: alert };
            const isLow = snapped <= alert;
            el.classList.toggle('low', isLow);
            el.classList.add('is-selected');
            el.setAttribute('aria-valuenow', String(snapped));
            const cylWrap = el.querySelector('.dv4-gas-cyl-wrap');
            if (cylWrap) cylWrap.innerHTML = _drawGasCylSvg(gLive);
            const kgEl = el.querySelector('.dv4-gas-kg');
            if (kgEl) kgEl.textContent = `${_dvFmtKg(snapped)} kg`;
            const dockSpan = document.querySelector('#dv4-gas-dock .dv4-gas-dock-info span');
            if (dockSpan) dockSpan.textContent = `${_dvFmtKg(snapped)} / ${_dvFmtKg(max)} kg · alerta ≤ ${_dvFmtNum(alert)} kg`;
        };

        el.addEventListener('pointerdown', e => {
            if (!isMgr) { nav('view-search'); return; }
            if (e.button !== 0 && e.pointerType === 'mouse') return;
            dragging = true;
            moved = false;
            el.classList.add('is-dragging');
            try { el.setPointerCapture(e.pointerId); } catch (_) {}
            const startY = e.clientY;
            const onMove = ev => {
                if (!dragging) return;
                if (!moved && Math.abs(ev.clientY - startY) > 4) moved = true;
                if (moved) applyClientY(ev.clientY);
            };
            const finish = () => {
                if (!dragging) return;
                dragging = false;
                el.classList.remove('is-dragging');
                el.removeEventListener('pointermove', onMove);
                el.removeEventListener('pointerup', finish);
                el.removeEventListener('pointercancel', finish);
                if (!moved) {
                    if (_dvGasSelId !== gid) {
                        _dvGasSelId = gid;
                        _dvGasDraftQty = null;
                    }
                }
                _dvRefreshGasView();
            };
            el.addEventListener('pointermove', onMove);
            el.addEventListener('pointerup', finish);
            el.addEventListener('pointercancel', finish);
        });
    });
}

// ── Montagem ─────────────────────────────────────────────────────────────────

function _dvHeader() {
    const now = new Date();
    const wd = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
    const mo = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
    return `<div class="dv4-head">
        <div>
            <h2 class="dv4-hello">Dashboard</h2>
            <p class="dv4-date">${wd[now.getDay()]}, ${now.getDate()} ${mo[now.getMonth()]}</p>
        </div>
        <button type="button" class="dv4-refresh" id="dv4-refresh-btn" data-dv-act="refresh" title="Atualizar" aria-label="Atualizar dashboard">${_dvIco('refresh', 16)}</button>
    </div>`;
}

function _dvDraw(el, c, rows) {
    const yest   = rows.find(r => r.date === _dashYesterday()) || null;
    const alerts = _dvAlerts(c);
    const series = {
        patPendentes: _dvSeries(rows, 'patPendentes', c.patPendentes),
        semStock:     _dvSeries(rows, 'semStock',     c.semStock),
        encActivas:   _dvSeries(rows, 'encActivas',   c.encActivas),
        alocadas:     _dvSeries(rows, 'alocadas',     c.alocadas),
    };
    _dvLast = { c, alerts, series };

    // Preserva rascunho em digitação nas Notas Rápidas durante refresh em background
    const prevInp   = $id('dv4-notas-inp');
    const prevSel   = $id('dv4-notas-cat');
    const draftText = prevInp ? prevInp.value : '';
    const draftCat  = prevSel ? prevSel.value : '';
    const hadFocus  = !!(prevInp && document.activeElement === prevInp);

    const notasHtml = typeof _dvNotasCard === 'function' ? _dvNotasCard() : '';

    const prevKpis = _dvPrevKpis;
    _dvPrevKpis = {
        total: c.total.toLocaleString('pt-PT'),
        semStock: String(c.semStock),
        pats: String(c.patPendentes),
        enc: String(c.encActivas),
    };

    el.innerHTML = _dvHeader()
        + _dvStrip(c, yest)
        + `<div class="dv4-split">${_dvHubCard(c, alerts)}${notasHtml}</div>`;

    // Anexa indicador deslizante contínuo às abas do Hub Operacional
    const hubTabs = el.querySelector('#dv4-hub-card .dv4-hub-tabs');
    if (hubTabs && typeof motionAttachSlider === 'function') {
        motionAttachSlider(hubTabs, '.dv4-hub-tab', { mode: 'underline', insetX: 10 });
    }
    if (_dvHubTab === 'gases') _dvBindGasControls();

    // Roll discreto nos KPIs que mudaram face ao render anterior
    if (prevKpis && typeof motionRollText === 'function') {
        const valEls = el.querySelectorAll('.dv4-strip .dv4-kpi-cell-val');
        const keys = ['total', 'semStock', 'pats', 'enc'];
        keys.forEach((k, i) => {
            const vEl = valEls[i];
            if (vEl && prevKpis[k] !== _dvPrevKpis[k]) {
                vEl.textContent = prevKpis[k];
                vEl.dataset.mVal = prevKpis[k];
                motionRollText(vEl, _dvPrevKpis[k], parseInt(_dvPrevKpis[k], 10) > parseInt(prevKpis[k], 10) ? 'up' : 'down');
            }
        });
    }

    if (draftText || hadFocus) {
        const nextInp = $id('dv4-notas-inp');
        const nextSel = $id('dv4-notas-cat');
        if (nextInp) {
            nextInp.value = draftText;
            if (hadFocus) {
                nextInp.focus();
                try { nextInp.setSelectionRange(draftText.length, draftText.length); } catch (_) {}
            }
        }
        if (nextSel && draftCat) nextSel.value = draftCat;
    }
}

function _dvSkeleton() {
    return '<div class="dv4-sk" style="height:44px"></div>'
         + '<div class="dv4-sk" style="height:64px"></div>'
         + '<div class="dv4-split"><div class="dv4-sk" style="height:360px"></div><div class="dv4-sk" style="height:360px"></div></div>';
}

// ── Cliques (listener único) ─────────────────────────────────────────────────

function _dvAction(act, id) {
    switch (act) {
        case 'refresh':   renderDashboard(true, true); break;
        case 'hub':       _dvHubSet(id); break;
        case 'chart':     _dvChartSet(id); break;
        case 'pats':      nav('view-pedidos'); break;
        case 'pat':       { const p = _patCache.data?.[id]; if (p) openPatDetail(id, p); break; }
        case 'stock':     _pendingZeroFilter = false; nav('view-search'); break;
        case 'zero':      _pendingZeroFilter = true;  nav('view-search'); break;
        case 'tools':     nav('view-tools'); break;
        case 'enc':       _encNextFilter = id || null; nav('view-encomendas'); break;
        case 'encdetail': if (_encData?.[id]) openEncDetail(id); break;
        case 'gas-step':  {
            const g = _dvLast?.c?.gases?.find(x => x.id === _dvGasSelId);
            if (g) {
                const cur = _dvGasDraftQty != null ? _dvGasDraftQty : g.qty;
                _dvSetGasDraft(g.id, cur + (parseFloat(id) || 0));
            }
            break;
        }
        case 'gas-save':   _dvCommitGasDraft(); break;
        case 'gas-cancel': _dvGasDraftQty = null; _dvRefreshGasView(); break;
        default:          if (typeof notasHandleAction === 'function') notasHandleAction(act, id); break;
    }
}

function _dvBindOnce(el) {
    if (el._dvBound) return;
    el._dvBound = true;
    el.addEventListener('click', e => {
        const t = e.target.closest('[data-dv-act]');
        if (t && el.contains(t)) _dvAction(t.dataset.dvAct, t.dataset.dvId);
    });
}

// ── Entrada ──────────────────────────────────────────────────────────────────

async function renderDashboard(force = false, fromBtn = false) {
    const el = $id('view-dashboard');
    if (!el) return;
    _dvBindOnce(el);
    const seq = ++_dvSeq;
    el.classList.add('dv4');

    // 1) Primeira vez: desenha já com o que existe em cache (ou um esqueleto)
    if (!el.dataset.dvDrawn) {
        if (cache.stock.data && cache.ferramentas.data) {
            _dvDraw(el, _dvCompute(cache.stock.data, cache.ferramentas.data), _dashHistory?.rows || []);
            el.dataset.dvDrawn = '1';
        } else {
            el.innerHTML = _dvSkeleton();
        }
    }
    el.classList.add('dv4-loading');
    $id('dv4-refresh-btn')?.classList.add('spinning');

    // 2) Dados frescos
    try {
        const ts = Date.now();
        const [stockData, ferrData, , , rows] = await Promise.all([
            fetchCollection('stock', force || ts > cache.stock.lastFetch + 60000),
            fetchCollection('ferramentas', force || ts > cache.ferramentas.lastFetch + 60000),
            _fetchPats(force || !_patCache.data),
            loadEncomendas(),
            _loadDashHistory(),
            (typeof fetchNotasRest === 'function' && (force || !_notasLoaded)) ? fetchNotasRest().catch(() => {}) : Promise.resolve(),
        ]);
        if (seq !== _dvSeq) return;

        const c = _dvCompute(stockData, ferrData);
        _saveDashSnapshot(c.total, c.semStock, c.alocadas, c.patPendentes, c.encActivas);
        _dvDraw(el, c, rows);
        el.dataset.dvDrawn = '1';
        if (fromBtn && typeof motionRefreshDone === 'function') {
            motionRefreshDone($id('dv4-refresh-btn'));
        }
    } catch (e) {
        console.warn('[dashboard] falha ao atualizar:', e?.message);
        if (!el.dataset.dvDrawn) el.innerHTML = '<div class="dv4-card"><div class="dv4-empty"><span>Não foi possível carregar o dashboard. Verifica a ligação.</span></div><button type="button" class="dv4-more" data-dv-act="refresh">Tentar de novo</button></div>';
    } finally {
        if (seq === _dvSeq) {
            el.classList.remove('dv4-loading');
            $id('dv4-refresh-btn')?.classList.remove('spinning');
        }
    }
}
