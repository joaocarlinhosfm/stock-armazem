// ─────────────────────────────────────────────────────────────────────────────
// auth.js — Gestão Armazém v6.97
// Fase 2 da modularização: autenticação, perfis e gestão de utilizadores.
// Carrega DEPOIS de utils.js e ANTES de app.js.
//
// Dependências (globais fornecidas por outros ficheiros):
//   utils.js → BASE_URL, $id, $el, showToast, escapeHtml, modalClose, focusModal
//   app.js   → cache, apiFetch, openConfirmModal, renderList, nav, etc.
// ─────────────────────────────────────────────────────────────────────────────

// ── Token Firebase ────────────────────────────────────────────────────────────
let _authToken    = null;
let _authTokenExp = 0; // timestamp de expiração (tokens duram ~1h)

// Obtém token válido — aguarda Promise do SDK Firebase ou renova se expirado
async function getAuthToken() {
    const now = Date.now();
    // Token em cache ainda válido (margem de 5 min)
    if (_authToken && now < _authTokenExp - 300_000) return _authToken;

    const tokenPromise = window._firebaseTokenPromise
        ? window._firebaseTokenPromise
        : Promise.reject(new Error('Firebase SDK não carregou'));

    const hadExpiredToken = _authToken !== null && now >= _authTokenExp - 300_000;
    if (hadExpiredToken && window._firebaseUser) {
        try {
            _authToken = await window._firebaseUser.getIdToken(true);
            _authTokenExp = now + 3_500_000; // ~58 min
            return _authToken;
        } catch (e) {
            console.warn('[Auth] falha ao renovar token:', e?.message);
        }
    }

    _authToken = await Promise.race([
        tokenPromise,
        new Promise((_, rej) => setTimeout(() =>
            rej(new Error('Auth timeout — verifica Anonymous Auth na consola Firebase')), 10_000))
    ]);

    _authTokenExp = now + 3_500_000; // ~58 min
    return _authToken;
}

// Renovação proactiva do token a cada 45 min — protege sessões longas
let _tokenRenewalTimer = null;
function _scheduleTokenRenewal() {
    clearTimeout(_tokenRenewalTimer);
    _tokenRenewalTimer = setTimeout(async () => {
        if (window._firebaseUser) {
            try {
                _authToken = await window._firebaseUser.getIdToken(true);
                _authTokenExp = Date.now() + 3_500_000;
            } catch(e) { console.warn('[Auth] falha na renovação:', e.message); }
        }
        _scheduleTokenRenewal();
    }, 45 * 60 * 1000);
}

// Adiciona ?auth=TOKEN a um URL da Firebase REST API
async function authUrl(url) {
    try {
        const token = await getAuthToken();
        const sep   = url.includes('?') ? '&' : '?';
        return `${url}${sep}auth=${token}`;
    } catch (e) {
        console.warn('Auth token indisponível:', e.message);
        return url; // offline — a fila offline trata do reenvio quando voltar online
    }
}

// ── Perfis — Funcionário vs Gestor ────────────────────────────────────────────
const ROLE_KEY    = 'hiperfrio-role'; // 'worker' | 'manager'
let   currentRole = null;             // definido no arranque

function requireManagerAccess({ silent = false } = {}) {
    if (currentRole === 'manager') return true;
    if (!silent) showToast('Acesso reservado a gestores', 'error');
    return false;
}

// Referência ao form de login destacado do DOM após boot (para restaurar em switchRole)
let _detachedLoginForm = null;

// Aplica o perfil à UI — chamado no arranque ou após login
function applyRole(role) {
    currentRole = role;
    document.body.classList.toggle('worker-mode', role === 'worker');

    const savedUser    = localStorage.getItem('hiperfrio-username') || '';
    const displayName  = localStorage.getItem('hiperfrio-displayname') || '';
    const displayLabel = displayName || savedUser || (role === 'worker' ? 'Funcionário' : 'Gestor');

    const footerUser = $id('menu-footer-username');
    const footerRole = $id('menu-footer-role');
    if (footerUser) footerUser.textContent = displayLabel;
    if (footerRole) footerRole.textContent = role === 'worker' ? 'Operador' : 'Gestor';

    $id('role-screen')?.classList.add('hidden');
}

