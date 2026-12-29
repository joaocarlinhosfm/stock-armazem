// ─────────────────────────────────────────────────────────────────────────────
// reports.js — Gestão Armazém v6.96
// Relatórios operacionais: snapshots mensais versionados (/relatorios),
// janelas móveis (7d/14d/30d) com comparação justa, movimentos (/movimentos),
// Donut sem dupla contagem, decomposição por origem, Rutura & Reposição,
// Atividade por Técnico, observações automáticas e exportação Excel (.xlsx).
//
// Dependências:
//   icons.js  → ico
//   utils.js  → BASE_URL, _calcDias, escapeHtml, $id, $el, loadChart, loadXlsx, showToast
//   auth.js   → authUrl, requireManagerAccess
//   app.js    → cache, fetchCollection, apiFetch, queueAdd
//   pats.js   → _patCache, _fetchPats
// ─────────────────────────────────────────────────────────────────────────────

const REL_URL = `${BASE_URL}/relatorios`;
const MOV_URL = `${BASE_URL}/movimentos`;

const _REL_PAT_URGENTE_DIAS = 20;
const _REL_R3 = n => Math.round((Number(n) || 0) * 1000) / 1000;

let _relMesOffset  = 0;        // 0 = mês actual, -1 = anterior, etc.
let _relRange      = 'mes';    // 'mes' | '30' | '14' | '7'
let _relDonutChart = null;     // instância Chart.js — destruída antes de recriar
let _relSeq        = 0;        // protege contra cliques rápidos / race conditions
let _relLastSnap   = null;     // último snapshot renderizado (usado na exportação Excel)
const _relSnapCache = new Map(); // cache em memória de snapshots mensais lidos

// ── Limpeza automática de movimentos antigos ──────────────────────────────
// Corre em background no arranque. Apaga movimentos com >90 dias.
// Requer índice em /movimentos: ".indexOn": ["ts", "mes"]
const _PRUNE_MOV_KEY     = 'hiperfrio-prune-mov-ts';
const _PRUNE_MOV_FREQ_MS = 7 * 24 * 60 * 60 * 1000;  // 1x por semana
const _PRUNE_MOV_TTL_MS  = 90 * 24 * 60 * 60 * 1000; // >90 dias

async function _pruneMovimentos() {
    if (!navigator.onLine) return;
    const lastRun = parseInt(localStorage.getItem(_PRUNE_MOV_KEY) || '0', 10);
    if (Date.now() - lastRun < _PRUNE_MOV_FREQ_MS) return;

    try {
        const cutoff = Date.now() - _PRUNE_MOV_TTL_MS;
        const url  = await authUrl(`${MOV_URL}.json?orderBy="ts"&endAt=${cutoff}`);
        const res  = await _fetchWithTimeout(url, {}, 15000);
        if (!res.ok) return;
        const data = await res.json();
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            localStorage.setItem(_PRUNE_MOV_KEY, Date.now().toString());
            return;
        }

        const expirados = Object.keys(data);
        if (expirados.length === 0) {
            localStorage.setItem(_PRUNE_MOV_KEY, Date.now().toString());
            return;
        }

        const BATCH = 20;
        for (let i = 0; i < expirados.length; i += BATCH) {
            const lote = expirados.slice(i, i + BATCH);
            await Promise.allSettled(
                lote.map(id => apiFetch(`${MOV_URL}/${id}.json`, { method: 'DELETE' }))
            );
            if (i + BATCH < expirados.length) await new Promise(r => setTimeout(r, 300));
        }

        localStorage.setItem(_PRUNE_MOV_KEY, Date.now().toString());
    } catch (e) {
        console.warn('[pruneMovimentos] erro:', e?.message);
    }
}

