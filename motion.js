// ─────────────────────────────────────────────────────────────────────────────
// motion.js — Gestão Armazém v7.04
// Motor ligeiro de micro-interações e animações de conclusão (D3Motion):
//   • prefersReducedMotion()          — respeita acessibilidade do sistema
//   • motionCheckmarkSvg(size, ring)  — visto SVG desenhado por traço
//   • motionRollText(el, next, dir)   — substituição local de rótulo/dígito
//   • motionButtonDone(btn, lbl, opt) — botão 3-estados na mesma largura
//   • motionRefreshDone(btn)          — morph Refresh → ✓ verde
//   • motionShake(el)                 — travão táctil de erro / validação
//   • motionArrive(el)                — chegada visível de item criado/movido
//   • motionCollapse(el, onDone)      — colapso suave de cartão
//   • motionDestructiveCollapse(...)  — sinal vermelho curto + colapso limpo
//   • motionCountUp(el, target, opt)  — contagem até ao valor final
//   • motionFieldOk(el)               — pulso verde discreto em campo pronto
//   • motionAttachSlider(...)         — indicador deslizante partilhado
//   • motionDeckStep(el, dir)         — baralho direcional (Inventário)
//   • motionPulseRow(el)              — confirmação discreta in-place
//
// Zero dependências externas. Carregado logo após utils.js.
// ─────────────────────────────────────────────────────────────────────────────

const _MOTION_MQ = typeof window !== 'undefined' && window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

function prefersReducedMotion() {
    return !!(_MOTION_MQ && _MOTION_MQ.matches);
}

// ── 0. SVG Checkmark desenhado por traço (stroke-dashoffset) ────────────────
function motionCheckmarkSvg(size = 15, ring = false) {
    if (ring) {
        return `<svg class="motion-chk-svg is-ring" width="${size}" height="${size}" viewBox="0 0 36 36" fill="none" aria-hidden="true">` +
            `<circle class="motion-chk-ring" cx="18" cy="18" r="15.5" stroke="currentColor" stroke-width="2.4"/>` +
            `<path class="motion-chk-path" d="M11 18.5L15.8 23.2L25.5 13.5" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>` +
            `</svg>`;
    }
    return `<svg class="motion-chk-svg" width="${size}" height="${size}" viewBox="0 0 18 18" fill="none" aria-hidden="true">` +
        `<path class="motion-chk-path" d="M3.5 9.5L7.3 13.3L14.8 5.2" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>` +
        `</svg>`;
}

// ── 1. Local Rolling Text (preserva largura estável e recorta à linha) ──────
function motionRollText(el, nextText, dir = 'up') {
    if (!el) return;
    const next = String(nextText ?? '');
    const prev = el.dataset.mVal !== undefined ? el.dataset.mVal : (el.textContent || '');
    el.dataset.mVal = next;

    if (prev === next || prefersReducedMotion()) {
        el.textContent = next;
        return;
    }

    if (el._mRollTimer) {
        clearTimeout(el._mRollTimer);
        el._mRollTimer = null;
    }

    const rect = el.getBoundingClientRect();
    const h = Math.max(16, Math.round(rect.height || 20));
    const w = Math.round(rect.width);
    const down = dir === 'down';

    el.classList.add('motion-roll-host');
    if (w > 0 && !el.style.minWidth) el.style.minWidth = w + 'px';
    el.style.height = h + 'px';
    el.innerHTML =
        `<span class="motion-roll-slot motion-roll-old${down ? ' is-down' : ''}">${escapeHtml(prev)}</span>` +
        `<span class="motion-roll-slot motion-roll-new${down ? ' is-down' : ''}">${escapeHtml(next)}</span>`;

    void el.offsetWidth;
    el.classList.add('is-rolling');

    el._mRollTimer = setTimeout(() => {
        el._mRollTimer = null;
        el.classList.remove('motion-roll-host', 'is-rolling');
        el.style.height = '';
        el.textContent = next;
    }, 250);
}