// ── Login ─────────────────────────────────────────────────────────────────────
const USERS_URL      = `${BASE_URL}/config/users.json`;
const USERS_BASE_URL = `${BASE_URL}/config/users`;
const USER_KEY       = 'hiperfrio-username';

// Hash SHA-256 com salt de username — rainbow tables ineficazes por utilizador
async function hashPassword(password, username = '') {
    const saltedInput = password + 'hiperfrio-pw-salt' + username.toLowerCase();
    const data    = new TextEncoder().encode(saltedInput);
    const hashBuf = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// Verificador offline — salt diferente do Firebase para isolar compromissos
const _OFFLINE_SALT = 'hiperfrio-offline-v2';
async function _offlineVerifier(username, password) {
    const raw = new TextEncoder().encode(username + ':' + password + ':' + _OFFLINE_SALT);
    const buf = await crypto.subtle.digest('SHA-256', raw);
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function loadUsers() {
    try { await getAuthToken(); } catch(e) { console.warn('[Login] sem token Firebase:', e.message); }
    try {
        const url = await authUrl(USERS_URL);
        const res  = await _fetchWithTimeout(url, {}, 15000);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (data && !data.error) {
            localStorage.setItem('hiperfrio-last-online', Date.now().toString());
            return data;
        }
        throw new Error(data?.error || 'resposta inválida');
    } catch (e) {
        console.warn('[Login] servidor inacessível — tenta sessão offline');
        return null;
    }
}

// Floating label — adiciona/remove classe has-value
function lsFieldUpdate(input, fieldId) {
    const field = $id(fieldId);
    if (!field) return;
    field.classList.toggle('has-value', input.value.length > 0);
}

// Toggle mostrar/esconder password
function toggleLoginPassword() {
    const inp  = $id('ls-password');
    const icon = $id('ls-eye-icon');
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    if (icon) icon.outerHTML = ico(show ? 'eye-off' : 'eye', { size: 18, strokeWidth: 2, id: 'ls-eye-icon' });
}

// Handler principal do formulário de login
async function handleLogin(e) {
    if (e) e.preventDefault();

    const errEl   = $id('ls-error');
    const btn     = $id('ls-submit-btn');
    const btnText = $id('ls-btn-text');
    const spinner = $id('ls-spinner');

    const showError = (msg) => {
        if (!errEl) return;
        errEl.textContent = msg;
        if (msg) errEl.classList.add('visible');
        else     errEl.classList.remove('visible');
    };

    const username = ($id('ls-username')?.value || '').trim().toLowerCase();
    const password = $id('ls-password')?.value || '';

    if (!username || !password) { showError('Preenche o utilizador e a password.'); return; }

    showError('');
    if (btn)     btn.disabled = true;
    if (btnText) btnText.textContent = 'A verificar...';
    if (spinner) spinner.classList.remove('hidden');

    // BUG FIX: rate limiting simples — bloqueia 5s após 3 falhas consecutivas
    const failKey  = 'hiperfrio-login-fails';
    // JSON.parse defensivo — sessionStorage pode ter lixo de extensões ou dev tools.
    let failData;
    try {
        failData = JSON.parse(sessionStorage.getItem(failKey) || '{"count":0,"until":0}');
        if (!failData || typeof failData !== 'object') failData = { count: 0, until: 0 };
    } catch(_e) {
        failData = { count: 0, until: 0 };
        sessionStorage.removeItem(failKey);
    }
    if (failData.until > Date.now()) {
        const secsLeft = Math.ceil((failData.until - Date.now()) / 1000);
        showError(`Demasiadas tentativas. Aguarda ${secsLeft}s.`);
        if (btn)     btn.disabled = false;
        if (btnText) btnText.textContent = 'Entrar';
        if (spinner) spinner.classList.add('hidden');
        return;
    }

    try {
        const users = await loadUsers();

        if (users === null) {
            const sessionRaw = localStorage.getItem('hiperfrio-session');
            if (!sessionRaw) {
                showError('Sem ligação ao servidor. Liga-te à internet para autenticares pela primeira vez.');
                return;
            }
            try {
                const session  = JSON.parse(sessionRaw);
                const TTL_24H  = 24 * 60 * 60 * 1000;
                const verifier = await _offlineVerifier(username, password);
                if (session.username === username && session.verifier === verifier
                    && Date.now() - session.ts < TTL_24H) {
                    const role = session.role || 'worker';
                    localStorage.setItem(ROLE_KEY, role);
                    localStorage.setItem(USER_KEY, username);
                    if (session.displayName) localStorage.setItem('hiperfrio-displayname', session.displayName);
                    sessionStorage.removeItem(failKey);
                    applyRole(role);
                    bootApp();
                    return;
                }
            } catch (_e) { /* sessão corrompida */ }
            showError('Sem ligação. Só o último utilizador autenticado pode entrar offline.');
            return;
        }

        if (!users || !Object.keys(users).length) {
            showError('Não foi possível contactar o servidor. Verifica a ligação.');
            return;
        }

        const userObj = users[username];
        if (!userObj) {
            showError('Utilizador não encontrado.');
            _loginFail(failKey, failData);
            return;
        }

        const pwHash       = await hashPassword(password, username);
        const pwHashLegacy = await hashPassword(password); // retrocompatibilidade
        if (pwHash !== userObj.passwordHash && pwHashLegacy !== userObj.passwordHash) {
            showError('Password incorrecta.');
            _loginFail(failKey, failData);
            return;
        }

        // Migração silenciosa para hash com username no salt
        if (pwHashLegacy === userObj.passwordHash && pwHash !== userObj.passwordHash) {
            const migrUrl = await authUrl(`${USERS_BASE_URL}/${username}.json`);
            _fetchWithTimeout(migrUrl, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ passwordHash: pwHash }) }, 12000).catch(e => console.warn('[Auth] migração hash:', e?.message));
        }

        // Login bem sucedido
        const role        = userObj.role || 'worker';
        const displayName = userObj.displayName || '';
        const verifier    = await _offlineVerifier(username, password);
        localStorage.setItem('hiperfrio-session', JSON.stringify({ username, role, displayName, verifier, ts: Date.now() }));
        localStorage.removeItem('hiperfrio-users-cache');
        localStorage.setItem(ROLE_KEY, role);
        localStorage.setItem(USER_KEY, username);
        if (displayName) localStorage.setItem('hiperfrio-displayname', displayName);
        else             localStorage.removeItem('hiperfrio-displayname');
        sessionStorage.removeItem(failKey);

        showError('');
        const card = document.querySelector('.ls-card');
        if (card) {
            card.style.transition = 'opacity 0.3s, transform 0.3s';
            card.style.opacity    = '0';
            card.style.transform  = 'scale(0.96) translateY(-10px)';
        }
        await new Promise(r => setTimeout(r, 280));
        applyRole(role);
        bootApp();

    } catch (err) {
        showError('Erro de ligação. Tenta novamente.');
        console.error('[Login] erro:', err);
    } finally {
        if (btn)     btn.disabled = false;
        if (btnText) btnText.textContent = 'Entrar';
        if (spinner) spinner.classList.add('hidden');
    }
}