// ── Utilitários de data ────────────────────────────────────────────────────
function _mesKey(offset = 0) {
    const d = new Date();
    d.setDate(1); // evita rollover em dias 29–31
    d.setMonth(d.getMonth() + offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function _isMesKey(key) {
    return typeof key === 'string' && /^\d{4}-\d{2}$/.test(key);
}

function _relDaysInMonth(key) {
    if (!_isMesKey(key)) return 30;
    const [y, m] = key.split('-').map(Number);
    return new Date(y, m, 0).getDate() || 30;
}

function _mesLabel(key) {
    if (!_isMesKey(key)) {
        const m = String(key || '').match(/^(\d+)d$/);
        if (m) return `Últimos ${m[1]} dias`;
        return String(key || '—');
    }
    const [y, m] = key.split('-');
    const nomes = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho',
                   'Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];
    return `${nomes[parseInt(m, 10) - 1] || m} ${y}`;
}

function _mesRange(key) {
    const [y, m] = key.split('-').map(Number);
    const ini = new Date(y, m - 1, 1, 0, 0, 0, 0).getTime();
    const fim = new Date(y, m,     1, 0, 0, 0, 0).getTime() - 1;
    return { ini, fim };
}

// Parse de ev.data (string ISO) tratando date-only YYYY-MM-DD como meia-noite local
function _relParseEvTs(s) {
    if (!s) return 0;
    if (typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)) {
        const [y, m, d] = s.split('-').map(Number);
        return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
    }
    return new Date(s).getTime();
}

// ── Registar movimento de stock ───────────────────────────────────────────
// tipo: 'saida_pat' | 'saida_manual' | 'saida_guia' | 'saida_inventario' | 'remocao' | 'estorno_guia'
async function registarMovimento(tipo, itemId, codigo, nome, quantidade) {
    if (!codigo) return;
    const mov = {
        tipo,
        itemId:     itemId || null,
        codigo:     String(codigo).toUpperCase(),
        nome:       nome || '',
        quantidade: Math.abs(Number(quantidade) || 1),
        ts:         Date.now(),
        mes:        _mesKey(0),
    };
    try {
        await apiFetch(`${MOV_URL}.json`, { method: 'POST', body: JSON.stringify(mov) });
    } catch (_e) {
        if (!navigator.onLine) {
            queueAdd({ url: `${MOV_URL}.json`, method: 'POST', body: JSON.stringify(mov) });
        }
    }
}

// ── Fetch helpers ─────────────────────────────────────────────────────────
async function _relFetchMovsByMes(mesKey) {
    try {
        const movUrl = await authUrl(`${MOV_URL}.json?orderBy="mes"&equalTo="${mesKey}"`);
        const movRes = await _fetchWithTimeout(movUrl, {}, 15000);
        const data   = movRes.ok ? (await movRes.json() || {}) : {};
        if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
        return Object.values(data);
    } catch (_e) {
        return [];
    }
}

async function _relFetchGuiasByRange(ini, fim) {
    try {
        const guiasUrl = await authUrl(
            `${BASE_URL}/guias.json?orderBy="separadoEm"&startAt=${ini}&endAt=${fim}`
        );
        const guiasRes  = await _fetchWithTimeout(guiasUrl, {}, 15000);
        const guiasData = guiasRes.ok ? (await guiasRes.json() || {}) : {};
        if (guiasData && typeof guiasData === 'object' && !Array.isArray(guiasData)) {
            return Object.values(guiasData).filter(g => g && g.separadoEm >= ini && g.separadoEm <= fim);
        }
    } catch (_e) {
        // fallback: usar cache de guias se disponível em memória
    }
    if (typeof _guiasCache !== 'undefined' && _guiasCache?.data) {
        return Object.values(_guiasCache.data).filter(g => g && g.separadoEm >= ini && g.separadoEm <= fim);
    }
    return [];
}

// ── Motor único de cálculo (partilhado entre mês e janelas móveis) ────────
function _relComputeMetrics({ ini, fim, periodoKey, periodoLabel, diasPeriodo, pats, ferrData, movList, guiasList, stockData }) {
    const endCap = Math.min(fim, Date.now());

    // 1. Lookup de stock (unidades + artigos a zero)
    const unidadePorCodigo = {};
    const stockByCodigo    = {};
    let stockZero = 0;
    Object.values(stockData || {}).forEach(item => {
        if (!item || !item.codigo) return;
        const codU = String(item.codigo).trim().toUpperCase();
        unidadePorCodigo[codU] = item.unidade || 'un';
        stockByCodigo[codU]    = item;
        if ((Number(item.quantidade) || 0) === 0) stockZero++;
    });

    // 2. PATs criadas no período + PATs levantadas no período
    const patsMes = (pats || []).filter(p => p && p.criadoEm >= ini && p.criadoEm <= fim);
    const patsLevantadas = (pats || []).filter(p => {
        if (!p) return false;
        const levTs = p.levantadoEm || p.saidaEm;
        return levTs && levTs >= ini && levTs <= fim;
    });

    // 4 fatias mutuamente exclusivas sobre patsMes (soma exacta = totalPats)
    let levPrazo = 0, levAtraso = 0, pendNormais = 0, pendUrgentes = 0;
    const pendentesList = [];
    patsMes.forEach(p => {
        const closed = p.status === 'levantado' || p.status === 'historico' || !!(p.levantadoEm || p.saidaEm);
        if (closed) {
            const levTs = p.levantadoEm || p.saidaEm || endCap;
            const dias  = _calcDias(p.criadoEm, levTs);
            if (dias >= _REL_PAT_URGENTE_DIAS) levAtraso++; else levPrazo++;
        } else {
            pendentesList.push(p);
            const dias = _calcDias(p.criadoEm, endCap);
            if (dias >= _REL_PAT_URGENTE_DIAS) pendUrgentes++; else pendNormais++;
        }
    });

    // Duração média de levantamento (apenas fechadas) + idade média das pendentes
    const comDuracao = patsLevantadas.filter(p => p.criadoEm && (p.levantadoEm || p.saidaEm));
    const duracaoMedia = comDuracao.length
        ? Math.round(comDuracao.reduce((a, p) => a + _calcDias(p.criadoEm, p.levantadoEm || p.saidaEm), 0) / comDuracao.length)
        : null;
    const idadeMediaPendentes = pendentesList.length
        ? Math.round(pendentesList.reduce((a, p) => a + _calcDias(p.criadoEm, endCap), 0) / pendentesList.length)
        : null;

    // 3. Técnicos: PATs levantadas + Guias separadas
    const porFunc = {};
    patsLevantadas.forEach(p => {
        const f = String(p.funcionario || 'Sem funcionário').trim().toUpperCase();
        porFunc[f] = (porFunc[f] || 0) + 1;
    });

    const guiasCount = (guiasList || []).length;
    const guiasPorTecnico = {};
    (guiasList || []).forEach(g => {
        const t = String(g.tecnico || 'Sem técnico').trim().toUpperCase();
        guiasPorTecnico[t] = (guiasPorTecnico[t] || 0) + 1;
    });

    const tecMap = {};
    Object.entries(porFunc).forEach(([nome, n]) => {
        if (!tecMap[nome]) tecMap[nome] = { nome, pats: 0, guias: 0, total: 0 };
        tecMap[nome].pats  += n;
        tecMap[nome].total += n;
    });
    Object.entries(guiasPorTecnico).forEach(([nome, n]) => {
        if (!tecMap[nome]) tecMap[nome] = { nome, pats: 0, guias: 0, total: 0 };
        tecMap[nome].guias += n;
        tecMap[nome].total += n;
    });
    const topTecnicos = Object.values(tecMap)
        .sort((a, b) => b.total - a.total || b.pats - a.pats || a.nome.localeCompare(b.nome, 'pt'))
        .slice(0, 8);

    // 4. Movimentos / Saídas (com decomposição real por origem + estornos)
    const saidasPorTipo = { saida_pat: 0, saida_guia: 0, saida_manual: 0, saida_inventario: 0, remocao: 0 };
    const buckets = { todas: {}, pat: {}, guia: {}, manual: {}, inventario: {} };
    let totalSaidasReal = 0;

    const _addRef = (map, codU, codigo, nome, delta, unidade) => {
        if (!map[codU]) map[codU] = { codigo, nome: nome || '', qty: 0, unidade };
        map[codU].qty = _REL_R3(map[codU].qty + delta);
        if (!map[codU].nome && nome) map[codU].nome = nome;
    };

    (movList || []).forEach(m => {
        if (!m || !m.codigo) return;
        const qtd        = Number(m.quantidade) || 1;
        const codU       = String(m.codigo).trim().toUpperCase();
        const unidade    = unidadePorCodigo[codU] || 'un';
        const isEstorno  = typeof m.tipo === 'string' && m.tipo.startsWith('estorno_');
        const delta      = isEstorno ? -qtd : qtd;
        const tipoBucket = isEstorno ? m.tipo.replace(/^estorno_/, 'saida_') : m.tipo;

        totalSaidasReal = _REL_R3(totalSaidasReal + delta);
        if (saidasPorTipo[tipoBucket] !== undefined) {
            saidasPorTipo[tipoBucket] = _REL_R3(saidasPorTipo[tipoBucket] + delta);
        }

        _addRef(buckets.todas, codU, m.codigo, m.nome, delta, unidade);
        if (tipoBucket === 'saida_pat')                                      _addRef(buckets.pat,        codU, m.codigo, m.nome, delta, unidade);
        else if (tipoBucket === 'saida_guia')                                _addRef(buckets.guia,       codU, m.codigo, m.nome, delta, unidade);
        else if (tipoBucket === 'saida_manual' || tipoBucket === 'remocao')  _addRef(buckets.manual,     codU, m.codigo, m.nome, delta, unidade);
        else if (tipoBucket === 'saida_inventario')                          _addRef(buckets.inventario, codU, m.codigo, m.nome, delta, unidade);
    });

    Object.keys(saidasPorTipo).forEach(k => { if (saidasPorTipo[k] < 0) saidasPorTipo[k] = 0; });
    if (totalSaidasReal < 0) totalSaidasReal = 0;

    const _topOf = map => Object.values(map).filter(r => r.qty > 0).sort((a, b) => b.qty - a.qty).slice(0, 5);
    const topPorTipo = {
        todas:      _topOf(buckets.todas),
        pat:        _topOf(buckets.pat),
        guia:       _topOf(buckets.guia),
        manual:     _topOf(buckets.manual),
        inventario: _topOf(buckets.inventario),
    };
    const top5     = topPorTipo.todas;
    const topGuias = topPorTipo.guia;

    // Artigos mais consumidos no período actualmente com stock = 0
    const topEsgotados = Object.values(buckets.todas)
        .filter(r => {
            if (r.qty <= 0) return false;
            const item = stockByCodigo[String(r.codigo).trim().toUpperCase()];
            return item && (Number(item.quantidade) || 0) === 0;
        })
        .sort((a, b) => b.qty - a.qty)
        .slice(0, 5);

    // 5. Ferramentas: requisições e dias fora (limitado a endCap para não contar dias futuros)
    const ferrCount = {};
    const ferrDias  = [];
    Object.values(ferrData || {}).forEach(t => {
        if (!t || !t.nome) return;
        const label = typeof _toolDisplayLabel === 'function' ? _toolDisplayLabel(t) : t.nome;
        const hist  = t.historico
            ? Object.values(t.historico).sort((a, b) => _relParseEvTs(a.data) - _relParseEvTs(b.data))
            : [];

        let diasFora  = 0;
        let lastAtrib = null;
        hist.forEach(ev => {
            const evTs = _relParseEvTs(ev.data);
            if (!evTs) return;
            if (ev.acao === 'atribuida') {
                if (evTs >= ini && evTs <= endCap) {
                    ferrCount[label] = (ferrCount[label] || 0) + 1;
                }
                if (evTs <= endCap) lastAtrib = Math.max(evTs, ini);
            } else if (ev.acao === 'devolvida' && lastAtrib) {
                const devTs = Math.min(evTs, endCap);
                if (devTs > lastAtrib) diasFora += Math.max(1, Math.round((devTs - lastAtrib) / 86_400_000));
                lastAtrib = null;
            }
        });

        if (lastAtrib && t.status === 'alocada' && endCap > lastAtrib) {
            diasFora += Math.max(1, Math.round((endCap - lastAtrib) / 86_400_000));
        }
        diasFora = Math.min(diasFora, Math.max(1, diasPeriodo || 30));
        if (diasFora > 0) ferrDias.push({ nome: label, dias: diasFora });
    });

    const topFerr = Object.entries(ferrCount)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([nome, count]) => ({ nome, count }));
    const topFerrDias = ferrDias.sort((a, b) => b.dias - a.dias).slice(0, 5);

    // 6. Top clientes
    const clienteCount = {};
    patsMes.forEach(p => {
        const nome = (p.estabelecimento || 'Sem estabelecimento').trim();
        if (!clienteCount[nome]) clienteCount[nome] = { nome, total: 0, levantadas: 0, pendentes: 0, comGuia: 0 };
        clienteCount[nome].total++;
        const closed = p.status === 'levantado' || p.status === 'historico' || !!(p.levantadoEm || p.saidaEm);
        if (closed) clienteCount[nome].levantadas++; else clienteCount[nome].pendentes++;
        if (p.separacao) clienteCount[nome].comGuia++;
    });
    const topClientes = Object.values(clienteCount)
        .sort((a, b) => b.total - a.total || a.nome.localeCompare(b.nome, 'pt'))
        .slice(0, 5);

    // Campos legacy mantidos para retrocompatibilidade
    const levantadasComGuia = patsLevantadas.filter(p => !!p.separacao).length;
    const levantadasSemGuia = patsLevantadas.length - levantadasComGuia;
    const historicoMes      = patsMes.filter(p => p.status === 'historico').length;

    return {
        mes:                 periodoKey,
        periodoLabel,
        diasPeriodo:         Math.max(1, diasPeriodo || 30),
        totalPats:           patsMes.length,
        levantadas:          patsLevantadas.length,
        levPrazo,
        levAtraso,
        pendNormais,
        pendUrgentes,
        levantadasComGuia,
        levantadasSemGuia,
        comGuia:             levantadasComGuia,
        pendentes:           pendentesList.length,
        historico:           historicoMes,
        duracaoMedia,
        idadeMediaPendentes,
        totalSaidas:         totalSaidasReal,
        saidasPorTipo,
        porFunc,
        guiasPorTecnico,
        topTecnicos,
        guiasCount,
        stockZero,
        top5,
        topGuias,
        topPorTipo,
        topEsgotados,
        topFerr,
        topClientes,
        topFerrDias,
        ts:                  Date.now(),
    };
}

