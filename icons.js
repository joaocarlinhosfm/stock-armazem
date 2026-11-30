// ─────────────────────────────────────────────────────────────────────────────
// icons.js — Gestão Armazém v6.91
// Biblioteca central de ícones SVG (24×24, estilo Reicon Outline + Filled nos
// itens activos da navegação). Zero dependências externas, 100% offline.
// Carrega PRIMEIRO (antes de utils.js) para disponibilizar ico() globalmente.
//
// API:
//   ico(name, opts?)      → devolve string <svg ...> (opts: número ou objecto)
//   icoDual(name, opts?)  → devolve par Outline + Filled para estados .active
//   hydrateIcons(root?)   → substitui placeholders [data-ico] no DOM por <svg>
// ─────────────────────────────────────────────────────────────────────────────

const _ICONS_OUTLINE = {
    // ── Navegação e Layout ────────────────────────────────────────────────
    'dashboard':      '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    'settings':       '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
    'chevron-right':  '<path d="M9 18l6-6-6-6"/>',
    'chevron-left':   '<path d="M15 18l-6-6 6-6"/>',
    'chevron-down':   '<path d="M6 9l6 6 6-6"/>',
    'arrow-left':     '<path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/>',
    'arrow-right':    '<path d="M5 12h14"/><path d="M12 5l7 7-7 7"/>',
    'expand':         '<path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/>',
    'close':          '<path d="M18 6L6 18"/><path d="M6 6l12 12"/>',

    // ── Acções e CRUD ─────────────────────────────────────────────────────
    'plus':           '<path d="M12 5v14"/><path d="M5 12h14"/>',
    'plus-square':    '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M12 8v8"/><path d="M8 12h8"/>',
    'edit':           '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>',
    'trash':          '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/>',
    'save':           '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8"/><path d="M7 3v5h8"/>',
    'check':          '<path d="M20 6L9 17l-5-5"/>',
    'check-square':   '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
    'check-circle':   '<circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/>',
    'refresh':        '<path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
    'undo':           '<path d="M9 14l-4-4 4-4"/><path d="M5 10h11a4 4 0 0 1 0 8h-1"/>',

    // ── Pesquisa, Media e Acesso ──────────────────────────────────────────
    'search':         '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/>',
    'image':          '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>',
    'eye':            '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
    'eye-off':        '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-6.5 0-10-8-10-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c6.5 0 10 8 10 8a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><path d="M1 1l22 22"/>',
    'lock':           '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',

    // ── Domínio Armazém e Operações ───────────────────────────────────────
    'box':            '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><path d="M3.27 6.96L12 12.01l8.73-5.05"/><path d="M12 22.08V12"/>',
    'clipboard':      '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M9 12h6"/><path d="M9 16h6"/>',
    'file-text':      '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M16 13H8"/><path d="M16 17H8"/><path d="M10 9H8"/>',
    'file-plus':      '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M12 18v-6"/><path d="M9 15h6"/>',
    'file-up':        '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M12 18v-6"/><path d="M9 15l3-3 3 3"/>',
    'folder':         '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
    'wrench':         '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
    'flask':          '<path d="M10 2v7.527a2 2 0 0 1-.211.896L4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45l-5.069-10.127A2 2 0 0 1 14 9.527V2"/><path d="M8.5 2h7"/><path d="M7 16h10"/>',
    'truck':          '<path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2"/><path d="M15 18H9"/><path d="M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14"/><circle cx="17" cy="18" r="2"/><circle cx="7" cy="18" r="2"/>',
    'scale':          '<path d="M12 3v18"/><path d="M8 21h8"/><path d="M5 7h14"/><path d="M5 7l-2.5 6a3 3 0 0 0 5 0L5 7z"/><path d="M19 7l-2.5 6a3 3 0 0 0 5 0L19 7z"/>',
    'store':          '<path d="M3 9l1.5-5h15L21 9"/><path d="M3 9a3 3 0 0 0 6 0 3 3 0 0 0 6 0 3 3 0 0 0 6 0"/><path d="M5 12v8a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-8"/>',

    // ── Mapas e Pessoas ───────────────────────────────────────────────────
    'map':            '<polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><path d="M8 2v16"/><path d="M16 6v16"/>',
    'map-pin':        '<path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>',
    'crosshair':      '<circle cx="12" cy="12" r="3"/><path d="M12 2v3"/><path d="M12 19v3"/><path d="M2 12h3"/><path d="M19 12h3"/>',
    'user':           '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    'users':          '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',

    // ── Tempo, Sistema e Estados ──────────────────────────────────────────
    'clock':          '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
    'calendar':       '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/>',
    'alert-triangle': '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    'alert-circle':   '<circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
    'info':           '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
    'bar-chart':      '<path d="M18 20V10"/><path d="M12 20V4"/><path d="M6 20v-6"/>',
    'mail':           '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M22 6l-10 7L2 6"/>',
    'sun':            '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="M4.93 4.93l1.41 1.41"/><path d="M17.66 17.66l1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="M6.34 17.66l-1.41 1.41"/><path d="M19.07 4.93l-1.41 1.41"/>',
    'moon':           '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
    'wifi-off':       '<path d="M1 1l22 22"/><path d="M16.72 11.06A10.94 10.94 0 0 1 19 12.55"/><path d="M5 12.55a10.94 10.94 0 0 1 5.17-2.39"/><path d="M10.71 5.05A16 16 0 0 1 22.58 9"/><path d="M1.42 9a15.91 15.91 0 0 1 4.7-2.88"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><path d="M12 20h.01"/>',
    'link':           '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    'smartphone':     '<rect x="5" y="2" width="14" height="20" rx="2"/><path d="M12 18h.01"/>',
    'monitor':        '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>',
};