// Regista falha e aplica backoff: 3 falhas → bloqueia 5s, 5 → 15s, 7+ → 30s
function _loginFail(key, data) {
    const count = (data.count || 0) + 1;
    const delay = count >= 7 ? 30000 : count >= 5 ? 15000 : count >= 3 ? 5000 : 0;
    sessionStorage.setItem(key, JSON.stringify({ count, until: Date.now() + delay }));
}

// ── Gestão de utilizadores (Admin → tab Utilizadores) ─────────────────────────

async function createUser() {
    if (!requireManagerAccess()) return;
    const nameRaw     = $id('new-user-name')?.value.trim().toLowerCase();
    const role        = $id('new-user-role')?.value;
    const password    = $id('new-user-pass')?.value;
    const displayName = $id('new-user-displayname')?.value.trim() || '';

    if (!nameRaw) { showToast('Indica o nome de utilizador', 'error'); return; }
    // BUG FIX: mínimo aumentado para 8 caracteres
    if (!password || password.length < 8) { showToast('Password deve ter pelo menos 8 caracteres', 'error'); return; }
    // Firebase RTDB proíbe '.', '#', '$', '[', ']' nas chaves
    if (!/^[a-z0-9_-]+$/.test(nameRaw)) { showToast('Nome só pode ter letras, números, _ e - (sem pontos)', 'error'); return; }

    const pwHash = await hashPassword(password, nameRaw);
    const url    = await authUrl(`${USERS_BASE_URL}/${nameRaw}.json`);

    try {
        const checkRes = await _fetchWithTimeout(url, {}, 15000);
        if (checkRes.ok) {
            const existing = await checkRes.json();
            if (existing !== null && !existing.error) {
                showToast('Utilizador já existe', 'error'); return;
            }
        }

        const userData = { role, passwordHash: pwHash, createdAt: Date.now() };
        if (displayName) userData.displayName = displayName;

        const saveRes = await _fetchWithTimeout(url, {
            method:  'PUT',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify(userData)
        }, 15000);
        if (!saveRes.ok) {
            const err = await saveRes.json().catch(() => ({}));
            showToast('Erro ao guardar: ' + (err.error || saveRes.status), 'error');
            return;
        }

        localStorage.removeItem('hiperfrio-users-cache');
        localStorage.removeItem('hiperfrio-session');
        $id('new-user-name').value = '';
        $id('new-user-pass').value = '';
        const dnEl = $id('new-user-displayname');
        if (dnEl) dnEl.value = '';
        showToast(`Utilizador "${nameRaw}" criado`);
        renderUsersList();
    } catch (e) {
        showToast('Erro de ligação: ' + (e.message || e), 'error');
    }
}