// ── Snapshot mensal ────────────────────────────────────────────────────────
async function _buildSnapshot(mesKey) {
    const { ini, fim } = _mesRange(mesKey);
    const isMesCorrente = mesKey === _mesKey(0);

    const [patsRaw, ferrData, stockData, movList, guiasList] = await Promise.all([
        isMesCorrente ? _fetchPats(true) : Promise.resolve(_patCache.data || {}),
        isMesCorrente ? fetchCollection('ferramentas', true) : Promise.resolve(cache.ferramentas.data || {}),
        fetchCollection('stock', false).catch(() => ({})),
        _relFetchMovsByMes(mesKey),
        _relFetchGuiasByRange(ini, fim),
    ]);

    return _relComputeMetrics({
        ini,
        fim,
        periodoKey:   mesKey,
        periodoLabel: _mesLabel(mesKey),
        diasPeriodo:  _relDaysInMonth(mesKey),
        pats:         Object.values(patsRaw || {}),
        ferrData:     ferrData || {},
        movList,
        guiasList,
        stockData:    stockData || {},
    });
}

// Normaliza snapshots antigos (anteriores à v6.92) sem partir o layout
function _relNormalizeSnap(snap, fallbackKey) {
    if (!snap) return null;
    const key = snap.mes || fallbackKey || _mesKey(_relMesOffset);
    const s = { ...snap };
    s.mes          = key;
    s.periodoLabel = snap.periodoLabel || _mesLabel(key);
    s.diasPeriodo  = snap.diasPeriodo  || (_isMesKey(key) ? _relDaysInMonth(key) : (parseInt(key, 10) || 30));

    // Donut compatível com snapshots antigos (sem dupla contagem de historico)
    if (s.levPrazo == null) {
        const total = Number(s.totalPats) || 0;
        const pend  = Math.min(Number(s.pendentes) || 0, total);
        const lev   = Math.max(0, total - pend);
        s.levPrazo     = lev;
        s.levAtraso    = 0;
        s.pendNormais  = pend;
        s.pendUrgentes = 0;
    }

    if (!s.topPorTipo) {
        s.topPorTipo = {
            todas:      s.top5     || [],
            pat:        [],
            guia:       s.topGuias || [],
            manual:     [],
            inventario: [],
        };
    }

    if (!s.topTecnicos) {
        const m = {};
        Object.entries(s.porFunc || {}).forEach(([nome, n]) => {
            const k = String(nome).trim().toUpperCase();
            if (!m[k]) m[k] = { nome: k, pats: 0, guias: 0, total: 0 };
            m[k].pats += n; m[k].total += n;
        });
        Object.entries(s.guiasPorTecnico || {}).forEach(([nome, n]) => {
            const k = String(nome).trim().toUpperCase();
            if (!m[k]) m[k] = { nome: k, pats: 0, guias: 0, total: 0 };
            m[k].guias += n; m[k].total += n;
        });
        s.topTecnicos = Object.values(m).sort((a, b) => b.total - a.total).slice(0, 8);
    }

    if (!Array.isArray(s.topEsgotados)) s.topEsgotados = [];
    return s;
}

// ── Guardar snapshot (versioning até 5 versões) ───────────────────────────
const SNAPSHOT_VERSIONS_KEEP = 5;

async function _guardarSnapshot(mesKey) {
    try {
        const snap = await _buildSnapshot(mesKey);
        const url  = await authUrl(`${REL_URL}/${mesKey}.json`);
        let nextN = 1;
        let existingVersions = [];
        let dataOld = null;

        try {
            const res = await _fetchWithTimeout(url, {}, 15000);
            dataOld   = res.ok ? await res.json() : null;
            if (dataOld && typeof dataOld === 'object') {
                if (dataOld.current) {
                    existingVersions = Object.keys(dataOld)
                        .filter(k => /^v\d+$/.test(k))
                        .sort((a, b) => parseInt(a.slice(1), 10) - parseInt(b.slice(1), 10));
                    const lastN = existingVersions.length
                        ? parseInt(existingVersions[existingVersions.length - 1].slice(1), 10)
                        : 0;
                    nextN = lastN + 1;
                } else if (dataOld.ts || dataOld.mes) {
                    existingVersions = ['v1'];
                    nextN = 2;
                }
            }
        } catch (e) { console.warn('[Relatório] leitura versão anterior:', e?.message); }

        const newVersion = `v${nextN}`;
        const isMigracaoLegacy = existingVersions.length === 1 && existingVersions[0] === 'v1' && nextN === 2;

        if (isMigracaoLegacy) {
            const fullPayload = { current: newVersion, [newVersion]: snap };
            if (dataOld && !dataOld.current && (dataOld.ts || dataOld.mes)) fullPayload.v1 = dataOld;
            await apiFetch(`${REL_URL}/${mesKey}.json`, { method: 'PUT', body: JSON.stringify(fullPayload) });
        } else {
            await apiFetch(`${REL_URL}/${mesKey}.json`, {
                method: 'PATCH',
                body:   JSON.stringify({ [newVersion]: snap, current: newVersion }),
            });
        }

        const allVersions = [...existingVersions, newVersion];
        if (allVersions.length > SNAPSHOT_VERSIONS_KEEP) {
            const paraApagar = allVersions.slice(0, allVersions.length - SNAPSHOT_VERSIONS_KEEP);
            await Promise.allSettled(paraApagar.map(v =>
                apiFetch(`${REL_URL}/${mesKey}/${v}.json`, { method: 'DELETE' })
                    .catch(e => console.warn('[Relatório] retenção versão:', v, e?.message))
            ));
        }

        _relSnapCache.set(mesKey, snap);
        return snap;
    } catch (e) {
        console.warn('[Relatório] falha ao guardar snapshot:', e?.message);
        return null;
    }
}

async function _lerSnapshot(mesKey, force = false) {
    if (!force && _relSnapCache.has(mesKey)) return _relSnapCache.get(mesKey);
    try {
        const url = await authUrl(`${REL_URL}/${mesKey}.json`);
        const res = await _fetchWithTimeout(url, {}, 15000);
        if (!res.ok) return null;
        const data = await res.json();
        let snap = null;
        if (data && data.current && data[data.current]) snap = data[data.current];
        else if (data && (data.ts || data.mes || data.totalPats != null)) snap = data;
        _relSnapCache.set(mesKey, snap);
        return snap;
    } catch (_e) {
        return null;
    }
}

// ── Auto-fechar mês no dia 1 ──────────────────────────────────────────────
const _REL_LAST_CLOSE_KEY = 'hiperfrio-rel-last-close';
let _autoFecharRunning = false;

async function _autoFecharMesSeNecessario() {
    if (_autoFecharRunning) return;
    _autoFecharRunning = true;
    try {
        const today       = new Date();
        const mesAnterior = _mesKey(-1);
        const lastClose   = localStorage.getItem(_REL_LAST_CLOSE_KEY);
        if (lastClose === mesAnterior) return;

        if (today.getDate() === 1 || !lastClose) {
            const existing = await _lerSnapshot(mesAnterior, true);
            if (!existing) await _guardarSnapshot(mesAnterior);
            localStorage.setItem(_REL_LAST_CLOSE_KEY, mesAnterior);
        }
    } catch (e) {
        console.warn('[Relatório] auto-fechar falhou:', e?.message);
    } finally {
        _autoFecharRunning = false;
    }
}

async function _relSalvarSnapshotSePreciso(mesKey) {
    if (mesKey === _mesKey(0)) {
        await _guardarSnapshot(mesKey);
        return;
    }
    try {
        const existing = await _lerSnapshot(mesKey, true);
        if (!existing || existing.totalSaidas === undefined) {
            await _guardarSnapshot(mesKey);
        }
    } catch (_e) {}
}

async function _relSalvarPatAntesDeApagar(pat) {
    if (!pat?.criadoEm) return;
    const refTs  = pat.levantadoEm || pat.saidaEm || pat.criadoEm;
    const d      = new Date(refTs);
    const mesKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    await _relSalvarSnapshotSePreciso(mesKey);
}

// ── Fechar mês manualmente ────────────────────────────────────────────────
async function relFecharMes() {
    if (!requireManagerAccess()) return;
    const mesKey = _mesKey(_relMesOffset);
    if (_relMesOffset < 0) {
        const existing = await _lerSnapshot(mesKey, true);
        if (existing) {
            showToast(`Relatório de ${_mesLabel(mesKey)} já existe. Navega para o mês actual para fechar.`, 'error');
            return;
        }
    }
    const btn = $id('rel-fechar-btn');
    const origFecharHtml = ico('save', { size: 13, strokeWidth: 2.1 }) + ' Fechar mês';
    if (btn) { btn.disabled = true; btn.textContent = 'A guardar...'; }
    const snap = await _guardarSnapshot(mesKey);
    if (snap) {
        if (btn && typeof motionButtonDone === 'function') motionButtonDone(btn, 'Guardado', { restoreHtml: origFecharHtml, holdMs: 1000 });
        else if (btn) { btn.disabled = false; btn.innerHTML = origFecharHtml; }
        showToast(`Relatório de ${_mesLabel(mesKey)} guardado!`);
        renderRelatorio();
    } else {
        if (btn) { btn.disabled = false; btn.innerHTML = origFecharHtml; if (typeof motionShake === 'function') motionShake(btn); }
        showToast('Erro ao guardar relatório', 'error');
    }
}

