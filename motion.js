// ─────────────────────────────────────────────────────────────────────────────
// motion.js — Gestão Armazém v7.03
// Motor ligeiro de micro-interações (D3Motion):
//   • prefersReducedMotion()       — respeita acessibilidade do sistema
//   • motionRollText(el, next)     — substituição local de rótulo/dígito com clip
//   • motionCollapse(el, onDone)   — saída suave de cartão (cancelável)
//   • motionAttachSlider(...)      — indicador deslizante partilhado (abas/menus)
//   • motionDeckStep(el, dir)      — transição direcional de baralho (Inventário)
//   • motionPulseRow(el)           — confirmação visual discreta in-place
//
// Zero dependências externas. Carregado logo após utils.js.
// ─────────────────────────────────────────────────────────────────────────────

const _MOTION_MQ = typeof window !== 'undefined' && window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

function prefersReducedMotion() {
    return !!(_MOTION_MQ && _MOTION_MQ.matches);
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

    // Cancela roll anterior em curso (cliques rápidos)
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

// ── 2. Colapso Suave de Cartão (PAT levantada, ferramenta devolvida, guia) ──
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

// ── 3. Indicador Deslizante Partilhado (abas horizontais & menus verticais) ─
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

// ── 4. Transição Direcional de Baralho (Inventário Guiado) ──────────────────
function motionDeckStep(el, dir = 'next') {
    if (!el || prefersReducedMotion()) return;
    const cls = dir === 'prev' ? 'inv-deck-in-prev'
              : dir === 'skip' ? 'inv-deck-in-skip'
              : 'inv-deck-in-next';
    el.classList.remove('inv-deck-in-next', 'inv-deck-in-prev', 'inv-deck-in-skip');
    void el.offsetWidth;
    el.classList.add(cls);
}

// ── 5. Pulso Local de Confirmação In-Place (Guias / Encomendas / Notas) ─────
function motionPulseRow(el) {
    if (!el || prefersReducedMotion()) return;
    el.classList.remove('motion-row-settled');
    void el.offsetWidth;
    el.classList.add('motion-row-settled');
    setTimeout(() => el.classList.remove('motion-row-settled'), 520);
}

// ── 6. Arranque automático (Sidebar, Admin & Resize) ────────────────────────
document.addEventListener('DOMContentLoaded', () => {
    const sideList = document.querySelector('#side-menu .menu-items');
    if (sideList) {
        motionAttachSlider(sideList, 'li[id^="nav-"]', { mode: 'pill', trackHover: true });
    }
    const adminTabs = document.querySelector('#view-admin .admin-tabs');
    if (adminTabs) {
        motionAttachSlider(adminTabs, '.admin-tab', { mode: 'pill', trackHover: true });
    }
    let rTimer = null;
    window.addEventListener('resize', () => {
        clearTimeout(rTimer);
        rTimer = setTimeout(() => motionSyncSliders(true), 120);
    }, { passive: true });
});