async function renderUsersList() {
    if (!requireManagerAccess({ silent: true })) return;
    const el = $id('users-list');
    if (!el) return;
    el.innerHTML = '<div class="empty-msg">A carregar...</div>';

    try {
        const res = await _fetchWithTimeout(await authUrl(USERS_URL), {}, 15000);
        // BUG FIX: verificar res.ok antes de chamar .json()
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const users = await res.json() || {};

        if (!Object.keys(users).length) {
            el.innerHTML = '<div class="empty-msg">Nenhum utilizador criado ainda.</div>';
            return;
        }

        if (!el._usersDelegated) {
            el._usersDelegated = true;
            el.addEventListener('click', e => {
                const btn = e.target.closest('button[data-del-user]');
                if (btn) deleteUser(btn.dataset.delUser);
            });
        }

        el.innerHTML = Object.entries(users).map(([name, u]) => {
            const safeName    = escapeHtml(name);
            const safeDisplay = escapeHtml(u.displayName || '');
            return `
            <div class="admin-list-row" style="gap:10px;">
                <div style="display:flex;align-items:center;gap:10px;flex:1;min-width:0;">
                    <span style="display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:10px;background:${u.role === 'manager' ? 'var(--primary-soft)' : 'var(--bg)'};color:${u.role === 'manager' ? 'var(--primary)' : 'var(--text-muted)'};flex-shrink:0">${ico(u.role === 'manager' ? 'user' : 'wrench', { size: 16, strokeWidth: 2 })}</span>
                    <div style="min-width:0;">
                        <div style="font-weight:700;font-size:0.9rem;color:var(--text-main)">${safeDisplay || safeName}</div>
                        <div style="font-size:0.72rem;color:var(--text-muted)">${safeName} · ${u.role === 'manager' ? 'Gestor' : 'Funcionário'}</div>
                    </div>
                </div>
                <button type="button" class="btn-danger-sm" data-del-user="${safeName}" aria-label="Eliminar utilizador">${ico('trash', { size: 14, strokeWidth: 2 })}</button>
            </div>`;
        }).join('');
    } catch (e) {
        el.innerHTML = '<div class="empty-msg">Erro ao carregar utilizadores.</div>';
    }
}