// ── Navegação de mês e período ────────────────────────────────────────────
function relMoveMonth(delta) {
    _relMesOffset += delta;
    if (_relMesOffset > 0)   _relMesOffset = 0;
    if (_relMesOffset < -24) _relMesOffset = -24;
    renderRelatorio();
}

function relSetRange(range) {
    _relRange = range;
    document.querySelectorAll('.relx-range-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.range === range);
    });
    renderRelatorio();
}

// ── Fetch período / janelas móveis (com período anterior justo) ───────────
async function _relBuildWindowPair(ndays) {
    const now     = Date.now();
    const curIni  = now - ndays * 86_400_000;
    const prevIni = now - ndays * 2 * 86_400_000;
    const prevFim = curIni - 1;

    // Meses necessários para cobrir 2*ndays (até 3 meses no caso de 30d×2)
    const months = new Set();
    const cursor = new Date(prevIni);
    cursor.setDate(1);
    const limit = new Date(now);
    limit.setDate(1);
    while (cursor <= limit) {
        months.add(`${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}`);
        cursor.setMonth(cursor.getMonth() + 1);
    }

    const [patsRaw, ferrData, stockData, guiasAll, ...movLists] = await Promise.all([
        _fetchPats(false).catch(() => ({})),
        fetchCollection('ferramentas', false).catch(() => ({})),
        fetchCollection('stock', false).catch(() => ({})),
        _relFetchGuiasByRange(prevIni, now),
        ...[...months].map(mk => _relFetchMovsByMes(mk)),
    ]);

    const pats     = Object.values(patsRaw || {});
    const allMovs  = movLists.flat();
    const curMovs  = allMovs.filter(m => m && m.ts >= curIni && m.ts <= now);
    const prevMovs = allMovs.filter(m => m && m.ts >= prevIni && m.ts <= prevFim);
    const curGuias  = guiasAll.filter(g => g.separadoEm >= curIni && g.separadoEm <= now);
    const prevGuias = guiasAll.filter(g => g.separadoEm >= prevIni && g.separadoEm <= prevFim);

    const cur = _relComputeMetrics({
        ini: curIni, fim: now,
        periodoKey: `${ndays}d`, periodoLabel: `Últimos ${ndays} dias`, diasPeriodo: ndays,
        pats, ferrData, movList: curMovs, guiasList: curGuias, stockData,
    });
    const prev = _relComputeMetrics({
        ini: prevIni, fim: prevFim,
        periodoKey: `${ndays}d-prev`, periodoLabel: `${ndays} dias anteriores`, diasPeriodo: ndays,
        pats, ferrData, movList: prevMovs, guiasList: prevGuias, stockData,
    });
    return { cur, prev };
}

// Lê os últimos N meses em PARALELO (com cache) e devolve séries + os 3 meses anteriores
async function _relFetchHistoricoParalelo(n, currentLiveSnap) {
    const keys = [];
    for (let i = n - 1; i >= 0; i--) {
        keys.push(_mesKey(_relMesOffset - i));
    }
    const todayKey = _mesKey(0);
    const snaps = await Promise.all(keys.map(mk => {
        if (mk === todayKey && currentLiveSnap && _relRange === 'mes' && _relMesOffset === 0) {
            return Promise.resolve(currentLiveSnap);
        }
        return _lerSnapshot(mk);
    }));

    const sparkData = { pats: [], saidas: [], duracao: [], guias: [] };
    snaps.forEach(s => {
        sparkData.pats.push(s?.totalPats || 0);
        const sai = s?.totalSaidas ?? (s?.top5 || []).reduce((a, b) => a + (b.qty || 0), 0);
        sparkData.saidas.push(sai || 0);
        sparkData.duracao.push(s?.duracaoMedia || 0);
        sparkData.guias.push(s?.guiasCount || 0);
    });

    // Índices dos 3 meses imediatamente anteriores ao mês seleccionado (último elemento é o mês actual)
    const len = snaps.length;
    return {
        sparkData,
        snapAnt:  len >= 2 ? snaps[len - 2] : null,
        snapAnt2: len >= 3 ? snaps[len - 3] : null,
        snapAnt3: len >= 4 ? snaps[len - 4] : null,
    };
}

// ── Renderizar relatório ──────────────────────────────────────────────────
async function renderRelatorio(resetToCurrent = false) {
    if (resetToCurrent) {
        _relMesOffset = 0;
        _relRange     = 'mes';
        document.querySelectorAll('.relx-range-btn').forEach(b => {
            b.classList.toggle('active', b.dataset.range === 'mes');
        });
    }

    const seq = ++_relSeq;
    try { await loadChart(); } catch (_e) { console.warn('[Relatório] Chart.js não carregou:', _e?.message); }
    if (seq !== _relSeq) return;

    const mesKey  = _mesKey(_relMesOffset);
    const lblEl   = $id('rel-month-label');
    const content = $id('rel-content');

    if (lblEl) lblEl.textContent = _relRange === 'mes' ? _mesLabel(mesKey) : `Últimos ${_relRange} dias`;
    if (!content) return;

    // Botão fechar mês: apenas no mês corrente em vista mensal
    const btnFechar = $id('rel-fechar-btn');
    if (btnFechar) btnFechar.style.display = (_relMesOffset === 0 && _relRange === 'mes') ? 'inline-flex' : 'none';

    const btnExport = $id('rel-export-btn');
    if (btnExport) btnExport.disabled = true;

    // Setas de mês desactivadas em janelas móveis
    document.querySelectorAll('.rel-month-arr').forEach((a, idx) => {
        const disabled = _relRange !== 'mes' || (idx === 1 && _relMesOffset >= 0);
        a.style.opacity       = disabled ? '0.32' : '';
        a.style.pointerEvents = disabled ? 'none' : '';
    });

    content.innerHTML = '<div class="relx-loading"><div class="relx-spinner"></div>A preparar dados…</div>';

    let snap = null, snapAnt = null, snapAnt2 = null, snapAnt3 = null, sparkData = null;

    if (_relRange === 'mes') {
        // Mês corrente: calcula SEMPRE ao vivo para nunca ficar congelado após fecho/delete
        if (_relMesOffset === 0) {
            try { snap = await _buildSnapshot(mesKey); } catch (e) { console.warn('[Relatório] falha _buildSnapshot:', e?.message); }
        } else {
            try { snap = await _lerSnapshot(mesKey); } catch (e) { console.warn('[Relatório] falha _lerSnapshot:', e?.message); }
        }
        if (seq !== _relSeq) return;

        if (!snap) {
            _relLastSnap = null;
            _relDestroyCharts();
            if (!navigator.onLine) {
                content.innerHTML = `<div class="relx-empty"><span class="relx-empty-icon">${ico('wifi-off', { size: 28, strokeWidth: 1.8 })}</span><div>Sem ligação</div><small>Não foi possível carregar ${_mesLabel(mesKey)}. Volta quando estiveres online.</small></div>`;
            } else {
                content.innerHTML = `<div class="relx-empty"><span class="relx-empty-icon">${ico('bar-chart', { size: 28, strokeWidth: 1.8 })}</span><div>Sem dados para ${_mesLabel(mesKey)}</div><small>O snapshot será gerado no dia 1 do mês seguinte.</small></div>`;
            }
            return;
        }

        snap = _relNormalizeSnap(snap, mesKey);
        const hist = await _relFetchHistoricoParalelo(6, snap);
        if (seq !== _relSeq) return;
        sparkData = hist.sparkData;
        snapAnt   = _relNormalizeSnap(hist.snapAnt,  _mesKey(_relMesOffset - 1));
        snapAnt2  = _relNormalizeSnap(hist.snapAnt2, _mesKey(_relMesOffset - 2));
        snapAnt3  = _relNormalizeSnap(hist.snapAnt3, _mesKey(_relMesOffset - 3));
    } else {
        const ndays = parseInt(_relRange, 10) || 30;
        const pair  = await _relBuildWindowPair(ndays);
        if (seq !== _relSeq) return;
        snap    = _relNormalizeSnap(pair.cur,  `${ndays}d`);
        snapAnt = _relNormalizeSnap(pair.prev, `${ndays}d-prev`);
        const hist = await _relFetchHistoricoParalelo(6, null);
        if (seq !== _relSeq) return;
        sparkData = hist.sparkData;
    }

    _relLastSnap = snap;
    if (btnExport) btnExport.disabled = false;

    const hasTotal    = snap.totalSaidas != null;
    const totalSaidas = hasTotal ? snap.totalSaidas : (snap.top5 || []).reduce((a, b) => a + (b.qty || 0), 0);

    // Montar layout
    content.innerHTML = _relBuildLayout(snap, snapAnt, sparkData, totalSaidas, hasTotal, snapAnt2, snapAnt3);

    // Ligar interacções e animações
    _relAttachMiniTabs();
    _relDrawSparklines(sparkData);
    _relDrawDonut(snap);
    _relAnimateBars();
    _relAnimateKPIs();
}