// Variantes Filled (estados activos na navegação principal + pin compacto)
const _ICONS_FILLED = {
    'dashboard':  '<rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="8" rx="2"/><rect x="3" y="13" width="8" height="8" rx="2"/><rect x="13" y="13" width="8" height="8" rx="2"/>',
    'search':     '<path fill-rule="evenodd" clip-rule="evenodd" d="M10.5 3a7.5 7.5 0 1 0 4.62 13.4l4.24 4.24a1.25 1.25 0 0 0 1.77-1.77l-4.24-4.24A7.5 7.5 0 0 0 10.5 3z"/>',
    'clipboard':  '<path fill-rule="evenodd" clip-rule="evenodd" d="M9 2a1.5 1.5 0 0 0-1.415 1H6a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2h-1.585A1.5 1.5 0 0 0 15 2H9zm0 2h6v1H9V4zm0 7a1 1 0 0 1 1-1h4a1 1 0 1 1 0 2h-4a1 1 0 0 1-1-1zm0 4a1 1 0 0 1 1-1h4a1 1 0 1 1 0 2h-4a1 1 0 0 1-1-1z"/>',
    'box':        '<path d="M11.2 2.26a1.7 1.7 0 0 1 1.6 0l7 3.82c.46.25.75.73.75 1.26v.18L12 12.1 3.45 7.52v-.18c0-.53.29-1.01.75-1.26l7-3.82z"/><path d="M3.45 9.48L11.2 13.6v8.16l-7-3.82a1.45 1.45 0 0 1-.75-1.27V9.48z"/><path d="M20.55 9.48v7.19c0 .53-.29 1.02-.75 1.27l-7 3.82V13.6l7.75-4.12z"/>',
    'file-text':  '<path fill-rule="evenodd" clip-rule="evenodd" d="M6 2a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8.414a2 2 0 0 0-.586-1.414l-4.414-4.414A2 2 0 0 0 13.586 2H6zm7 2.5V8h3.5L13 4.5zM8 13a1 1 0 0 1 1-1h6a1 1 0 1 1 0 2H9a1 1 0 0 1-1-1zm0 4a1 1 0 0 1 1-1h6a1 1 0 1 1 0 2H9a1 1 0 0 1-1-1z"/>',
    'wrench':     '<path d="M21.41 6.34a1 1 0 0 0-1.42 0l-2.3 2.3-2.33-2.33 2.3-2.3a1 1 0 0 0 0-1.42A6.5 6.5 0 0 0 9.2 11.4l-6.37 6.37a2.5 2.5 0 0 0 3.54 3.54l6.37-6.37a6.5 6.5 0 0 0 8.67-8.6z"/>',
    'settings':   '<path fill-rule="evenodd" clip-rule="evenodd" d="M10.325 2.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 0 0-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 0 0-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 0 0-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 0 0-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 0 0 1.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/>',
    'map-pin':    '<path fill-rule="evenodd" clip-rule="evenodd" d="M12 2C7.58 2 4 5.58 4 10c0 5.52 7.05 11.43 7.35 11.68a1 1 0 0 0 1.3 0C12.95 21.43 20 15.52 20 10c0-4.42-3.58-8-8-8zm0 11a3 3 0 1 1 0-6 3 3 0 0 1 0 6z"/>',
};