async function deleteUser(username) {
    if (!requireManagerAccess()) return;
    const currentUser = localStorage.getItem('hiperfrio-username') || '';
    if (username === currentUser) {
        showToast('Não podes eliminar a tua própria conta', 'error');
        return;
    }
    openConfirmModal({
        title: 'Eliminar utilizador?',
        desc: `"${username}" será removido permanentemente.`,
        type: 'danger',
        onConfirm: async () => {
            try {
                await apiFetch(`${USERS_BASE_URL}/${username}.json`, { method: 'DELETE' });
                localStorage.removeItem('hiperfrio-users-cache');
                localStorage.removeItem('hiperfrio-session');
                showToast(`Utilizador "${username}" eliminado`);
                renderUsersList();
            } catch(e) {
                showToast('Erro ao eliminar utilizador: ' + (e?.message || e), 'error');
            }
        }
    });
}

// ── Trocar de perfil ──────────────────────────────────────────────────────────
function switchRole() {
    modalClose('switch-role-modal');
    localStorage.removeItem(ROLE_KEY);
    currentRole = null;
    document.body.classList.remove('worker-mode');
    // Invalida cache em memória (cache definido em app.js)
    Object.keys(cache).forEach(k => { cache[k].data = null; cache[k].lastFetch = 0; });
    if (typeof stopNotasListener === 'function') stopNotasListener();
    clearTimeout(_tokenRenewalTimer);
    _authToken    = null;
    _authTokenExp = 0;
    localStorage.removeItem('hiperfrio-username');
    localStorage.removeItem('hiperfrio-displayname');
    localStorage.removeItem('hiperfrio-users-cache');
    localStorage.removeItem('hiperfrio-session');

    // Restaurar o form de login destacado no bootApp() e limpar animação inline do card
    const card = document.querySelector('.ls-card');
    if (card) {
        card.style.transition = '';
        card.style.opacity    = '';
        card.style.transform  = '';
        if (!card.querySelector('.ls-form') && _detachedLoginForm) {
            const verEl = card.querySelector('.ls-version');
            if (verEl) card.insertBefore(_detachedLoginForm, verEl);
            else       card.appendChild(_detachedLoginForm);
        }
    }

    const u = $id('ls-username'); if (u) { u.value = ''; lsFieldUpdate(u, 'ls-field-user'); }
    const p = $id('ls-password'); if (p) { p.value = ''; lsFieldUpdate(p, 'ls-field-pass'); }
    const e = $id('ls-error');    if (e) { e.textContent = ''; e.classList.remove('visible'); }
    const btn     = $id('ls-submit-btn');
    const btnTxt  = $id('ls-btn-text');
    const spinner = $id('ls-spinner');
    const fbSpin  = $id('ls-firebase-spinner');
    if (btn)     btn.disabled = false;
    if (btnTxt)  btnTxt.textContent = 'Entrar';
    if (spinner) spinner.classList.add('hidden');
    if (fbSpin)  fbSpin.style.display = 'none';

    const rs = $id('role-screen');
    if (rs) {
        rs.style.opacity = '0';
        rs.style.transition = 'opacity 0s';
        rs.classList.remove('hidden');
        requestAnimationFrame(() => { rs.style.transition = 'opacity 0.3s'; rs.style.opacity = '1'; });
    }
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    document.querySelectorAll('.menu-items li, .bottom-nav-item').forEach(b => b.classList.remove('active'));
    $id('view-dashboard')?.classList.add('active');
    $id('nav-dashboard')?.classList.add('active');
}