// ── Layout builder ────────────────────────────────────────────────────────
function _relBuildLayout(snap, snapAnt, sparkData, totalSaidas, hasTotal, snapAnt2, snapAnt3) {
    const isWindow = _relRange !== 'mes';
    const vsLabel  = isWindow ? `${snap.diasPeriodo}d ant.` : 'mês ant.';
    const antSaidas = snapAnt
        ? (snapAnt.totalSaidas ?? (snapAnt.top5 || []).reduce((a, b) => a + (b.qty || 0), 0))
        : null;

    const durSub = snap.idadeMediaPendentes != null
        ? `levantamento · pend. ~${snap.idadeMediaPendentes}d`
        : 'dias · criação → levant.';

    const kpis = [
        {
            id: 'pats', label: 'PATs do período',
            value: snap.totalPats || 0, prefix: '', suffix: '',
            sub: `${snap.levantadas || 0} levant. · ${snap.pendentes || 0} pend.`,
            delta: _relDelta(snap.totalPats, snapAnt?.totalPats, '', false, vsLabel),
        },
        {
            id: 'saidas', label: 'Saídas totais',
            value: totalSaidas, prefix: hasTotal ? '' : '~', suffix: '',
            sub: 'unidades movimentadas',
            delta: _relDelta(totalSaidas, antSaidas, '', false, vsLabel),
        },
        {
            id: 'duracao', label: 'Duração média',
            value: snap.duracaoMedia, prefix: '', suffix: 'd',
            sub: durSub,
            delta: _relDelta(snap.duracaoMedia, snapAnt?.duracaoMedia, 'd', true, vsLabel),
        },
        {
            id: 'guias', label: 'Guias Técnicos',
            value: snap.guiasCount || 0, prefix: '', suffix: '',
            sub: 'separações concluídas',
            delta: _relDelta(snap.guiasCount, snapAnt?.guiasCount, '', false, vsLabel),
        },
    ];

    const kpisHtml = kpis.map((k, i) => {
        const isNull = k.value == null;
        const valHtml = isNull
            ? '<span class="relx-kpi-num relx-kpi-dash">—</span>'
            : `<span class="relx-kpi-num" data-target="${k.value}" data-prefix="${escapeHtml(k.prefix)}" data-suffix="${escapeHtml(k.suffix)}">${escapeHtml(k.prefix)}0${escapeHtml(k.suffix)}</span>`;
        return `<div class="relx-kpi">
            <div class="relx-kpi-label">${k.label}</div>
            <div class="relx-kpi-value">${valHtml}</div>
            <div class="relx-kpi-sub">${escapeHtml(k.sub)}</div>
            ${k.delta.html}
            <div class="relx-kpi-spark"><svg class="relx-spark-svg" data-metric="${k.id}" viewBox="0 0 120 32" preserveAspectRatio="none"></svg></div>
        </div>`;
    }).join('');

    // ── Bloco Distribuição (Donut sem dupla contagem) ─────────────────────
    const totalPats   = snap.totalPats || 0;
    const closedCount = (snap.levPrazo || 0) + (snap.levAtraso || 0);
    const taxa        = totalPats > 0 ? Math.round((closedCount / totalPats) * 100) : 0;
    const pal         = _relPalette();

    const distribuicaoHtml = `
        <div class="relx-block relx-block-distrib">
            <div class="relx-block-hdr">
                <h3 class="relx-block-title">Distribuição de PATs</h3>
                <span class="relx-block-pill">${escapeHtml(snap.periodoLabel)}</span>
            </div>
            <div class="relx-donut-wrap">
                <canvas id="relx-donut" width="160" height="160" class="relx-donut-canvas"></canvas>
                <div class="relx-donut-center">
                    <div class="relx-donut-big" id="relx-donut-num">0</div>
                    <div class="relx-donut-small">total</div>
                </div>
            </div>
            <div class="relx-legend">
                <div class="relx-legend-row"><span class="relx-dot" style="background:${pal.ok}"></span><span class="relx-legend-txt">Levant. no prazo</span><span class="relx-legend-val">${snap.levPrazo || 0}</span></div>
                <div class="relx-legend-row"><span class="relx-dot" style="background:${pal.warn}"></span><span class="relx-legend-txt">Levant. ≥ ${_REL_PAT_URGENTE_DIAS}d</span><span class="relx-legend-val">${snap.levAtraso || 0}</span></div>
                <div class="relx-legend-row"><span class="relx-dot" style="background:${pal.info}"></span><span class="relx-legend-txt">Pendentes</span><span class="relx-legend-val">${snap.pendNormais || 0}</span></div>
                <div class="relx-legend-row"><span class="relx-dot" style="background:${pal.bad}"></span><span class="relx-legend-txt">Pendentes urgentes</span><span class="relx-legend-val">${snap.pendUrgentes || 0}</span></div>
            </div>
            <div class="relx-conclusao">
                <div class="relx-conclusao-lbl">Taxa de conclusão</div>
                <div class="relx-conclusao-val" data-target="${taxa}" data-suffix="%">0%</div>
                <div class="relx-conclusao-bar"><div class="relx-conclusao-fill" style="--pct:${taxa}%"></div></div>
            </div>
        </div>`;

    // ── Bloco Top Saídas (com abas reais por origem) ──────────────────────
    const tpt = snap.topPorTipo || {};
    const originDefs = [
        { id: 'todas',      label: 'Todas',      items: tpt.todas      || snap.top5     || [], color: pal.bar },
        { id: 'guia',       label: 'Guias',      items: tpt.guia       || snap.topGuias || [], color: pal.accent },
        { id: 'pat',        label: 'PATs',       items: tpt.pat        || [],                  color: pal.info },
        { id: 'manual',     label: 'Manuais',    items: tpt.manual     || [],                  color: pal.muted },
        { id: 'inventario', label: 'Inventário', items: tpt.inventario || [],                  color: pal.warn },
    ].filter((t, idx) => idx < 2 || t.items.length > 0);

    const saidasTabsHtml = originDefs.map((t, i) =>
        `<button type="button" class="relx-minitab${i === 0 ? ' active' : ''}" data-tab="${t.id}">${t.label}</button>`
    ).join('');
    const saidasPanelsHtml = originDefs.map((t, i) =>
        `<div class="relx-barlist${i === 0 ? '' : ' is-hidden'}" data-panel="saidas-${t.id}">${_relBarListHtml(t.items, t.color)}</div>`
    ).join('');

    const saidasHtml = `
        <div class="relx-block relx-block-saidas">
            <div class="relx-block-hdr">
                <h3 class="relx-block-title">Top referências — saídas</h3>
                <div class="relx-minitabs" data-tabs-group="saidas">${saidasTabsHtml}</div>
            </div>
            ${saidasPanelsHtml}
        </div>`;

    // ── Bloco Rutura & Reposição (topEsgotados) ───────────────────────────
    const esg = snap.topEsgotados || [];
    const ruturaBody = esg.length
        ? `<div class="relx-rutura-list">${esg.map(it => {
            const un = it.unidade && it.unidade !== 'un' ? it.unidade : 'un.';
            return `<div class="relx-rutura-row">
                <div class="relx-rutura-main">
                    <span class="relx-bar-code">${escapeHtml(it.codigo || '—')}</span>
                    <span class="relx-bar-name">${escapeHtml(it.nome || '')}</span>
                </div>
                <div class="relx-rutura-right">
                    <span class="relx-rutura-qty">${it.qty} ${escapeHtml(un)} saídas</span>
                    <span class="relx-rutura-badge">Stock 0</span>
                </div>
            </div>`;
        }).join('')}</div>`
        : `<div class="relx-rutura-ok">${ico('check-circle', { size: 16, strokeWidth: 2, color: pal.ok })}<span>Sem ruturas nos artigos mais consumidos deste período.</span></div>`;

    const ruturaHtml = `
        <div class="relx-block relx-block-rutura">
            <div class="relx-block-hdr">
                <h3 class="relx-block-title">${ico('alert-triangle', { size: 14, strokeWidth: 2.2, color: esg.length ? pal.bad : pal.ok })} Rutura &amp; Reposição</h3>
                <span class="relx-block-pill ${esg.length ? 'relx-pill-red' : 'relx-pill-ok'}">${esg.length ? `${esg.length} esgotado${esg.length > 1 ? 's' : ''}` : 'Em dia'}</span>
            </div>
            ${ruturaBody}
        </div>`;

    // ── Bloco Ferramentas (Dias fora / Requisições) ───────────────────────
    const ferramentasHtml = `
        <div class="relx-block relx-block-ferr">
            <div class="relx-block-hdr">
                <h3 class="relx-block-title">Ferramentas</h3>
                <div class="relx-minitabs" data-tabs-group="ferr">
                    <button type="button" class="relx-minitab active" data-tab="dias">Dias fora</button>
                    <button type="button" class="relx-minitab" data-tab="req">Requisições</button>
                </div>
            </div>
            <div class="relx-barlist" data-panel="ferr-dias">${_relFerrDiasHtml(snap.topFerrDias, snap.diasPeriodo)}</div>
            <div class="relx-barlist is-hidden" data-panel="ferr-req">${_relFerrReqHtml(snap.topFerr)}</div>
        </div>`;

    // ── Bloco Top Clientes ────────────────────────────────────────────────
    const clientesHtml = `
        <div class="relx-block relx-block-clientes">
            <div class="relx-block-hdr">
                <h3 class="relx-block-title">Top clientes</h3>
                <span class="relx-block-pill">${(snap.topClientes || []).length} estab.</span>
            </div>
            ${snap.topClientes && snap.topClientes.length
                ? `<ol class="relx-ranking">${snap.topClientes.map((c, i) => {
                    const sub = c.levantadas != null
                        ? `${c.levantadas} levant. · ${c.pendentes || 0} pend.`
                        : (c.comGuia > 0 ? `${c.comGuia} com guia` : 'PATs registadas');
                    return `<li class="relx-rank-row">
                        <span class="relx-rank-pos relx-rank-${Math.min(i + 1, 5)}">${i + 1}</span>
                        <div class="relx-rank-info">
                            <div class="relx-rank-name">${escapeHtml(c.nome)}</div>
                            <div class="relx-rank-sub">${escapeHtml(sub)}</div>
                        </div>
                        <div class="relx-rank-val">
                            <div class="relx-rank-num">${c.total}</div>
                            <div class="relx-rank-unit">PATs</div>
                        </div>
                    </li>`;
                }).join('')}</ol>`
                : '<div class="relx-empty-inline">Sem PATs no período</div>'
            }
        </div>`;

    // ── Bloco Atividade por Técnico (PATs + Guias) ────────────────────────
    const tecnicos = snap.topTecnicos || [];
    const maxTec   = tecnicos[0]?.total || 1;
    const tecnicosHtml = `
        <div class="relx-block relx-block-tecnicos">
            <div class="relx-block-hdr">
                <h3 class="relx-block-title">${ico('users', { size: 14, strokeWidth: 2 })} Atividade por técnico</h3>
                <span class="relx-block-pill">${tecnicos.length} técnico${tecnicos.length === 1 ? '' : 's'}</span>
            </div>
            ${tecnicos.length
                ? `<div class="relx-barlist">${tecnicos.map((t, i) => {
                    const pct = Math.round((t.total / maxTec) * 100);
                    const det = [
                        t.pats  ? `${t.pats} PAT${t.pats > 1 ? 's' : ''}` : '',
                        t.guias ? `${t.guias} guia${t.guias > 1 ? 's' : ''}` : '',
                    ].filter(Boolean).join(' · ');
                    return `<div class="relx-bar-row">
                        <div class="relx-bar-meta">
                            <span class="relx-bar-name">${escapeHtml(t.nome)}</span>
                            <span class="relx-bar-val">${escapeHtml(det || String(t.total))}</span>
                        </div>
                        <div class="relx-bar-track">
                            <div class="relx-bar-fill" data-w="${pct}" style="background:${pal.info}"></div>
                        </div>
                    </div>`;
                }).join('')}</div>`
                : '<div class="relx-empty-inline">Sem atividade de técnicos registada no período</div>'
            }
        </div>`;

    // ── Bloco Observações Automáticas ─────────────────────────────────────
    const insights = _relBuildInsightsAvancados(snap, snapAnt, sparkData, snapAnt2, snapAnt3);
    const insightsHtml = insights.length ? `
        <div class="relx-block relx-block-insights">
            <div class="relx-block-hdr">
                <h3 class="relx-block-title">Observações automáticas</h3>
                <span class="relx-block-pill relx-pill-live">${insights.length} alerta${insights.length > 1 ? 's' : ''}</span>
            </div>
            <div class="relx-insights-list">
                ${insights.map((it, i) => `
                    <div class="relx-insight relx-insight-${it.level}">
                        <span class="relx-insight-icon">${it.icon}</span>
                        <span class="relx-insight-text">${it.text}</span>
                    </div>
                `).join('')}
            </div>
        </div>` : '';

    return `
        <div class="relx-grid">
            <div class="relx-row-kpis">${kpisHtml}</div>
            <div class="relx-row-main">
                <div class="relx-col-left">
                    ${saidasHtml}
                    ${ruturaHtml}
                </div>
                <div class="relx-col-right">
                    ${distribuicaoHtml}
                </div>
            </div>
            <div class="relx-row-secondary">
                ${ferramentasHtml}
                ${clientesHtml}
            </div>
            <div class="relx-row-extra">
                ${tecnicosHtml}
                ${insightsHtml}
            </div>
        </div>`;
}