/**
 * Gera markup <svg> consistente a partir da biblioteca central.
 * @param {string} name Nome do ícone (ex.: 'trash', 'search', 'wrench')
 * @param {number|object} [opts] Tamanho em px ou objecto de opções
 */
function ico(name, opts) {
    const cfg = (typeof opts === 'number' || typeof opts === 'string')
        ? { size: opts }
        : (opts || {});

    const size        = cfg.size ?? 18;
    const weight      = String(cfg.weight || 'outline').toLowerCase();
    const isFilled    = weight === 'filled' && !!_ICONS_FILLED[name];
    const body        = isFilled ? _ICONS_FILLED[name] : (_ICONS_OUTLINE[name] || '');
    const strokeWidth = cfg.strokeWidth ?? 1.9;
    const color       = cfg.color || 'currentColor';
    const cls         = ['re-ico', cfg.className || ''].filter(Boolean).join(' ');

    const attrs = [
        cfg.id ? `id="${cfg.id}"` : '',
        `class="${cls}"`,
        `width="${size}"`,
        `height="${size}"`,
        'viewBox="0 0 24 24"',
        isFilled
            ? `fill="${color}"`
            : `fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"`,
        cfg.style ? `style="${cfg.style}"` : '',
        cfg.ariaLabel
            ? `role="img" aria-label="${cfg.ariaLabel}"`
            : (cfg.ariaHidden === false ? '' : 'aria-hidden="true"'),
    ].filter(Boolean).join(' ');

    return `<svg ${attrs}>${body}</svg>`;
}

/**
 * Gera o par Outline + Filled para itens de navegação com estado .active.
 */
function icoDual(name, opts) {
    const cfg = (typeof opts === 'number' || typeof opts === 'string')
        ? { size: opts }
        : (opts || {});
    const baseCls = cfg.className || '';
    if (!_ICONS_FILLED[name]) return ico(name, cfg);
    return ico(name, { ...cfg, weight: 'outline', className: `${baseCls} re-ico-outline`.trim() })
         + ico(name, { ...cfg, weight: 'filled',  className: `${baseCls} re-ico-filled`.trim() });
}

/**
 * Substitui placeholders <span data-ico="..."> no DOM pelos SVGs da biblioteca.
 * Preserva id, class, style, data-size, data-stroke, data-color e data-weight.
 */
function hydrateIcons(root) {
    const scope = root || document;
    const nodes = scope.querySelectorAll('[data-ico]');
    if (!nodes.length) return;

    nodes.forEach(el => {
        const name = el.getAttribute('data-ico');
        if (!name) return;
        const opts = {
            size:        el.getAttribute('data-size') || 18,
            weight:      el.getAttribute('data-weight') || 'outline',
            strokeWidth: el.getAttribute('data-stroke') || 1.9,
            color:       el.getAttribute('data-color') || 'currentColor',
            className:   el.getAttribute('class') || '',
            id:          el.getAttribute('id') || '',
            style:       el.getAttribute('style') || '',
            ariaLabel:   el.getAttribute('aria-label') || '',
        };
        const html = el.getAttribute('data-ico-active') === 'filled'
            ? icoDual(name, opts)
            : ico(name, opts);
        if (!html) return;
        const tpl = document.createElement('template');
        tpl.innerHTML = html;
        el.replaceWith(tpl.content);
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => hydrateIcons(), { once: true });
} else {
    hydrateIcons();
}