function openSwitchRoleModal() {
    $id('switch-role-modal')?.classList.add('active');
    focusModal('switch-role-modal');
}

// ── Arranque da app após login ────────────────────────────────────────────────
// bootApp() é o ponto de entrada após autenticação bem sucedida.
// Chama funções definidas em app.js — mantém-se aqui por enquanto porque
// precisa de ser invocado tanto por handleLogin() como por DOMContentLoaded.
async function bootApp() {
    try {
        await getAuthToken();
    } catch(_e) {
        console.warn('bootApp: sem token, continua offline');
    }
    _scheduleTokenRenewal();
    if (typeof startNotasListener === 'function') startNotasListener();
    // Promise.allSettled: falha individual de uma colecção (ex: /guias)
    // não impede as outras de carregarem. Antes era Promise.all — se o
    // .indexOn estava em falta numa das colecções, todas falhavam em efeito.
    // Vaga única paralela de dados para arrancar o Dashboard de imediato sem refetch duplicado
    await Promise.allSettled([
        fetchCollection('stock'),
        fetchCollection('ferramentas'),
        fetchCollection('funcionarios'),
        _fetchClientes(),
        _fetchPats(),
        _fetchGuias(),
        typeof loadEncomendas   === 'function' ? loadEncomendas()   : Promise.resolve(),
        typeof _loadDashHistory === 'function' ? _loadDashHistory() : Promise.resolve(),
    ]);
    updateOfflineBanner();
    updateGuiasCount().catch(() => {});
    const _hashToView = {
        '#dashboard':    'view-dashboard',
        '#stock':        'view-search',
        '#pedidos':      'view-pedidos',
        '#encomendas':   'view-encomendas',
        '#guias':        'view-guias',
        '#ferramentas':  'view-tools',
        '#novo-produto': 'view-register',
        '#lote':         'view-bulk',
        '#admin':        'view-admin',
    };
    const rawHash     = location.hash || '';
    const adminSub    = rawHash.startsWith('#admin/') ? rawHash.slice('#admin/'.length) : null;
    const initialView = adminSub ? 'view-admin' : (_hashToView[rawHash] || 'view-dashboard');
    const targetView  = (['view-admin', 'view-register', 'view-bulk'].includes(initialView) && currentRole !== 'manager')
        ? 'view-dashboard' : initialView;
    nav(targetView, { skipForce: true, adminTab: targetView === 'view-admin' ? adminSub : null });

    // M7 audit: auth pode ainda não estar pronto no tick imediato do bootApp.
    // Pequeno delay dá tempo ao getAuthToken cachear o token antes destas
    // operações que precisam de autenticação. Se falhar, retry no próximo arranque.
    setTimeout(() => {
        _autoFecharMesSeNecessario();
        _pruneMovimentos().catch(() => {});
    }, 500);

    // Web Share Target — se chegámos aqui vindos de "Partilhar PDF",
    // há um ficheiro pendente no SW pronto a ser processado.
    if (new URLSearchParams(location.search).get('share') === 'ready') {
        _handleSharedPdf().catch(e => console.warn('[share] falha:', e?.message));
    }

    // Remove o form de login do DOM após autenticação.
    // Sem isto, o Chrome mantém ls-username indexado e oferece autocomplete
    // de "username" em qualquer <input type="text"> da app (search bars, etc).
    // Fica pendurado num setTimeout para o Chrome já ter guardado as credenciais.
    setTimeout(() => {
        if (!currentRole) return; // utilizador saiu antes dos 500ms
        const lsForm = document.querySelector('.ls-form');
        if (lsForm && lsForm.parentNode) {
            // Primeiro limpa os valores — alguns Chromium re-indexam ao remover
            const u = document.getElementById('ls-username');
            const p = document.getElementById('ls-password');
            if (u) u.value = '';
            if (p) p.value = '';
            _detachedLoginForm = lsForm;
            lsForm.remove();
        }
    }, 500);
}