// Paleta adaptada a tema claro e escuro
function _relPalette() {
    const dark = document.body.classList.contains('dark-mode');
    return {
        bar:    dark ? '#60a5fa' : '#0f172a',
        accent: '#f97316',
        info:   dark ? '#60a5fa' : '#2563eb',
        ok:     dark ? '#4ade80' : '#16a34a',
        warn:   dark ? '#fbbf24' : '#f59e0b',
        bad:    dark ? '#f87171' : '#dc2626',
        muted:  dark ? '#94a3b8' : '#64748b',
    };
}

// ── Helpers de barras ─────────────────────────────────────────────────────
function _relBarListHtml(items, color) {
    if (!items || !items.length) return '<div class="relx-empty-inline">Sem dados no período</div>';
    const maxQ = items[0]?.qty || 1;
    const c    = color || _relPalette().bar;
    return items.map((it, i) => {
        const pct     = Math.round((it.qty / maxQ) * 100);
        const unidade = it.unidade && it.unidade !== 'un' ? it.unidade : 'un.';
        return `
            <div class="relx-bar-row">
                <div class="relx-bar-meta">
                    <span class="relx-bar-code">${escapeHtml(it.codigo || '')}</span>
                    <span class="relx-bar-name">${escapeHtml(it.nome || '')}</span>
                    <span class="relx-bar-val" style="color:${c}">${it.qty} ${escapeHtml(unidade)}</span>
                </div>
                <div class="relx-bar-track">
                    <div class="relx-bar-fill" data-w="${pct}" style="background:${c}"></div>
                </div>
            </div>`;
    }).join('');
}

function _relFerrDiasHtml(items, diasPeriodo) {
    if (!items || !items.length) return '<div class="relx-empty-inline">Sem dados de alocação</div>';
    const base = Math.max(1, Number(diasPeriodo) || 30);
    const pal  = _relPalette();
    return items.map((t, i) => {
        const pct   = Math.min(100, Math.round((t.dias / base) * 100));
        const color = pct >= 80 ? pal.bad : pct >= 50 ? pal.warn : pal.bar;
        return `
            <div class="relx-bar-row">
                <div class="relx-bar-meta">
                    <span class="relx-bar-name">${escapeHtml(t.nome)}</span>
                    <span class="relx-bar-val" style="color:${color}">${t.dias}d · ${pct}%</span>
                </div>
                <div class="relx-bar-track">
                    <div class="relx-bar-fill" data-w="${pct}" style="background:${color}"></div>
                </div>
            </div>`;
    }).join('');
}

function _relFerrReqHtml(items) {
    if (!items || !items.length) return '<div class="relx-empty-inline">Sem requisições no período</div>';
    const max = items[0]?.count || 1;
    const c   = _relPalette().bar;
    return items.map((t, i) => {
        const pct = Math.round((t.count / max) * 100);
        return `
            <div class="relx-bar-row">
                <div class="relx-bar-meta">
                    <span class="relx-bar-name">${escapeHtml(t.nome)}</span>
                    <span class="relx-bar-val">${t.count}× requisit.</span>
                </div>
                <div class="relx-bar-track">
                    <div class="relx-bar-fill" data-w="${pct}" style="background:${c}"></div>
                </div>
            </div>`;
    }).join('');
}

// ── Delta helper (respeita invert=true para métricas onde descer é bom) ───
function _relDelta(val, ant, suffix = '', invert = false, vsLabel = 'ant.') {
    if (ant == null || val == null) return { html: '<div class="relx-chip relx-chip-neu">sem comparação</div>', diff: 0 };
    const diff = _REL_R3(val - ant);
    if (Math.abs(diff) < 0.05) return { html: `<div class="relx-chip relx-chip-neu">= igual · ${escapeHtml(vsLabel)}</div>`, diff: 0 };
    const up = diff > 0;
    let cls;
    if (invert) {
        cls = up ? 'relx-chip-bad' : 'relx-chip-good';
    } else {
        cls = up ? 'relx-chip-up' : 'relx-chip-dn';
    }
    const sym = up ? '▲' : '▼';
    const fmt = Math.abs(diff) % 1 ? Math.abs(diff).toFixed(1) : String(Math.round(Math.abs(diff)));
    return {
        html: `<div class="relx-chip ${cls}">${sym} ${fmt}${escapeHtml(suffix)} vs ${escapeHtml(vsLabel)}</div>`,
        diff,
    };
}

// ── Sparklines SVG ────────────────────────────────────────────────────────
function _relDrawSparklines(sparkData) {
    if (!sparkData) return;
    const metricMap = {
        pats:    sparkData.pats,
        saidas:  sparkData.saidas,
        duracao: sparkData.duracao,
        guias:   sparkData.guias,
    };
    document.querySelectorAll('.relx-spark-svg').forEach(svg => {
        const metric = svg.dataset.metric;
        const data   = metricMap[metric] || [];
        if (data.length < 2) return;

        const W = 120, H = 32, P = 2;
        const max   = Math.max(...data, 1);
        const min   = Math.min(...data, 0);
        const range = max - min || 1;
        const step  = (W - P * 2) / Math.max(data.length - 1, 1);

        const pts = data.map((v, i) => [
            P + i * step,
            H - P - ((v - min) / range) * (H - P * 2),
        ]);
        const d     = pts.map((p, i) => (i === 0 ? `M ${p[0]} ${p[1]}` : `L ${p[0]} ${p[1]}`)).join(' ');
        const dFill = `${d} L ${W - P} ${H - P} L ${P} ${H - P} Z`;
        const last  = pts[pts.length - 1];

        svg.innerHTML = `
            <defs>
                <linearGradient id="sg-${metric}" x1="0" x2="0" y1="0" y2="1">
                    <stop offset="0%" stop-color="#f97316" stop-opacity="0.32"/>
                    <stop offset="100%" stop-color="#f97316" stop-opacity="0"/>
                </linearGradient>
            </defs>
            <path d="${dFill}" fill="url(#sg-${metric})" class="relx-spark-area"/>
            <path d="${d}" fill="none" stroke="#f97316" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" class="relx-spark-line" pathLength="100" stroke-dasharray="100" stroke-dashoffset="100"/>
            <circle cx="${last[0]}" cy="${last[1]}" r="2.4" fill="#f97316" class="relx-spark-dot"/>`;
    });
}