// ── 2. Botão 3-Estados (mantém largura, desenha ✓ verde, repõe limpo) ───────
function motionButtonDone(btn, label = 'Guardado', opts = {}) {
    if (!btn) return Promise.resolve();
    const holdMs = opts.holdMs ?? 900;
    const waitMs = opts.waitMs ?? 0;

    if (btn._mDoneTimer) {
        clearTimeout(btn._mDoneTimer);
        btn._mDoneTimer = null;
    }

    const origHtml = opts.restoreHtml !== undefined
        ? opts.restoreHtml
        : (btn._mOrigHtml !== undefined ? btn._mOrigHtml : btn.innerHTML);
    btn._mOrigHtml = origHtml;

    const w = Math.round(btn.getBoundingClientRect().width);
    if (w > 0 && !btn.style.minWidth) btn.style.minWidth = w + 'px';

    btn.classList.add('motion-btn-done');
    btn.disabled = true;
    btn.innerHTML = `<span class="motion-btn-done-inner">${motionCheckmarkSvg(15, false)}<span>${escapeHtml(label)}</span></span>`;

    if (navigator.vibrate && !prefersReducedMotion()) {
        try { navigator.vibrate(10); } catch (_) {}
    }

    btn._mDoneTimer = setTimeout(() => {
        btn._mDoneTimer = null;
        btn.classList.remove('motion-btn-done');
        btn.innerHTML = origHtml;
        btn.style.minWidth = '';
        btn.disabled = false;
        delete btn._mOrigHtml;
    }, prefersReducedMotion() ? Math.min(holdMs, 350) : holdMs);

    if (waitMs > 0) {
        return new Promise(resolve => setTimeout(resolve, prefersReducedMotion() ? 60 : waitMs));
    }
    return Promise.resolve();
}

// ── 3. Morph Refresh → ✓ verde (Stock & Dashboard) ──────────────────────────
function motionRefreshDone(btn) {
    if (!btn) return;
    if (btn._mRefTimer) {
        clearTimeout(btn._mRefTimer);
        btn._mRefTimer = null;
    }
    const origHtml = btn._mRefOrigHtml !== undefined ? btn._mRefOrigHtml : btn.innerHTML;
    btn._mRefOrigHtml = origHtml;

    btn.classList.remove('spinning');
    btn.classList.add('motion-refresh-done');
    btn.innerHTML = motionCheckmarkSvg(17, false);

    btn._mRefTimer = setTimeout(() => {
        btn._mRefTimer = null;
        btn.classList.remove('motion-refresh-done');
        btn.innerHTML = origHtml;
        delete btn._mRefOrigHtml;
    }, prefersReducedMotion() ? 300 : 760);
}

// ── 4. Travão Táctil de Erro / Validação ────────────────────────────────────
function motionShake(el) {
    if (navigator.vibrate) {
        try { navigator.vibrate([15, 40, 15]); } catch (_) {}
    }
    if (!el || prefersReducedMotion()) return;
    el.classList.remove('motion-shake');
    void el.offsetWidth;
    el.classList.add('motion-shake');
    clearTimeout(el._mShakeTimer);
    el._mShakeTimer = setTimeout(() => el.classList.remove('motion-shake'), 260);
}

// ── 5. Chegada Visível de Item Criado / Movido na Lista ─────────────────────
function motionArrive(el) {
    if (!el || prefersReducedMotion()) return;
    el.classList.remove('motion-arrive');
    void el.offsetWidth;
    el.classList.add('motion-arrive');
    clearTimeout(el._mArriveTimer);
    el._mArriveTimer = setTimeout(() => el.classList.remove('motion-arrive'), 1150);
}

// ── 6. Pulso Verde Discreto em Campo Pronto (Catalogar Lote) ────────────────
function motionFieldOk(el) {
    if (!el || prefersReducedMotion()) return;
    el.classList.remove('motion-field-ok');
    void el.offsetWidth;
    el.classList.add('motion-field-ok');
    clearTimeout(el._mFieldTimer);
    el._mFieldTimer = setTimeout(() => el.classList.remove('motion-field-ok'), 420);
}