// ── Donut Chart.js (4 fatias mutuamente exclusivas) ───────────────────────
function _relDrawDonut(snap) {
    const canvas = $id('relx-donut');
    if (!canvas || !window.Chart) return;
    _relDestroyCharts();

    const pal  = _relPalette();
    const data = [
        Math.max(snap.levPrazo     || 0, 0),
        Math.max(snap.levAtraso    || 0, 0),
        Math.max(snap.pendNormais  || 0, 0),
        Math.max(snap.pendUrgentes || 0, 0),
    ];
    const hasData = data.some(v => v > 0);

    _relDonutChart = new Chart(canvas, {
        type: 'doughnut',
        data: {
            datasets: [{
                data:            hasData ? data : [1],
                backgroundColor: hasData ? [pal.ok, pal.warn, pal.info, pal.bad] : [pal.muted + '33'],
                borderWidth:     0,
                hoverOffset:     hasData ? 5 : 0,
            }],
        },
        options: {
            responsive: false,
            cutout: '72%',
            animation: { animateRotate: false, duration: 0 },
            plugins: { legend: { display: false }, tooltip: { enabled: false } },
        },
    });

    _relAnimCount('relx-donut-num', snap.totalPats || 0, 950);

    const taxaEl = document.querySelector('.relx-conclusao-val[data-target]');
    if (taxaEl) {
        const target = parseInt(taxaEl.dataset.target, 10) || 0;
        _relAnimCountTo(taxaEl, target, 900, '', '%');
    }
}

// ── Aplicação imediata de barras e valores (sem atrasos artificiais) ───────
function _relAnimateBars() {
    document.querySelectorAll('.relx-bar-fill[data-w]').forEach(bar => {
        bar.style.width = bar.dataset.w + '%';
    });
}

function _relAnimateKPIs() {
    document.querySelectorAll('.relx-kpi-num[data-target]').forEach(el => {
        const target = parseFloat(el.dataset.target);
        if (!Number.isFinite(target)) return;
        _relAnimCountTo(el, target, 0, el.dataset.prefix || '', el.dataset.suffix || '');
    });
}

function _relAnimCountTo(el, target, _dur = 0, prefix = '', suffix = '') {
    if (!el) return;
    el.textContent = `${prefix}${Math.round(Number(target) || 0)}${suffix}`;
}

function _relAnimCount(elId, target, dur = 800, prefix = '') {
    const el = $id(elId);
    if (!el || target == null) return;
    _relAnimCountTo(el, target, dur, prefix, '');
}

// ── Mini-tabs handler ─────────────────────────────────────────────────────
function _relAttachMiniTabs() {
    document.querySelectorAll('.relx-minitabs').forEach(group => {
        const groupId = group.dataset.tabsGroup;
        group.querySelectorAll('.relx-minitab').forEach(btn => {
            btn.addEventListener('click', () => {
                group.querySelectorAll('.relx-minitab').forEach(b => b.classList.toggle('active', b === btn));
                const block = group.closest('.relx-block');
                const tabId = btn.dataset.tab;
                block.querySelectorAll('[data-panel]').forEach(p => {
                    const match = p.dataset.panel === `${groupId}-${tabId}`;
                    p.classList.toggle('is-hidden', !match);
                    if (match) {
                        p.querySelectorAll('.relx-bar-fill[data-w]').forEach(bar => {
                            bar.style.width = '0';
                            requestAnimationFrame(() => {
                                setTimeout(() => { bar.style.width = bar.dataset.w + '%'; }, 35);
                            });
                        });
                    }
                });
            });
        });
    });
}

// ── Observações automáticas (com ícones icons.js + alerta topEsgotados) ───
function _relBuildInsightsAvancados(snap, snapAnt, sparkData, snapAnt2, snapAnt3) {
    const out = [];

    // 0. PRIORITÁRIO: Artigos mais consumidos actualmente esgotados (stock = 0)
    if (snap.topEsgotados?.length) {
        const nomes = snap.topEsgotados.slice(0, 3)
            .map(r => `<b>${escapeHtml(r.codigo)}</b>`).join(', ');
        const extra = snap.topEsgotados.length > 3 ? ` e mais ${snap.topEsgotados.length - 3}` : '';
        out.push({
            level: 'alert',
            icon:  ico('alert-circle', { size: 15, strokeWidth: 2.2 }),
            text:  `Rutura em artigos de alta rotação: ${nomes}${extra} estão com <b>stock a 0</b>. Priorizar reposição.`,
        });
    }

    // 1. Ferramenta com ≥80% do período fora do armazém
    if (snap.topFerrDias?.length) {
        const top  = snap.topFerrDias[0];
        const base = Math.max(1, snap.diasPeriodo || 30);
        const pct  = Math.round((top.dias / base) * 100);
        if (pct >= 80) {
            out.push({
                level: 'warn',
                icon:  ico('alert-triangle', { size: 15, strokeWidth: 2 }),
                text:  `<b>${escapeHtml(top.nome)}</b> esteve <b>${pct}%</b> do período fora do armazém (${top.dias} dias). Considera adquirir uma segunda unidade.`,
            });
        }
    }

    // 2. Saídas totais disparadas vs média 3 meses (apenas em vista mensal)
    if (_relRange === 'mes' && sparkData && sparkData.saidas?.length >= 4) {
        const recentes = sparkData.saidas.slice(-4, -1);
        const avg      = recentes.reduce((a, b) => a + b, 0) / Math.max(recentes.length, 1);
        const atual    = sparkData.saidas[sparkData.saidas.length - 1];
        if (avg > 0 && atual > avg * 1.5) {
            const pct    = Math.round(((atual - avg) / avg) * 100);
            const topRef = snap.top5?.[0];
            const lider  = topRef ? ` Líder: <b>${escapeHtml(topRef.codigo)} — ${escapeHtml(topRef.nome || '')}</b>.` : '';
            out.push({
                level: 'alert',
                icon:  ico('trending-up', { size: 15, strokeWidth: 2.2 }),
                text:  `Saídas subiram <b>+${pct}%</b> vs média 3 meses.${lider} Vigiar stock.`,
            });
        }
    }

    // 3. PATs pendentes acumuladas
    if (snap.pendentes > 5) {
        out.push({
            level: 'info',
            icon:  ico('info', { size: 15, strokeWidth: 2 }),
            text:  `<b>${snap.pendentes}</b> PATs ainda pendentes no período${snap.pendUrgentes ? ` (${snap.pendUrgentes} urgente${snap.pendUrgentes > 1 ? 's' : ''})` : ''}.`,
        });
    }

    // 4. Duração média alta
    if (snap.duracaoMedia != null && snap.duracaoMedia > 10) {
        out.push({
            level: 'warn',
            icon:  ico('clock', { size: 15, strokeWidth: 2 }),
            text:  `Duração média de levantamento em <b>${snap.duracaoMedia} dias</b> — acima do recomendado.`,
        });
    }

    // 5. Guias técnicas vs período anterior
    if (snapAnt && snap.guiasCount && snapAnt.guiasCount) {
        const diff         = snap.guiasCount - snapAnt.guiasCount;
        const cresceuMuito = snapAnt.guiasCount > 0 && snap.guiasCount > snapAnt.guiasCount * 1.5;
        if (cresceuMuito) {
            const pct = Math.round(((snap.guiasCount - snapAnt.guiasCount) / snapAnt.guiasCount) * 100);
            out.push({
                level: 'alert',
                icon:  ico('flag', { size: 15, strokeWidth: 2 }),
                text:  `Separações para técnicos cresceram <b>+${pct}%</b> vs período anterior.`,
            });
        } else if (Math.abs(diff) >= 5) {
            const sinal = diff > 0 ? '+' : '';
            out.push({
                level: 'info',
                icon:  ico('flag', { size: 15, strokeWidth: 2 }),
                text:  `Guias Técnicos: <b>${sinal}${diff}</b> separações vs período anterior (${snapAnt.guiasCount} → ${snap.guiasCount}).`,
            });
        }
    }

    // 6. Cliente novo no Top 3
    if (snap.topClientes?.length && snapAnt?.topClientes?.length) {
        const top3Ant = new Set(snapAnt.topClientes.slice(0, 3).map(c => (c.nome || '').trim().toUpperCase()));
        const novos   = snap.topClientes.slice(0, 3).filter(c => !top3Ant.has((c.nome || '').trim().toUpperCase()));
        if (novos.length) {
            const nomes = novos.map(c => `<b>${escapeHtml(c.nome)}</b> (${c.total} PATs)`).join(', ');
            out.push({
                level: 'good',
                icon:  ico('star', { size: 15, strokeWidth: 2 }),
                text:  `Cliente${novos.length > 1 ? 's' : ''} novo${novos.length > 1 ? 's' : ''} no top 3: ${nomes}.`,
            });
        }
    }

    // 7. Ferramenta inactiva (esteve em ≥2 dos 3 meses anteriores e 0 neste)
    if (snapAnt && snapAnt2 && snapAnt3) {
        const aparecia = new Map();
        [snapAnt, snapAnt2, snapAnt3].forEach(s => {
            (s.topFerr || []).forEach(t => aparecia.set(t.nome, (aparecia.get(t.nome) || 0) + 1));
        });
        const atuais    = new Set((snap.topFerr || []).map(t => t.nome));
        const inactivas = [...aparecia.entries()].filter(([n, c]) => c >= 2 && !atuais.has(n)).map(([n]) => n);
        if (inactivas.length) {
            const nomes = inactivas.slice(0, 2).map(n => `<b>${escapeHtml(n)}</b>`).join(', ');
            const extra = inactivas.length > 2 ? ` e mais ${inactivas.length - 2}` : '';
            out.push({
                level: 'info',
                icon:  ico('wrench', { size: 15, strokeWidth: 2 }),
                text:  `Ferramenta${inactivas.length > 1 ? 's' : ''} sem requisições este período: ${nomes}${extra}.`,
            });
        }
    }

    // 8. Nova referência em 1.º lugar
    if (snap.top5?.length && snapAnt?.top5?.length && snapAnt2?.top5?.length) {
        const top1Atual      = snap.top5[0];
        const codsAnteriores = new Set([
            ...snapAnt.top5.map(r => (r.codigo || '').toUpperCase()),
            ...snapAnt2.top5.map(r => (r.codigo || '').toUpperCase()),
        ]);
        if (!codsAnteriores.has((top1Atual.codigo || '').toUpperCase())) {
            const un = top1Atual.unidade && top1Atual.unidade !== 'un' ? top1Atual.unidade : 'un';
            out.push({
                level: 'alert',
                icon:  ico('trending-up', { size: 15, strokeWidth: 2.2 }),
                text:  `Nova referência em 1.º lugar: <b>${escapeHtml(top1Atual.codigo)} — ${escapeHtml(top1Atual.nome || '')}</b> (${top1Atual.qty} ${escapeHtml(un)}).`,
            });
        }
    }

    // 9. Artigos a zero a crescer vs mês anterior
    if (snapAnt && typeof snapAnt.stockZero === 'number' && typeof snap.stockZero === 'number') {
        const diff = snap.stockZero - snapAnt.stockZero;
        if (diff >= 3) {
            out.push({
                level: 'warn',
                icon:  ico('box', { size: 15, strokeWidth: 2 }),
                text:  `Artigos sem stock aumentaram em <b>+${diff}</b> (${snapAnt.stockZero} → ${snap.stockZero}).`,
            });
        }
    }

    // 10. Feedback positivo se tudo estiver estável
    if (out.length === 0 && snap.totalPats > 0) {
        out.push({
            level: 'good',
            icon:  ico('check-circle', { size: 15, strokeWidth: 2 }),
            text:  `Período estável: sem alertas automáticos. <b>${snap.totalPats}</b> PATs processadas, duração média de <b>${snap.duracaoMedia ?? '—'} dias</b>.`,
        });
    }

    return out;
}

// ── Exportar relatório para Excel (.xlsx) ─────────────────────────────────
async function exportRelatorioExcel() {
    if (!requireManagerAccess()) return;
    const snap = _relLastSnap;
    if (!snap) { showToast('Nenhum relatório carregado para exportar', 'error'); return; }

    const btn = $id('rel-export-btn');
    const origHtml = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.textContent = 'A exportar…'; }

    try {
        await loadXlsx();
        const wb = XLSX.utils.book_new();
        const closed = (snap.levPrazo || 0) + (snap.levAtraso || 0);
        const taxa   = snap.totalPats > 0 ? `${Math.round((closed / snap.totalPats) * 100)}%` : '0%';
        const spt    = snap.saidasPorTipo || {};

        // 1. Resumo
        const resumoRows = [
            ['Relatório Operacional — Gestão Armazém'],
            ['Período', snap.periodoLabel || snap.mes],
            ['Gerado em', new Date().toLocaleString('pt-PT')],
            [],
            ['Métrica', 'Valor'],
            ['PATs criadas no período',      snap.totalPats || 0],
            ['PATs levantadas no período',   snap.levantadas || 0],
            ['Levantadas no prazo',          snap.levPrazo || 0],
            [`Levantadas em atraso (≥${_REL_PAT_URGENTE_DIAS}d)`, snap.levAtraso || 0],
            ['Pendentes normais',            snap.pendNormais || 0],
            ['Pendentes urgentes',           snap.pendUrgentes || 0],
            ['Taxa de conclusão',            taxa],
            ['Duração média de levantamento (dias)', snap.duracaoMedia ?? '—'],
            ['Idade média pendentes (dias)', snap.idadeMediaPendentes ?? '—'],
            ['Guias Técnicas separadas',     snap.guiasCount || 0],
            ['Saídas totais (unidades)',     snap.totalSaidas || 0],
            ['  · via Guias',                spt.saida_guia || 0],
            ['  · via PATs',                 spt.saida_pat || 0],
            ['  · Manuais',                  spt.saida_manual || 0],
            ['  · Inventário',               spt.saida_inventario || 0],
            ['  · Remoções',                 spt.remocao || 0],
            ['Artigos actualmente sem stock', snap.stockZero ?? '—'],
        ];
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(resumoRows), 'Resumo');

        // 2. Top Saídas por origem
        const saidasRows = [['Origem', 'Referência', 'Designação', 'Quantidade', 'Unidade']];
        const tpt = snap.topPorTipo || {};
        [
            ['Todas',      tpt.todas      || snap.top5 || []],
            ['Guias',      tpt.guia       || []],
            ['PATs',       tpt.pat        || []],
            ['Manuais',    tpt.manual     || []],
            ['Inventário', tpt.inventario || []],
        ].forEach(([orig, arr]) => {
            arr.forEach(r => saidasRows.push([orig, r.codigo || '', r.nome || '', r.qty || 0, r.unidade || 'un']));
        });
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(saidasRows), 'Top Saídas');

        // 3. Rutura & Reposição
        const rutRows = [['Referência', 'Designação', 'Saídas no período', 'Unidade', 'Stock atual']];
        (snap.topEsgotados || []).forEach(r => rutRows.push([r.codigo || '', r.nome || '', r.qty || 0, r.unidade || 'un', 0]));
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rutRows), 'Rutura');

        // 4. Ferramentas
        const ferrRows = [['Ferramenta', 'Dias fora', '% do período', 'Requisições']];
        const reqMap   = new Map((snap.topFerr || []).map(f => [f.nome, f.count]));
        const seenFerr = new Set();
        (snap.topFerrDias || []).forEach(f => {
            seenFerr.add(f.nome);
            const pct = Math.min(100, Math.round((f.dias / Math.max(1, snap.diasPeriodo || 30)) * 100));
            ferrRows.push([f.nome, f.dias, `${pct}%`, reqMap.get(f.nome) || 0]);
        });
        (snap.topFerr || []).forEach(f => {
            if (!seenFerr.has(f.nome)) ferrRows.push([f.nome, 0, '0%', f.count]);
        });
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(ferrRows), 'Ferramentas');

        // 5. Clientes
        const cliRows = [['Estabelecimento', 'Total PATs', 'Levantadas', 'Pendentes']];
        (snap.topClientes || []).forEach(c => cliRows.push([c.nome || '', c.total || 0, c.levantadas ?? '', c.pendentes ?? '']));
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(cliRows), 'Clientes');

        // 6. Técnicos
        const tecRows = [['Técnico', 'PATs levantadas', 'Guias separadas', 'Total atividade']];
        (snap.topTecnicos || []).forEach(t => tecRows.push([t.nome || '', t.pats || 0, t.guias || 0, t.total || 0]));
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(tecRows), 'Técnicos');

        const safePeriod = String(snap.mes || 'relatorio').replace(/[^a-z0-9_-]/gi, '');
        XLSX.writeFile(wb, `gestao-armazem-relatorio-${safePeriod}.xlsx`);
        showToast('Relatório exportado para Excel');
        if (btn && typeof motionButtonDone === 'function') {
            motionButtonDone(btn, 'Exportado', { restoreHtml: origHtml, holdMs: 1000 });
        }
    } catch (e) {
        console.error('[Relatório] erro exportação Excel:', e);
        if (btn && typeof motionShake === 'function') motionShake(btn);
        showToast('Erro ao exportar Excel', 'error');
    } finally {
        if (btn && !btn.classList.contains('motion-btn-done')) { btn.disabled = false; btn.innerHTML = origHtml; }
    }
}

// ── Limpeza de instâncias Chart.js ────────────────────────────────────────
function _relDestroyCharts() {
    if (_relDonutChart) {
        try { _relDonutChart.destroy(); } catch (_e) {}
        _relDonutChart = null;
    }
}