// ── 7. Colapso Suave de Cartão (PAT levantada, ferramenta devolvida, guia) ──
function motionCollapse(el, onDone) {
    if (!el || !el.isConnected || prefersReducedMotion()) {
        if (typeof onDone === 'function') onDone();
        return;
    }
    if (el._mCollapsing) return;
    el._mCollapsing = true;

    const h = el.getBoundingClientRect().height;
    el.style.height        = h + 'px';
    el.style.overflow      = 'hidden';
    el.style.pointerEvents = 'none';
    el.style.transition    = 'height 260ms cubic-bezier(.22,.8,.2,1), opacity 200ms ease, margin 260ms cubic-bezier(.22,.8,.2,1), padding 260ms cubic-bezier(.22,.8,.2,1), transform 220ms cubic-bezier(.22,.8,.2,1)';

    void el.offsetHeight;
    el.style.opacity       = '0';
    el.style.transform     = 'translateY(-4px) scale(0.985)';
    el.style.height        = '0px';
    el.style.marginTop     = '0px';
    el.style.marginBottom  = '0px';
    el.style.paddingTop    = '0px';
    el.style.paddingBottom = '0px';

    setTimeout(() => {
        if (typeof onDone === 'function') onDone();
    }, 270);
}

// ── 8. Colapso Destrutivo Limpo (sinal vermelho curto + colapso) ────────────
function motionDestructiveCollapse(el, onDone) {
    if (!el || !el.isConnected || prefersReducedMotion()) {
        if (typeof onDone === 'function') onDone();
        return;
    }
    el.classList.add('motion-del-flash');
    setTimeout(() => motionCollapse(el, onDone), 120);
}

// ── 9. Contagem Suave até ao Valor Real (Inventário & Importação Excel) ─────
function motionCountUp(el, target, opts = {}) {
    if (!el) return;
    const end    = Number(target) || 0;
    const prefix = opts.prefix || '';
    const suffix = opts.suffix || '';
    const dur    = opts.duration || 360;
    const isInt  = Number.isInteger(end);
    const fmt    = v => prefix + (isInt ? Math.round(v) : (Math.round(v * 10) / 10)) + suffix;

    if (prefersReducedMotion() || end === 0) {
        el.textContent = fmt(end);
        return;
    }
    const t0 = performance.now();
    const tick = now => {
        const p = Math.min(1, (now - t0) / dur);
        const eased = 1 - Math.pow(1 - p, 3);
        el.textContent = fmt(end * eased);
        if (p < 1) requestAnimationFrame(tick);
        else el.textContent = fmt(end);
    };
    el.textContent = fmt(0);
    requestAnimationFrame(tick);
}

// ── 10. Indicador Deslizante Partilhado (abas horizontais & menus verticais) ─
const _motionSliders = new Set();

function motionAttachSlider(container, itemSelector, opts = {}) {
    if (!container) return null;
    if (container._mSlider) {
        container._mSlider.sync(true);
        return container._mSlider;
    }

    const mode        = opts.mode || 'underline'; // 'underline' | 'pill'
    const activeClass = opts.activeClass || 'active';
    const trackHover  = !!opts.trackHover;
    const insetX      = opts.insetX ?? (mode === 'underline' ? 10 : 0);

    if (getComputedStyle(container).position === 'static') {
        container.style.position = 'relative';
    }
    container.classList.add(mode === 'pill' ? 'motion-pill-track' : 'motion-ink-track');

    const ind = document.createElement('span');
    ind.className = mode === 'pill' ? 'motion-hover-pill' : 'motion-ink-bar';
    ind.setAttribute('aria-hidden', 'true');
    container.appendChild(ind);

    let hoveringEl = null;

    function moveTo(target, instant = false) {
        if (!target || !container.contains(target) || target.offsetParent === null) {
            ind.style.opacity = '0';
            return;
        }
        const cRect = container.getBoundingClientRect();
        const tRect = target.getBoundingClientRect();
        if (tRect.width === 0 || tRect.height === 0) {
            ind.style.opacity = '0';
            return;
        }

        if (instant || prefersReducedMotion()) ind.classList.add('is-instant');
        else ind.classList.remove('is-instant');

        if (mode === 'underline') {
            const x = (tRect.left - cRect.left) + container.scrollLeft + insetX;
            const w = Math.max(12, tRect.width - insetX * 2);
            ind.style.transform = `translate3d(${x.toFixed(1)}px, 0, 0)`;
            ind.style.width     = `${w.toFixed(1)}px`;
            ind.style.opacity   = '1';
        } else {
            const x = (tRect.left - cRect.left) + container.scrollLeft;
            const y = (tRect.top  - cRect.top)  + container.scrollTop;
            ind.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
            ind.style.width     = `${tRect.width.toFixed(1)}px`;
            ind.style.height    = `${tRect.height.toFixed(1)}px`;
            ind.style.opacity   = '1';
        }
    }

    function sync(instant = false) {
        const active = container.querySelector(`${itemSelector}.${activeClass}`);
        moveTo(hoveringEl || active, instant);
    }

    if (trackHover) {
        container.addEventListener('pointerover', e => {
            if (e.pointerType === 'touch') return;
            const it = e.target.closest(itemSelector);
            if (!it || !container.contains(it)) return;
            hoveringEl = it;
            moveTo(it, false);
        });
        container.addEventListener('pointerleave', () => {
            hoveringEl = null;
            sync(false);
        });
    }

    container.addEventListener('click', () => {
        hoveringEl = null;
        requestAnimationFrame(() => sync(false));
    });

    const api = { sync, moveTo, el: ind };
    container._mSlider = api;
    _motionSliders.add(api);
    requestAnimationFrame(() => sync(true));
    return api;
}

function motionSyncSliders(instant = false) {
    _motionSliders.forEach(s => {
        try { s.sync(instant); } catch (_) {}
    });
}

// ── 11. Transição Direcional de Baralho (Inventário Guiado) ──────────────────
function motionDeckStep(el, dir = 'next') {
    if (!el || prefersReducedMotion()) return;
    const cls = dir === 'prev' ? 'inv-deck-in-prev'
              : dir === 'skip' ? 'inv-deck-in-skip'
              : 'inv-deck-in-next';
    el.classList.remove('inv-deck-in-next', 'inv-deck-in-prev', 'inv-deck-in-skip');
    void el.offsetWidth;
    el.classList.add(cls);
}

// ── 12. Pulso Local de Confirmação In-Place (Guias / Encomendas / Stock) ────
function motionPulseRow(el) {
    if (!el || prefersReducedMotion()) return;
    el.classList.remove('motion-row-settled');
    void el.offsetWidth;
    el.classList.add('motion-row-settled');
    setTimeout(() => el.classList.remove('motion-row-settled'), 520);
}

// ── 13. Arranque automático (Sidebar, Admin, Notas & Resize) ────────────────
document.addEventListener('DOMContentLoaded', () => {
    const sideList = document.querySelector('#side-menu .menu-items');
    if (sideList) {
        motionAttachSlider(sideList, 'li[id^="nav-"]', { mode: 'pill', trackHover: true });
    }
    const adminTabs = document.querySelector('#view-admin .admin-tabs');
    if (adminTabs) {
        motionAttachSlider(adminTabs, '.admin-tab', { mode: 'pill', trackHover: true });
    }

    // Notas Rápidas: feedback imediato de risco progressivo ao concluir
    const dashView = $id('view-dashboard');
    if (dashView) {
        dashView.addEventListener('click', e => {
            const chk = e.target.closest('.dv4-nota-chk');
            if (!chk || chk.disabled || prefersReducedMotion()) return;
            const row = chk.closest('.dv4-nota-row');
            if (row && !row.classList.contains('is-done')) {
                row.classList.add('is-striking');
                chk.classList.add('checked');
                if (navigator.vibrate) { try { navigator.vibrate(10); } catch (_) {} }
            }
        }, true);
    }

    let rTimer = null;
    window.addEventListener('resize', () => {
        clearTimeout(rTimer);
        rTimer = setTimeout(() => motionSyncSliders(true), 120);
    }, { passive: true });
});
