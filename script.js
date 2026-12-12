/* ══════════════════════════════════════
   CONFIGURAÇÃO DA API (única fonte da verdade)
   Para trocar de ambiente, altere apenas API.
══════════════════════════════════════ */
const API = 'https://d300kwc9z0kczw.cloudfront.net';

const ENDPOINTS = {
  auth: {
    prefixo:  '/api/auth/',
    login:    '/api/auth/login',
    register: '/api/auth/register',
    refresh:  '/api/auth/refresh',  // espera { refreshToken } no body
    forgotPassword: '/api/auth/forgot-password',
    resetPassword:  '/api/auth/reset-password'
  },
  clientes: {
    listar:      '/api/clientes/listar',
    buscar:      '/api/clientes/buscar',
    cadastrar:   '/api/clientes/cadastrar/',
    editarEmail: id => `/api/clientes/editar/email/${id}`,
    remover:     id => `/api/clientes/${id}`
  },
  produtos: {
    listar:    '/api/produtos/listar',
    buscar:    '/api/produtos/buscar',
    cadastrar: '/api/produtos/cadastrar',
    editar:    id => `/api/produtos/editar/${id}`,
    remover:   id => `/api/produtos/${id}`
  },
  pedidos: {
    listar: '/api/pedidos/listar',
    buscar: '/api/pedidos/buscar',
    criar:  '/api/pedidos',
    status: id => `/api/pedidos/${id}/status`,
    itens:  id => `/api/pedidos/${id}/itens`
  }
};

/* ══════════════════════════════════════
   SESSÃO (token / refresh token / usuário)

   rememberMe marcado  → localStorage   (persiste ao fechar o navegador)
   rememberMe desmarcado → sessionStorage (some ao fechar a aba)
══════════════════════════════════════ */
const TOKEN_KEY   = 'orderflow_token';
const REFRESH_KEY = 'orderflow_refresh';
const USER_KEY    = 'orderflow_user';

// Lê de qualquer um dos dois storages
function readAuth(key) {
  return localStorage.getItem(key) || sessionStorage.getItem(key);
}

// Storage onde a sessão atual está guardada
function currentStorage() {
  const naLocal = localStorage.getItem(TOKEN_KEY) || localStorage.getItem(REFRESH_KEY);
  return naLocal ? localStorage : sessionStorage;
}

function clearSession() {
  [TOKEN_KEY, REFRESH_KEY, USER_KEY].forEach(k => {
    localStorage.removeItem(k);
    sessionStorage.removeItem(k);
  });
}

function saveSession(token, refreshToken, user, remember) {
  clearSession();
  const store = remember ? localStorage : sessionStorage;
  if (token) store.setItem(TOKEN_KEY, token);
  if (remember && refreshToken) store.setItem(REFRESH_KEY, refreshToken);
  store.setItem(USER_KEY, JSON.stringify(user));
}

// Aceita variações de nome de campo vindas do TokenResponseDTO
function extractToken(data)   { return data?.token || data?.accessToken || data?.jwt || null; }
function extractRefresh(data) { return data?.refreshToken || data?.refreshTokenString || null; }

// Remove tokens do objeto antes de guardar como "usuário"
function sanitizeUser(data) {
  const { token, accessToken, jwt, refreshToken, refreshTokenString, ...rest } = data || {};
  return rest;
}

// Token JWT em memória (carregado do storage, se existir)
let authToken = readAuth(TOKEN_KEY) || null;

// Estado local (cache dos dados da API)
let state = {
  currentUser: null,
  clientes: [],
  produtos: [],
  pedidos: [],
  cart: [],
  pedidoFilter: 'TODOS'
};

// ID do produto sendo editado (null = modo "novo")
let editingProdutoId = null;

// Tipo de documento selecionado no modal de Novo Cliente ('CPF' | 'CNPJ')
let tipoClienteAtual = 'CPF';

// Controle da busca paginada de produtos (nome/sku) no backend
let produtoBuscaAtiva = false;
let produtoSearchTermoAtual = '';
let produtoSearchDebounceTimer = null;

// Controle da busca paginada de clientes (termo) no backend
let clienteBuscaAtiva = false;
let clienteSearchTermoAtual = '';
let clienteSearchDebounceTimer = null;

// Controle da busca paginada de pedidos (termo) no backend
let pedidoBuscaAtiva = false;
let pedidoSearchTermoAtual = '';
let pedidoSearchDebounceTimer = null;

/* ══════════════════════════════════════
   PAGINAÇÃO
   Um controle de página por entidade
══════════════════════════════════════ */
const paginacao = {
  clientes: { pagina: 0, tamanho: 10, totalPaginas: 0, totalElementos: 0 },
  produtos: { pagina: 0, tamanho: 10, totalPaginas: 0, totalElementos: 0 },
  pedidos:  { pagina: 0, tamanho: 10, totalPaginas: 0, totalElementos: 0 }
};

/* ══════════════════════════════════════
   REFRESH TOKEN
   Troca o refresh token por um novo JWT.
   Chamadas simultâneas compartilham a mesma requisição.
══════════════════════════════════════ */
let refreshPromise = null;

function refreshAccessToken() {
  if (refreshPromise) return refreshPromise;

  const refreshToken = readAuth(REFRESH_KEY);
  if (!refreshToken) return Promise.resolve(false);

  refreshPromise = (async () => {
    try {
      const res = await fetch(`${API}${ENDPOINTS.auth.refresh}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken })
      });
      if (!res.ok) return false;

      const data = await res.json();
      const novoToken = extractToken(data);
      if (!novoToken) return false;

      const store = currentStorage();
      store.setItem(TOKEN_KEY, novoToken);
      const novoRefresh = extractRefresh(data);
      if (novoRefresh) store.setItem(REFRESH_KEY, novoRefresh);

      authToken = novoToken;
      return true;
    } catch {
      return false;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}

/* ══════════════════════════════════════
   HELPER: fetch com autenticação
══════════════════════════════════════ */
async function apiFetch(path, options = {}, _retry = false) {
  // Rotas de autenticação (login/registro/refresh) não passam pela lógica de "sessão expirada"
  const isAuthPath = path.startsWith(ENDPOINTS.auth.prefixo);

  // 1. Busca o token mais recente (localStorage ou sessionStorage)
  const token = readAuth(TOKEN_KEY) || authToken;

  // 2. Prepara os cabeçalhos
  const headers = { 'Content-Type': 'application/json', ...options.headers };

  // 3. Se houver token, adiciona no formato Bearer
  if (token && !isAuthPath) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  // 4. Dispara a requisição
  const res = await fetch(`${API}${path}`, { cache: 'no-store', ...options, headers });

  // 5. Se o Spring Security barrar (401 ou 403): tenta renovar com o refresh token;
  //    se não der, desloga o usuário
  if (!isAuthPath && (res.status === 401 || res.status === 403)) {
    if (!_retry && readAuth(REFRESH_KEY)) {
      const renovou = await refreshAccessToken();
      if (renovou) return apiFetch(path, options, true);
    }
    doLogout();
    throw new Error('Sessão expirada. Faça login novamente.');
  }

  // 6. Extrai o JSON (mantido para não quebrar o resto do seu código)
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}

  if (!res.ok) {
    const msg = data?.message || data?.erro || `Erro ${res.status}`;
    throw new Error(msg);
  }

  return data;
}

/* ══════════════════════════════════════
   AUTH
══════════════════════════════════════ */
function showLogin() {
  document.getElementById('loginForm').style.display = 'block';
  document.getElementById('registerForm').style.display = 'none';
}
function showRegister() {
  document.getElementById('loginForm').style.display = 'none';
  document.getElementById('registerForm').style.display = 'block';
}

function limparCPF(valor) {
  return (valor || '').replace(/\D/g, ''); // remove tudo que não é número
}

// Guarda a sessão a partir da resposta do backend (TokenResponseDTO)
function establishSession(data, remember) {
  const token   = extractToken(data);
  const refresh = remember ? extractRefresh(data) : null;
  authToken = token;
  saveSession(token, refresh, sanitizeUser(data), remember);
}

async function doLogin() {
  const email = document.getElementById('loginEmail').value.trim();
  const senha = document.getElementById('loginPassword').value;
  const rememberMe = document.getElementById('loginRememberMe').checked;
  const errEl = document.getElementById('loginError');
  errEl.innerHTML = '';

  if (!email || !senha) {
    errEl.innerHTML = '<div class="alert alert-error">Preencha todos os campos.</div>';
    return;
  }

  try {
    const data = await apiFetch(ENDPOINTS.auth.login, {
      method: 'POST',
      body: JSON.stringify({ email, senha, rememberMe })
    });

    establishSession(data, rememberMe);
    loginSuccess(data);
  } catch (err) {
    errEl.innerHTML = `<div class="alert alert-error">${err.message || 'E-mail ou senha incorretos.'}</div>`;
  }
}

async function doRegister() {
  const nome    = document.getElementById('regNome').value.trim();
  const email   = document.getElementById('regEmail').value.trim();
  const cpf = limparCPF(document.getElementById('regCpf').value);
  const senha   = document.getElementById('regSenha').value;
  const confirm = document.getElementById('regConfirm').value;
  const errEl   = document.getElementById('registerError');
  errEl.innerHTML = '';

  if (!nome || !email || !cpf || !senha) {
    errEl.innerHTML = '<div class="alert alert-error">Preencha todos os campos.</div>';
    return;
  }
  if (senha !== confirm) {
    errEl.innerHTML = '<div class="alert alert-error">As senhas não conferem.</div>';
    return;
  }
  if (senha.length < 6) {
    errEl.innerHTML = '<div class="alert alert-error">Senha deve ter no mínimo 6 caracteres.</div>';
    return;
  }

  try {
    const data = await apiFetch(ENDPOINTS.auth.register, {
      method: 'POST',
      body: JSON.stringify({ nome, email, cpf, senha })
    });

    // Cadastro novo: sessão só dura enquanto a aba estiver aberta
    establishSession(data, false);
    loginSuccess(data);
  } catch (err) {
    errEl.innerHTML = `<div class="alert alert-error">${err.message || 'Erro ao criar conta.'}</div>`;
  }
}

// opts.silent = true → não mostra o toast de boas-vindas (usado ao restaurar sessão)
function loginSuccess(user, opts = {}) {
  state.currentUser = user;
  document.getElementById('authScreen').classList.add('hidden');
  document.getElementById('mainApp').classList.remove('hidden');

  const nome = user.nome || user.name || 'Usuário';
  const initials = nome.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase();
  document.getElementById('avatarInit').textContent = initials;
  document.getElementById('userNameDisplay').textContent = nome;

  loadAll();
  iniciarAutoRefresh();
  if (!opts.silent) showToast('success', `Bem-vindo, ${nome.split(' ')[0]}! 👋`);
}

function doLogout() {
  pararAutoRefresh();
  authToken = null;
  state.currentUser = null;
  state.clientes = [];
  state.produtos = [];
  state.pedidos = [];

  paginacao.clientes.pagina = 0;
  paginacao.produtos.pagina = 0;
  paginacao.pedidos.pagina = 0;

  produtoBuscaAtiva = false;
  produtoSearchTermoAtual = '';
  clienteBuscaAtiva = false;
  clienteSearchTermoAtual = '';
  pedidoBuscaAtiva = false;
  pedidoSearchTermoAtual = '';

  clearSession();
  document.getElementById('mainApp').classList.add('hidden');
  document.getElementById('authScreen').classList.remove('hidden');
  document.getElementById('loginEmail').value = '';
  document.getElementById('loginPassword').value = '';
  document.getElementById('loginRememberMe').checked = false;
  showLogin();
}

/* ══════════════════════════════════════
   CARREGAMENTO PAGINADO (API)
══════════════════════════════════════ */

// Busca uma página específica de uma entidade ('clientes' | 'produtos' | 'pedidos')
async function carregarPagina(entidade, silencioso = false) {
  const p = paginacao[entidade];
  const endpoint = ENDPOINTS[entidade].listar;

  try {
    const dados = await apiFetch(`${endpoint}?page=${p.pagina}&size=${p.tamanho}`);

    // Compatível tanto com Page<T> do Spring quanto com array puro
    const conteudo = Array.isArray(dados) ? dados : (dados.content || dados.data || []);
    state[entidade] = conteudo;

    if (!Array.isArray(dados)) {
      // Resposta paginada do Spring (Page<T>)
      p.totalPaginas = dados.totalPages ?? 0;
      atualizarControlesPaginacao(entidade, dados);
    } else {
      // Fallback: backend não pagina, esconde os controles
      p.totalPaginas = 1;
      atualizarControlesPaginacao(entidade, { number: 0, totalPages: 1, first: true, last: true });
    }
  } catch (err) {
    if (silencioso) return;
    state[entidade] = [];
    showToast('error', `Erro ao carregar ${entidade}`);
  }
}

/* ── Busca paginada de produtos por nome/sku (backend) ── */
async function carregarBuscaProdutos(silencioso = false) {
  const p = paginacao.produtos;
  try {
    const qs = new URLSearchParams({
      nome: produtoSearchTermoAtual,
      sku: produtoSearchTermoAtual,
      page: p.pagina,
      size: p.tamanho
    });

    const dados = await apiFetch(`${ENDPOINTS.produtos.buscar}?${qs.toString()}`);
    const conteudo = Array.isArray(dados) ? dados : (dados.content || dados.data || []);
    state.produtos = conteudo;

    if (!Array.isArray(dados)) {
      p.totalPaginas = dados.totalPages ?? 0;
      atualizarControlesPaginacao('produtos', dados);
    } else {
      p.totalPaginas = 1;
      atualizarControlesPaginacao('produtos', { number: 0, totalPages: 1, first: true, last: true });
    }

    const semResultado = document.getElementById('semResultadoProdutos');
    if (semResultado) semResultado.classList.toggle('hidden', conteudo.length > 0);
  } catch (err) {
    if (silencioso) return;
    state.produtos = [];
    showToast('error', 'Erro ao buscar produtos');
  }
}

/* ── Busca paginada de clientes (backend) ── */
async function carregarBuscaClientes(silencioso = false) {
  const p = paginacao.clientes;
  try {
    const qs = new URLSearchParams({
      cnpj: clienteSearchTermoAtual,
      nome: clienteSearchTermoAtual,
      cpf: clienteSearchTermoAtual,
      page: p.pagina,
      size: p.tamanho
    });

    const dados = await apiFetch(`${ENDPOINTS.clientes.buscar}?${qs.toString()}`);
    const conteudo = Array.isArray(dados) ? dados : (dados.content || dados.data || []);
    state.clientes = conteudo;

    if (!Array.isArray(dados)) {
      p.totalPaginas = dados.totalPages ?? 0;
      atualizarControlesPaginacao('clientes', dados);
    } else {
      p.totalPaginas = 1;
      atualizarControlesPaginacao('clientes', { number: 0, totalPages: 1, first: true, last: true });
    }

    const semResultado = document.getElementById('semResultadoClientes');
    if (semResultado) semResultado.classList.toggle('hidden', conteudo.length > 0);
  } catch (err) {
    if (silencioso) return;
    state.clientes = [];
    showToast('error', 'Erro ao buscar clientes');
  }
}

/* ── Busca paginada de pedidos (backend) ── */
async function carregarBuscaPedidos(silencioso = false) {
  const p = paginacao.pedidos;
  try {
    const qs = new URLSearchParams({
      nome: pedidoSearchTermoAtual,
      cnpj: pedidoSearchTermoAtual,
      cpf: pedidoSearchTermoAtual,
      page: p.pagina,
      size: p.tamanho
    });

    const dados = await apiFetch(`${ENDPOINTS.pedidos.buscar}?${qs.toString()}`);
    const conteudo = Array.isArray(dados) ? dados : (dados.content || dados.data || []);
    state.pedidos = conteudo;

    if (!Array.isArray(dados)) {
      p.totalPaginas = dados.totalPages ?? 0;
      atualizarControlesPaginacao('pedidos', dados);
    } else {
      p.totalPaginas = 1;
      atualizarControlesPaginacao('pedidos', { number: 0, totalPages: 1, first: true, last: true });
    }

    const semResultado = document.getElementById('semResultadoPedidos');
    if (semResultado) semResultado.classList.toggle('hidden', conteudo.length > 0);
  } catch (err) {
    if (silencioso) return;
    state.pedidos = [];
    showToast('error', 'Erro ao buscar pedidos');
  }
}

function atualizarControlesPaginacao(entidade, dados) {
  paginacao[entidade].totalElementos = dados.totalElements ?? state[entidade].length;
  renderPaginacao(entidade);
}

/* ── Componente de paginação (renderizado dinamicamente) ── */
function renderPaginacao(entidade) {
  const container = document.getElementById(`paginacao-${entidade}`);
  if (!container) return;

  const p = paginacao[entidade];
  const paginaAtual  = p.pagina;
  const totalPaginas = p.totalPaginas || 1;

  if (totalPaginas <= 1) {
    container.innerHTML = '';
    return;
  }

  const inicio = paginaAtual * p.tamanho + 1;
  const fim    = Math.min(inicio + p.tamanho - 1, p.totalElementos);

  const paginas = gerarRangePaginas(paginaAtual, totalPaginas);

  const botoesNumeros = paginas.map(pg => {
    if (pg === '...') {
      return `<span class="pg-ellipsis">···</span>`;
    }
    const ativo = pg === paginaAtual;
    return `<button class="pg-num ${ativo ? 'active' : ''}" ${ativo ? 'disabled' : ''} onclick="irParaPagina('${entidade}', ${pg})">${pg + 1}</button>`;
  }).join('');

  container.innerHTML = `
    <div class="paginacao-bar">
      <span class="pg-info">${p.totalElementos ? `Mostrando ${inicio}–${fim} de ${p.totalElementos}` : ''}</span>
      <div class="pg-controles">
        <button class="pg-nav" ${paginaAtual === 0 ? 'disabled' : ''} onclick="mudarPagina('${entidade}', -1)" title="Página anterior">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M15 18l-6-6 6-6"/></svg>
        </button>
        <div class="pg-numeros">${botoesNumeros}</div>
        <button class="pg-nav" ${paginaAtual >= totalPaginas - 1 ? 'disabled' : ''} onclick="mudarPagina('${entidade}', 1)" title="Próxima página">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M9 18l6-6-6-6"/></svg>
        </button>
      </div>
    </div>
  `;
}

function gerarRangePaginas(atual, total) {
  const janela = 1;
  const paginas = [];

  for (let i = 0; i < total; i++) {
    const ehExtremidade = i === 0 || i === total - 1;
    const ehVizinha = Math.abs(i - atual) <= janela;

    if (ehExtremidade || ehVizinha) {
      paginas.push(i);
    } else if (paginas[paginas.length - 1] !== '...') {
      paginas.push('...');
    }
  }
  return paginas;
}

async function irParaPagina(entidade, numeroPagina) {
  const p = paginacao[entidade];
  if (numeroPagina === p.pagina || numeroPagina < 0 || numeroPagina >= p.totalPaginas) return;

  p.pagina = numeroPagina;

  if (entidade === 'produtos' && produtoBuscaAtiva) {
    await carregarBuscaProdutos();
  } else if (entidade === 'clientes' && clienteBuscaAtiva) {
    await carregarBuscaClientes();
  } else if (entidade === 'pedidos' && pedidoBuscaAtiva) {
    await carregarBuscaPedidos();
  } else {
    await carregarPagina(entidade);
  }
  rerenderTabela(entidade);
}

async function mudarPagina(entidade, direcao) {
  const p = paginacao[entidade];
  const novaPagina = p.pagina + direcao;

  if (novaPagina < 0 || novaPagina >= p.totalPaginas) return;

  p.pagina = novaPagina;

  if (entidade === 'produtos' && produtoBuscaAtiva) {
    await carregarBuscaProdutos();
  } else if (entidade === 'clientes' && clienteBuscaAtiva) {
    await carregarBuscaClientes();
  } else if (entidade === 'pedidos' && pedidoBuscaAtiva) {
    await carregarBuscaPedidos();
  } else {
    await carregarPagina(entidade);
  }
  rerenderTabela(entidade);
}

function rerenderTabela(entidade) {
  if (entidade === 'clientes') renderClientes();
  if (entidade === 'produtos') renderProdutos();
  if (entidade === 'pedidos')  renderPedidos();
  renderDashboard();
}

/* ══════════════════════════════════════
   ATUALIZAÇÃO AUTOMÁTICA (polling)
   Recarrega os dados a cada AUTO_REFRESH_MS enquanto o usuário
   está logado e a aba está visível.
══════════════════════════════════════ */
const AUTO_REFRESH_MS = 15000;
let autoRefreshTimer = null;
let atualizandoAuto = false;

async function atualizarDadosSilencioso() {
  if (atualizandoAuto || document.hidden || !state.currentUser || criandoPedido) return;
  // Não redesenha enquanto o usuário usa um modal ou um select
  if (document.querySelector('.modal-overlay.open')) return;
  if (document.activeElement && document.activeElement.tagName === 'SELECT') return;

  atualizandoAuto = true;
  try {
    await Promise.all([
      pedidoBuscaAtiva  ? carregarBuscaPedidos(true)  : carregarPagina('pedidos', true),
      produtoBuscaAtiva ? carregarBuscaProdutos(true) : carregarPagina('produtos', true),
      clienteBuscaAtiva ? carregarBuscaClientes(true) : carregarPagina('clientes', true)
    ]);
    if (state.currentUser) renderAll();
  } finally {
    atualizandoAuto = false;
  }
}

function iniciarAutoRefresh() {
  pararAutoRefresh();
  autoRefreshTimer = setInterval(atualizarDadosSilencioso, AUTO_REFRESH_MS);
}
function pararAutoRefresh() {
  clearInterval(autoRefreshTimer);
  autoRefreshTimer = null;
}

// Ao voltar para a aba, atualiza na hora
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) atualizarDadosSilencioso();
});

async function loadAll() {
  await Promise.all([
    carregarPagina('clientes'),
    carregarPagina('produtos'),
    carregarPagina('pedidos')
  ]);

  renderAll();
}

/* ══════════════════════════════════════
   NAVIGATION
══════════════════════════════════════ */
function goPage(page, el) {
  document.querySelectorAll('[data-page]').forEach(p => p.classList.remove('active'));
  document.querySelector(`[data-page="${page}"]`).classList.add('active');
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  el.classList.add('active');
  const titles = { dashboard:'Dashboard', pedidos:'Pedidos', produtos:'Produtos', clientes:'Clientes' };
  document.getElementById('pageTitle').textContent = titles[page] || page;
}

/* ══════════════════════════════════════
   MODALS
══════════════════════════════════════ */
function openModal(id) {
  if (id === 'modalNovoPedido') populatePedidoSelects();
  document.getElementById(id).classList.add('open');
}
function closeModal(id) {
  document.getElementById(id).classList.remove('open');
  if (id === 'modalNovoPedido') { state.cart = []; renderCart(); }
  if (id === 'modalNovoProduto') { resetProdutoForm(); }
  if (id === 'modalNovoCliente') { resetClienteForm(); }
}
document.addEventListener('click', e => {
  if (e.target.classList.contains('modal-overlay')) {
    if (e.target.id === 'modalConfirmacao') {
      cancelarConfirmacao();
      return;
    }
    if (e.target.id === 'modalNovoPedido' && criandoPedido) {
      return;
    }
    e.target.classList.remove('open');
    state.cart = [];
    renderCart();
  }
});

/* ══════════════════════════════════════
   MODAL DE CONFIRMAÇÃO (genérico)
══════════════════════════════════════ */
let confirmacaoCallbackOk = null;
let confirmacaoCallbackCancel = null;

function abrirConfirmacao(titulo, mensagem, onConfirmar, variante = 'danger', onCancelar = null) {
  document.getElementById('confirmTitulo').textContent = titulo;
  document.getElementById('confirmMensagem').textContent = mensagem;

  const btnOk = document.getElementById('confirmBotaoOk');
  btnOk.className = variante === 'primary' ? 'btn btn-primary' : 'btn btn-danger';

  confirmacaoCallbackOk = onConfirmar;
  confirmacaoCallbackCancel = onCancelar;

  openModal('modalConfirmacao');
}

function cancelarConfirmacao() {
  const cb = confirmacaoCallbackCancel;
  confirmacaoCallbackOk = null;
  confirmacaoCallbackCancel = null;
  document.getElementById('modalConfirmacao').classList.remove('open');
  if (cb) cb();
}

function confirmarAcao() {
  const cb = confirmacaoCallbackOk;
  confirmacaoCallbackOk = null;
  confirmacaoCallbackCancel = null;
  document.getElementById('modalConfirmacao').classList.remove('open');
  if (cb) cb();
}

/* ══════════════════════════════════════
   TOAST
══════════════════════════════════════ */
function showToast(type, msg) {
  const c = document.getElementById('toastContainer');
  const t = document.createElement('div');
  t.className = `toast ${type}`;
  const icon = type === 'success' ? '✓' : '✕';
  t.innerHTML = `<span style="color:${type==='success'?'var(--green)':'var(--red)'}">${icon}</span> ${msg}`;
  c.appendChild(t);
  setTimeout(() => t.remove(), 3500);
}

/* ══════════════════════════════════════
   MASKS — CPF / CNPJ / CEP
══════════════════════════════════════ */
function maskCPF(el) {
  let v = el.value.replace(/\D/g, '');
  if (v.length > 11) v = v.slice(0, 11);
  v = v.replace(/(\d{3})(\d)/, '$1.$2');
  v = v.replace(/(\d{3})(\d)/, '$1.$2');
  v = v.replace(/(\d{3})(\d{1,2})$/, '$1-$2');
  el.value = v;
}

function maskCNPJ(el) {
  let v = el.value.replace(/\D/g, '');
  if (v.length > 14) v = v.slice(0, 14);
  v = v.replace(/(\d{2})(\d)/, '$1.$2');
  v = v.replace(/(\d{3})(\d)/, '$1.$2');
  v = v.replace(/(\d{3})(\d)/, '$1/$2');
  v = v.replace(/(\d{4})(\d{1,2})$/, '$1-$2');
  el.value = v;
}

function maskCEP(el) {
  let v = el.value.replace(/\D/g, '');
  if (v.length > 8) v = v.slice(0, 8);
  v = v.replace(/(\d{5})(\d)/, '$1-$2');
  el.value = v;

  if (v.replace(/\D/g, '').length === 8) {
    buscarCEP(el);
  }
}

async function buscarCEP(el) {
  const cepLimpo = el.value.replace(/\D/g, '');
  if (cepLimpo.length !== 8) return;

  el.disabled = true;

  try {
    const res = await fetch(`https://viacep.com.br/ws/${cepLimpo}/json/`);
    const dados = await res.json();

    if (dados.erro) {
      showToast('error', 'CEP não encontrado');
      return;
    }

    preencherEnderecoCliente(dados);
    showToast('success', 'Endereço preenchido automaticamente!');
  } catch (err) {
    showToast('error', 'Erro ao buscar CEP');
  } finally {
    el.disabled = false;
  }
}

function preencherEnderecoCliente(dados) {
  const campos = {
    cliLogradouro: dados.logradouro,
    cliComplemento: dados.complemento,
    cliBairro: dados.bairro,
    cliLocalidade: dados.localidade,
    cliUf: dados.uf,
    cliEstado: dados.estado,
    cliRegiao: dados.regiao
  };

  Object.entries(campos).forEach(([id, valor]) => {
    const el = document.getElementById(id);
    if (el) el.value = valor || '';
  });

  const logradouroEl = document.getElementById('cliLogradouro');
  if (logradouroEl) logradouroEl.focus();
}

function maskDocumento(el) {
  if (tipoClienteAtual === 'CNPJ') maskCNPJ(el);
  else maskCPF(el);
}

/* ══════════════════════════════════════
   CLIENTES
══════════════════════════════════════ */
function toggleTipoCliente(tipo, el) {
  tipoClienteAtual = tipo;

  document.querySelectorAll('#tipoClienteTabs .tab').forEach(t => t.classList.remove('active'));
  if (el) el.classList.add('active');

  const nomeLabel = document.getElementById('cliNomeLabel');
  const nomeInput = document.getElementById('cliNome');
  const docLabel  = document.getElementById('cliDocLabel');
  const docInput  = document.getElementById('cliDocumento');

  docInput.value = '';

  if (tipo === 'CNPJ') {
    nomeLabel.textContent = 'Nome da empresa/Fantasia';
    nomeInput.placeholder = 'Empresa Exemplo Ltda';
    docLabel.textContent = 'CNPJ';
    docInput.placeholder = '00.000.000/0000-00';
    docInput.maxLength = 18;
  } else {
    nomeLabel.textContent = 'Nome completo';
    nomeInput.placeholder = 'João da Silva';
    docLabel.textContent = 'CPF';
    docInput.placeholder = '000.000.000-00';
    docInput.maxLength = 14;
  }
}

function resetClienteForm() {
  [
    'cliNome', 'cliEmail', 'cliDocumento',
    'cliCep', 'cliLogradouro', 'cliComplemento', 'cliBairro',
    'cliLocalidade', 'cliUf', 'cliEstado', 'cliRegiao'
  ].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });

  const tabCpf = document.querySelector('#tipoClienteTabs .tab[data-tipo="CPF"]');
  toggleTipoCliente('CPF', tabCpf);
}

async function criarCliente() {
  const nome      = document.getElementById('cliNome').value.trim();
  const email     = document.getElementById('cliEmail').value.trim();
  const documento = limparCPF(document.getElementById('cliDocumento').value);

  const endereco = {
    cep: document.getElementById('cliCep').value.trim(),
    logradouro: document.getElementById('cliLogradouro').value.trim(),
    complemento: document.getElementById('cliComplemento').value.trim(),
    bairro: document.getElementById('cliBairro').value.trim(),
    localidade: document.getElementById('cliLocalidade').value.trim(),
    uf: document.getElementById('cliUf').value.trim(),
    estado: document.getElementById('cliEstado').value.trim(),
    regiao: document.getElementById('cliRegiao').value.trim()
  };

  if (!nome || !email || !documento) {
    showToast('error', 'Preencha todos os campos obrigatórios');
    return;
  }

  const tamanhoEsperado = tipoClienteAtual === 'CNPJ' ? 14 : 11;
  if (documento.length !== tamanhoEsperado) {
    showToast('error', `${tipoClienteAtual} inválido: informe ${tamanhoEsperado} dígitos.`);
    return;
  }

  const payload = tipoClienteAtual === 'CNPJ'
    ? { nome, email, tipoPessoa: 'PESSOA_JURIDICA', cpf: null, cnpj: documento, endereco }
    : { nome, email, tipoPessoa: 'PESSOA_FISICA', cpf: documento, cnpj: null, endereco };

  try {
    await apiFetch(ENDPOINTS.clientes.cadastrar, {
      method: 'POST',
      body: JSON.stringify(payload)
    });

    paginacao.clientes.pagina = 0;

    if (clienteBuscaAtiva) {
      await carregarBuscaClientes();
    } else {
      await carregarPagina('clientes');
    }

    closeModal('modalNovoCliente');
    renderAll();
    resetClienteForm();
    showToast('success', 'Cliente cadastrado com sucesso!');
  } catch (err) {
    showToast('error', err.message || 'Erro ao cadastrar cliente');
  }
}

function renderClientes() {
  const tbody = document.getElementById('tabelaClientes');
  if (!state.clientes.length) {
    tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--text3);padding:40px">Nenhum cliente cadastrado</td></tr>';
    return;
  }
  tbody.innerHTML = state.clientes.map(c => {
    const id       = c.id;
    const nome     = c.nome || c.name || '';
    const email    = c.email || '';
    const doc      = c.cpf || c.cnpj || '';
    const cadastro = c.dataCadastro || c.createdAt || '';
    return `
    <tr>
      <td><span class="primary">${nome}</span></td>
      <td>${email}</td>
      <td>${doc}</td>
      <td>${cadastro ? cadastro.split('T')[0] : ''}</td>
      <td>
        <div style="display:flex;gap:6px">
          <button class="btn btn-ghost btn-sm" onclick="editarCliente(${id})">Alterar</button>
          <button class="btn btn-danger btn-sm" onclick="removeCliente(${id})">Remover</button>
        </div>
      </td>
    </tr>`;
  }).join('');
}

function editarCliente(id) {
  const cli = state.clientes.find(c => String(c.id) === String(id));
  if (!cli) return;

  document.getElementById('editCliId').value    = cli.id;
  document.getElementById('editCliNome').value  = cli.nome || cli.name || '';
  document.getElementById('editCliCpf').value   = cli.cpf || cli.cnpj || '';
  document.getElementById('editCliEmail').value = cli.email || '';

  openModal('modalEditarCliente');
}

async function salvarEmailCliente() {
  const id    = document.getElementById('editCliId').value;
  const email = document.getElementById('editCliEmail').value.trim();

  if (!email) { showToast('error', 'Informe um e-mail válido'); return; }

  try {
    await apiFetch(ENDPOINTS.clientes.editarEmail(id), {
      method: 'PATCH',
      body: JSON.stringify({ id: parseInt(id), email })
    });

    if (clienteBuscaAtiva) {
      await carregarBuscaClientes();
    } else {
      await carregarPagina('clientes');
    }

    closeModal('modalEditarCliente');
    renderAll();
    showToast('success', 'E-mail atualizado com sucesso!');
  } catch (err) {
    showToast('error', err.message || 'Erro ao atualizar e-mail');
  }
}

function removeCliente(id) {
  const cli = state.clientes.find(c => String(c.id) === String(id));
  const nome = cli ? (cli.nome || cli.name) : '';

  abrirConfirmacao(
    'Remover cliente',
    `Tem certeza que deseja remover${nome ? ` "${nome}"` : ' este cliente'}? Essa ação não pode ser desfeita.`,
    () => executarRemoverCliente(id),
    'danger'
  );
}

async function executarRemoverCliente(id) {
  try {
    await apiFetch(ENDPOINTS.clientes.remover(id), { method: 'DELETE' });

    if (state.clientes.length === 1 && paginacao.clientes.pagina > 0) {
      paginacao.clientes.pagina -= 1;
    }

    if (clienteBuscaAtiva) {
      await carregarBuscaClientes();
    } else {
      await carregarPagina('clientes');
    }

    renderAll();
    showToast('success', 'Cliente removido.');
  } catch (err) {
    showToast('error', err.message || 'Erro ao remover cliente');
  }
}

function onClienteSearchInput(termo) {
  clearTimeout(clienteSearchDebounceTimer);
  clienteSearchDebounceTimer = setTimeout(() => executarBuscaCliente(termo), 300);
}

async function executarBuscaCliente(termoBruto) {
  const termo = (termoBruto || '').trim();

  if (!termo) {
    clienteBuscaAtiva = false;
    clienteSearchTermoAtual = '';
    paginacao.clientes.pagina = 0;
    await carregarPagina('clientes');
    rerenderTabela('clientes');
    const semResultado = document.getElementById('semResultadoClientes');
    if (semResultado) semResultado.classList.add('hidden');
    return;
  }

  clienteBuscaAtiva = true;
  clienteSearchTermoAtual = termo;
  paginacao.clientes.pagina = 0;
  await carregarBuscaClientes();
  rerenderTabela('clientes');
}


/* ══════════════════════════════════════
   PRODUTOS
══════════════════════════════════════ */
function resetProdutoForm() {
  editingProdutoId = null;
  document.getElementById('produtoModalTitle').textContent = 'Novo Produto';
  document.getElementById('btnSalvarProduto').textContent = 'Salvar Produto';
  ['prodNome','prodPreco','prodEstoque','prodSku','prodCategoria','prodMarca']
    .forEach(id => document.getElementById(id).value = '');
}

function editarProduto(id) {
  const prod = state.produtos.find(p => String(p.id) === String(id));
  if (!prod) return;

  editingProdutoId = id;
  document.getElementById('produtoModalTitle').textContent = 'Alterar Produto';
  document.getElementById('btnSalvarProduto').textContent = 'Salvar Alterações';

  document.getElementById('prodNome').value      = getProdutoNome(prod);
  document.getElementById('prodSku').value        = prod.sku || '';
  document.getElementById('prodPreco').value      = getProdutoPreco(prod);
  document.getElementById('prodEstoque').value    = getProdutoEstoque(prod);
  document.getElementById('prodCategoria').value  = prod.categoria || '';
  document.getElementById('prodMarca').value      = prod.marca || '';

  openModal('modalNovoProduto');
}

async function criarProduto() {
  const nome = document.getElementById('prodNome').value.trim();
  const sku  = document.getElementById('prodSku').value.trim();
  const preco = parseFloat(document.getElementById('prodPreco').value);
  const marca = document.getElementById('prodMarca').value.trim();
  const quantidadeEstoque = parseInt(document.getElementById('prodEstoque').value);
  const categoria = document.getElementById('prodCategoria').value.trim();

  if (!nome || isNaN(preco) || isNaN(quantidadeEstoque)) {
    showToast('error', 'Preencha todos os campos corretamente');
    return;
  }
  if (preco <= 0) { showToast('error', 'Preço deve ser maior que zero'); return; }

  const payload = { nome, sku, preco, marca, quantidadeEstoque, categoria };

  try {
    if (editingProdutoId) {
      await apiFetch(ENDPOINTS.produtos.editar(editingProdutoId), {
        method: 'PUT',
        body: JSON.stringify(payload)
      });

      if (produtoBuscaAtiva) {
        await carregarBuscaProdutos();
      } else {
        await carregarPagina('produtos');
      }

      closeModal('modalNovoProduto');
      renderAll();
      showToast('success', 'Produto atualizado!');
    } else {
      await apiFetch(ENDPOINTS.produtos.cadastrar, {
        method: 'POST',
        body: JSON.stringify(payload)
      });

      paginacao.produtos.pagina = 0;
      if (produtoBuscaAtiva) {
        await carregarBuscaProdutos();
      } else {
        await carregarPagina('produtos');
      }

      closeModal('modalNovoProduto');
      renderAll();
      showToast('success', 'Produto cadastrado!');
    }

    resetProdutoForm();
  } catch (err) {
    showToast('error', err.message || 'Erro ao salvar produto');
  }
}

function renderProdutos() {
  const tbody = document.getElementById('tabelaProdutos');
  if (!state.produtos.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--text3);padding:40px">Nenhum produto cadastrado</td></tr>';
    return;
  }
  tbody.innerHTML = state.produtos.map(p => {
    const nome      = p.nome || p.name || '';
    const sku       = p.sku || '—';
    const categoria = p.categoria || '—';
    const marca     = p.marca || '—';
    const preco     = p.preco || p.price || 0;
    const estoque   = p.quantidadeEstoque ?? p.qtdEstoque ?? p.estoque ?? p.quantity ?? 0;
    return `
    <tr>
      <td><span class="primary">${nome}</span></td>
      <td>${sku}</td>
      <td>R$ ${Number(preco).toFixed(2)}</td>
      <td>${marca}</td>
      <td>${estoque}</td>
      <td>${categoria}</td>
      <td>
        <div style="display:flex;gap:6px">
          <button class="btn btn-ghost btn-sm" onclick="editarProduto('${p.id}')">Alterar</button>
          <button class="btn btn-danger btn-sm" onclick="removeProduto('${p.id}')">Remover</button>
        </div>
      </td>
    </tr>`;
  }).join('');
}

function removeProduto(id) {
  const prod = state.produtos.find(p => String(p.id) === String(id));
  const nome = prod ? getProdutoNome(prod) : '';

  abrirConfirmacao(
    'Remover produto',
    `Tem certeza que deseja remover${nome ? ` "${nome}"` : ' este produto'}? Essa ação não pode ser desfeita.`,
    () => executarRemoverProduto(id),
    'danger'
  );
}

async function executarRemoverProduto(id) {
  try {
    await apiFetch(ENDPOINTS.produtos.remover(id), { method: 'DELETE' });

    if (state.produtos.length === 1 && paginacao.produtos.pagina > 0) {
      paginacao.produtos.pagina -= 1;
    }
    if (produtoBuscaAtiva) {
      await carregarBuscaProdutos();
    } else {
      await carregarPagina('produtos');
    }

    renderAll();
    showToast('success', 'Produto removido.');
  } catch (err) {
    showToast('error', err.message || 'Erro ao remover produto');
  }
}

function onProdutoSearchInput(termo) {
  clearTimeout(produtoSearchDebounceTimer);
  produtoSearchDebounceTimer = setTimeout(() => executarBuscaProduto(termo), 300);
}

async function executarBuscaProduto(termoBruto) {
  const termo = (termoBruto || '').trim();

  if (!termo) {
    produtoBuscaAtiva = false;
    produtoSearchTermoAtual = '';
    paginacao.produtos.pagina = 0;
    await carregarPagina('produtos');
    rerenderTabela('produtos');
    const semResultado = document.getElementById('semResultadoProdutos');
    if (semResultado) semResultado.classList.add('hidden');
    return;
  }

  produtoBuscaAtiva = true;
  produtoSearchTermoAtual = termo;
  paginacao.produtos.pagina = 0;
  await carregarBuscaProdutos();
  rerenderTabela('produtos');
}

/* ══════════════════════════════════════
   PEDIDOS
══════════════════════════════════════ */
function getProdutoEstoque(p) {
  return p.quantidadeEstoque ?? p.qtdEstoque ?? p.estoque ?? p.quantity ?? 0;
}
function getProdutoPreco(p) {
  return p.preco || p.price || 0;
}
function getProdutoNome(p) {
  return p.nome || p.name || '';
}

function onPedidoSearchInput(termo) {
  clearTimeout(pedidoSearchDebounceTimer);
  pedidoSearchDebounceTimer = setTimeout(() => executarBuscaPedido(termo), 300);
}

async function executarBuscaPedido(termoBruto) {
  const termo = (termoBruto || '').trim();

  if (!termo) {
    pedidoBuscaAtiva = false;
    pedidoSearchTermoAtual = '';
    paginacao.pedidos.pagina = 0;
    await carregarPagina('pedidos');
    rerenderTabela('pedidos');
    const semResultado = document.getElementById('semResultadoPedidos');
    if (semResultado) semResultado.classList.add('hidden');
    return;
  }

  pedidoBuscaAtiva = true;
  pedidoSearchTermoAtual = termo;
  paginacao.pedidos.pagina = 0;
  await carregarBuscaPedidos();
  rerenderTabela('pedidos');
}

let clienteBuscaTimer = null;
let produtoBuscaTimer = null;
let pedidoClienteSelecionado = null;
let pedidoProdutoSelecionado = null;
let pedidoClientesResultado = [];
let pedidoProdutosResultado = [];

const norm = s => (s || '').trim().toLowerCase();

function populatePedidoSelects() {
  pedidoClienteSelecionado = null;
  pedidoProdutoSelecionado = null;
  pedidoClientesResultado = [];
  pedidoProdutosResultado = [];

  const clienteBusca = document.getElementById('pedidoClienteBusca');
  const produtoBusca = document.getElementById('pedidoProdutoBusca');
  if (clienteBusca) clienteBusca.value = '';
  document.getElementById('pedidoClienteId').value = '';
  if (produtoBusca) produtoBusca.value = '';
  document.getElementById('pedidoProdutoId').value = '';
  fecharListaAutocomplete('pedidoClienteLista');
  fecharListaAutocomplete('pedidoProdutoLista');

  state.cart = [];
  renderCart();
}

function buscarClientePedido(termo) {
  if (pedidoClienteSelecionado && norm(pedidoClienteSelecionado.nome) !== norm(termo)) {
    pedidoClienteSelecionado = null;
    document.getElementById('pedidoClienteId').value = '';
  }
  clearTimeout(clienteBuscaTimer);
  clienteBuscaTimer = setTimeout(() => executarBuscaClientePedido(termo), 300);
}

async function executarBuscaClientePedido(termoBruto) {
  const lista = document.getElementById('pedidoClienteLista');
  const termo = (termoBruto || '').trim();

  if (!termo) {
    lista.innerHTML = '<div class="autocomplete-vazio">Digite para buscar um cliente</div>';
    lista.classList.remove('hidden');
    return;
  }

  const qs = new URLSearchParams({ termo: termo, page: 0, size: 8 });

  try {
    const dados = await apiFetch(`${ENDPOINTS.clientes.buscar}?${qs.toString()}`);

    if (document.getElementById('pedidoClienteBusca').value.trim() !== termo) return;

    pedidoClientesResultado = Array.isArray(dados) ? dados : (dados.content || []);

    lista.innerHTML = pedidoClientesResultado.length
      ? pedidoClientesResultado.map(c => `
          <div class="autocomplete-item" onclick="selecionarClientePedido(${c.id})">
            <span class="ac-titulo">${c.nome || ''}</span>
            <span class="ac-sub">${c.cpf || c.cnpj || c.email || ''}</span>
          </div>`).join('')
      : '<div class="autocomplete-vazio">Nenhum cliente encontrado</div>';
  } catch (err) {
    lista.innerHTML = '<div class="autocomplete-vazio">Erro ao buscar clientes</div>';
  }
  lista.classList.remove('hidden');
}

function selecionarClientePedido(id) {
  const cli = pedidoClientesResultado.find(c => String(c.id) === String(id));
  if (!cli) return;
  pedidoClienteSelecionado = cli;
  document.getElementById('pedidoClienteBusca').value = cli.nome || '';
  document.getElementById('pedidoClienteId').value = cli.id;
  fecharListaAutocomplete('pedidoClienteLista');
}

function buscarProdutoPedido(termo) {
  if (pedidoProdutoSelecionado && norm(getProdutoNome(pedidoProdutoSelecionado)) !== norm(termo)) {
    pedidoProdutoSelecionado = null;
    document.getElementById('pedidoProdutoId').value = '';
  }
  clearTimeout(produtoBuscaTimer);
  produtoBuscaTimer = setTimeout(() => executarBuscaProdutoPedido(termo), 300);
}

async function executarBuscaProdutoPedido(termoBruto) {
  const lista = document.getElementById('pedidoProdutoLista');
  const termo = (termoBruto || '').trim();

  if (!termo) {
    lista.innerHTML = '<div class="autocomplete-vazio">Digite para buscar um produto</div>';
    lista.classList.remove('hidden');
    return;
  }

  const qs = new URLSearchParams({ nome: termo, sku: termo, page: 0, size: 8 });

  try {
    const dados = await apiFetch(`${ENDPOINTS.produtos.buscar}?${qs.toString()}`);
    if (document.getElementById('pedidoProdutoBusca').value.trim() !== termo) return;

    const todos = Array.isArray(dados) ? dados : (dados.content || []);
    pedidoProdutosResultado = todos.filter(p => getProdutoEstoque(p) > 0);

    if (!todos.length) {
      lista.innerHTML = '<div class="autocomplete-vazio">Nenhum produto encontrado</div>';
    } else if (!pedidoProdutosResultado.length) {
      lista.innerHTML = '<div class="autocomplete-vazio">Nenhum produto com estoque</div>';
    } else {
      lista.innerHTML = pedidoProdutosResultado.map(p => `
        <div class="autocomplete-item" onclick="selecionarProdutoPedido(${p.id})">
          <span class="ac-titulo">${getProdutoNome(p)}</span>
          <span class="ac-sub">R$ ${Number(getProdutoPreco(p)).toFixed(2)} · estoque: ${getProdutoEstoque(p)}</span>
        </div>`).join('');
    }
  } catch (err) {
    lista.innerHTML = '<div class="autocomplete-vazio">Erro ao buscar produtos</div>';
  }
  lista.classList.remove('hidden');
}

function selecionarProdutoPedido(id) {
  const prod = pedidoProdutosResultado.find(p => String(p.id) === String(id));
  if (!prod) return;
  pedidoProdutoSelecionado = prod;
  document.getElementById('pedidoProdutoBusca').value = getProdutoNome(prod);
  document.getElementById('pedidoProdutoId').value = prod.id;
  fecharListaAutocomplete('pedidoProdutoLista');
}

function fecharListaAutocomplete(listaId) {
  const lista = document.getElementById(listaId);
  if (lista) lista.classList.add('hidden');
}

document.addEventListener('click', e => {
  if (!e.target.closest('#pedidoClienteBusca') && !e.target.closest('#pedidoClienteLista')) {
    fecharListaAutocomplete('pedidoClienteLista');
  }
  if (!e.target.closest('#pedidoProdutoBusca') && !e.target.closest('#pedidoProdutoLista')) {
    fecharListaAutocomplete('pedidoProdutoLista');
  }
});

function addCartItem() {
  const prod = pedidoProdutoSelecionado;
  const qtd = parseInt(document.getElementById('pedidoQtd').value);
  if (!prod) { showToast('error', 'Selecione um produto na lista de sugestões'); return; }
  if (!qtd || qtd < 1) { showToast('error', 'Informe uma quantidade válida'); return; }

  const pId = prod.id;
  const existing = state.cart.find(i => i.produtoId === pId);
  const totalQtd = (existing ? existing.quantidade : 0) + qtd;
  if (totalQtd > getProdutoEstoque(prod)) {
    showToast('error', `Estoque insuficiente! Disponível: ${getProdutoEstoque(prod)}`);
    return;
  }
  if (existing) existing.quantidade = totalQtd;
  else state.cart.push({
    produtoId: pId,
    nomeProduto: getProdutoNome(prod),
    quantidade: qtd,
    precoVenda: getProdutoPreco(prod)
  });
  renderCart();

  pedidoProdutoSelecionado = null;
  document.getElementById('pedidoProdutoBusca').value = '';
  document.getElementById('pedidoProdutoId').value = '';
  document.getElementById('pedidoQtd').value = 1;
}

function renderCart() {
  const el = document.getElementById('cartItems');
  const totalEl = document.getElementById('cartTotal');
  if (!state.cart.length) {
    el.innerHTML = '<div style="text-align:center;color:var(--text3);padding:16px;font-size:13px">Nenhum item adicionado</div>';
    totalEl.textContent = 'R$ 0,00';
    return;
  }
  el.innerHTML = state.cart.map((item, i) => `
    <div class="cart-item">
      <div>
        <div style="font-size:13px;font-weight:500">${item.nomeProduto}</div>
        <div style="font-size:11px;color:var(--text3)">R$ ${Number(item.precoVenda).toFixed(2)} × ${item.quantidade}</div>
      </div>
      <div style="display:flex;align-items:center;gap:12px">
        <span style="font-size:13px;font-weight:500">R$ ${(item.precoVenda * item.quantidade).toFixed(2)}</span>
        <button class="btn btn-danger btn-sm" onclick="removeCartItem(${i})">✕</button>
      </div>
    </div>
  `).join('');
  const total = state.cart.reduce((s, i) => s + i.precoVenda * i.quantidade, 0);
  totalEl.textContent = 'R$ ' + total.toFixed(2);
}

function removeCartItem(i) { state.cart.splice(i, 1); renderCart(); }

let criandoPedido = false;

async function criarPedido() {
  if (criandoPedido) return;

  const clienteId = parseInt(document.getElementById('pedidoClienteId').value);
  if (!clienteId) { showToast('error', 'Selecione um cliente na lista de sugestões'); return; }
  if (!state.cart.length) { showToast('error', 'Adicione pelo menos um item'); return; }

  const cliente = pedidoClienteSelecionado;

  const payload = {
    clienteId,
    itens: state.cart.map(i => ({
      produtoId: i.produtoId,
      quantidade: i.quantidade
    }))
  };

  const btnCriar    = document.getElementById('btnCriarPedido');
  const btnCancelar = document.getElementById('btnCancelarPedido');
  const btnFechar   = document.getElementById('btnFecharPedido');
  const textoOriginalBtn = btnCriar.innerHTML;

  criandoPedido = true;
  btnCriar.disabled = true;
  btnCriar.innerHTML = '<span class="spinner"></span> Enviando pedido...';
  if (btnCancelar) btnCancelar.disabled = true;
  if (btnFechar) btnFechar.disabled = true;

  try {
    await apiFetch(ENDPOINTS.pedidos.criar, {
      method: 'POST',
      body: JSON.stringify(payload)
    });

    paginacao.pedidos.pagina = 0;
    await Promise.all([
      (pedidoBuscaAtiva ? carregarBuscaPedidos() : carregarPagina('pedidos')),
      (produtoBuscaAtiva ? carregarBuscaProdutos() : carregarPagina('produtos'))
    ]);

    state.cart = [];
    criandoPedido = false;
    closeModal('modalNovoPedido');
    renderAll();
    const emailCliente = cliente?.email || '';
    showToast('success', `Pedido criado! E-mail enviado para ${emailCliente} ✉️`);
  } catch (err) {
    showToast('error', err.message || 'Erro ao criar pedido');
  } finally {
    criandoPedido = false;
    btnCriar.disabled = false;
    btnCriar.innerHTML = textoOriginalBtn;
    if (btnCancelar) btnCancelar.disabled = false;
    if (btnFechar) btnFechar.disabled = false;
  }
}

function filterPedidos(status, el) {
  state.pedidoFilter = status;
  document.querySelectorAll('.tabs .tab').forEach(t => t.classList.remove('active'));
  el.classList.add('active');
  renderPedidos();
}

const LABEL_STATUS = { AGUARDANDO: 'Aguardando', PAGO: 'Pago', CANCELADO: 'Cancelado' };

function confirmarStatusPedido(pedidoId, novoStatus, selectEl) {
  const statusAnterior = selectEl.getAttribute('data-status-anterior') || novoStatus;

  abrirConfirmacao(
    'Alterar status do pedido',
    `Deseja realmente alterar o status do pedido #${String(pedidoId).slice(-4)} para "${LABEL_STATUS[novoStatus] || novoStatus}"? Depois de confirmado, o status não poderá ser alterado novamente.`,
    () => executarAtualizarStatus(pedidoId, novoStatus, selectEl),
    'primary',
    () => { selectEl.value = statusAnterior; }
  );
}

async function executarAtualizarStatus(pedidoId, statusPedido, selectEl) {
  try {
    await apiFetch(ENDPOINTS.pedidos.status(pedidoId), {
      method: 'PATCH',
      body: JSON.stringify({ statusPedido })
    });

    const p = state.pedidos.find(p => p.id === pedidoId);
    if (p) p.status = statusPedido;

    renderAll();
    showToast('success', 'Status atualizado! Este pedido não poderá mais ter o status alterado.');
  } catch (err) {
    showToast('error', err.message || 'Erro ao atualizar status');
    if (selectEl) selectEl.value = selectEl.getAttribute('data-status-anterior');
    renderPedidos();
  }
}

/* ══════════════════════════════════════
   VER ITENS DO PEDIDO
══════════════════════════════════════ */
async function verItensPedido(pedidoId) {
  document.getElementById('itensPedidoNumero').textContent = `#${String(pedidoId).slice(-4)}`;
  document.getElementById('tabelaItensPedido').innerHTML =
    '<tr><td colspan="4" style="text-align:center;color:var(--text3);padding:24px">Carregando...</td></tr>';

  openModal('modalItensPedido');

  try {
    const itens = await apiFetch(ENDPOINTS.pedidos.itens(pedidoId));
    const tbody = document.getElementById('tabelaItensPedido');

    if (!itens || !itens.length) {
      tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--text3);padding:24px">Nenhum item encontrado</td></tr>';
      return;
    }

    const totalGeral = itens.reduce((s, i) => s + (i.precoVenda * i.quantidade), 0);

    tbody.innerHTML = itens.map(item => `
      <tr>
        <td><span class="primary">${item.nomeProduto || '—'}</span></td>
        <td style="text-align:center">${item.quantidade}</td>
        <td>R$ ${Number(item.precoVenda).toFixed(2)}</td>
        <td><span class="primary">R$ ${(item.precoVenda * item.quantidade).toFixed(2)}</span></td>
      </tr>
    `).join('') + `
      <tr style="border-top:2px solid var(--border)">
        <td colspan="3" style="text-align:right;font-weight:600;padding-top:12px">Total</td>
        <td style="padding-top:12px"><span class="primary" style="font-weight:600">R$ ${totalGeral.toFixed(2)}</span></td>
      </tr>
    `;
  } catch (err) {
    document.getElementById('tabelaItensPedido').innerHTML =
      `<tr><td colspan="4" style="text-align:center;color:var(--red,#f44);padding:24px">Erro ao carregar itens: ${err.message}</td></tr>`;
  }
}

function renderPedidos() {
  const tbody = document.getElementById('tabelaPedidos');
  let pedidos = state.pedidos;
  if (state.pedidoFilter !== 'TODOS') pedidos = pedidos.filter(p => p.status === state.pedidoFilter);
  if (!pedidos.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--text3);padding:40px">Nenhum pedido encontrado</td></tr>';
    return;
  }
  const badgeMap = { AGUARDANDO:'badge-amber', PAGO:'badge-green', CANCELADO:'badge-red' };
  const labelMap = { AGUARDANDO:'Aguardando', PAGO:'Pago', CANCELADO:'Cancelado' };
  tbody.innerHTML = pedidos.map(p => {
    const id          = p.id;
    const nomeCliente = p.nomeCliente || p.cliente?.nome || p.cliente?.name || '—';
    const dataStr     = p.dataPedido || p.createdAt || p.data || '';
    const data        = dataStr ? new Date(dataStr).toLocaleString('pt-BR') : '—';
    const itens       = p.itens || p.items || [];
    const total       = p.valorTotal || p.total || 0;
    const status      = p.status || p.statusPedido || 'AGUARDANDO';
    const statusTravado = status !== 'AGUARDANDO';
    return `
    <tr>
      <td><span class="primary">#${String(id).slice(-4)}</span></td>
      <td>${nomeCliente}</td>
      <td style="font-size:12px">${data}</td>
      <td>${itens.length} item(s)</td>
      <td><span class="primary">R$ ${Number(total).toFixed(2)}</span></td>
      <td><span class="badge ${badgeMap[status] || 'badge-amber'}">${labelMap[status] || status}</span></td>
      <td>
        <div style="display:flex;gap:6px;align-items:center">
          <button
            class="btn btn-ghost btn-sm"
            onclick="verItensPedido(${id})"
            title="Ver itens do pedido"
            style="padding:5px 7px"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
              <circle cx="12" cy="12" r="3"/>
            </svg>
          </button>
          <select
            data-status-anterior="${status}"
            ${statusTravado ? 'disabled' : ''}
            title="${statusTravado ? 'Status já confirmado — não pode ser alterado' : 'Alterar status do pedido'}"
            style="padding:5px 8px;font-size:12px;width:auto${statusTravado ? ';opacity:0.6;cursor:not-allowed' : ''}"
            onchange="confirmarStatusPedido(${id}, this.value, this)"
          >
            <option ${status==='AGUARDANDO'?'selected':''} value="AGUARDANDO">Aguardando</option>
            <option ${status==='PAGO'?'selected':''} value="PAGO">Pago</option>
            <option ${status==='CANCELADO'?'selected':''} value="CANCELADO">Cancelado</option>
          </select>
        </div>
      </td>
    </tr>`;
  }).join('');
}

/* ══════════════════════════════════════
   DASHBOARD
══════════════════════════════════════ */
function renderDashboard() {
  document.getElementById('statPedidos').textContent  = state.pedidos.length;
  const receita = state.pedidos
    .filter(p => p.status === 'PAGO')
    .reduce((s, p) => s + (p.valorTotal || p.total || 0), 0);
  document.getElementById('statReceita').textContent  = 'R$ ' + receita.toFixed(2);
  document.getElementById('statProdutos').textContent = state.produtos.length;
  document.getElementById('statClientes').textContent = state.clientes.length;

  const recent = state.pedidos.slice(0, 5);
  const badgeMap2 = { AGUARDANDO:'badge-amber', PAGO:'badge-green', CANCELADO:'badge-red' };
  const lbl2 = { AGUARDANDO:'Aguardando', PAGO:'Pago', CANCELADO:'Cancelado' };
  const dashTbody = document.getElementById('dashRecentOrders');
  if (!recent.length) {
    dashTbody.innerHTML = '<tr><td colspan="3" style="text-align:center;color:var(--text3);padding:24px">Nenhum pedido ainda</td></tr>';
  } else {
    dashTbody.innerHTML = recent.map(p => {
      const nome   = p.nomeCliente || p.cliente?.nome || '—';
      const status = p.status || p.statusPedido || 'AGUARDANDO';
      const total  = p.valorTotal || p.total || 0;
      return `
      <tr>
        <td><span class="primary">${nome}</span></td>
        <td><span class="badge ${badgeMap2[status] || ''}">${lbl2[status] || status}</span></td>
        <td>R$ ${Number(total).toFixed(2)}</td>
      </tr>`;
    }).join('');
  }

  const vendas = {};
  state.pedidos.forEach(p => {
    const itens = p.itens || p.items || [];
    itens.forEach(i => {
      const nome = i.nomeProduto || i.produto?.nome || i.produto?.name || `Produto ${i.produtoId}`;
      vendas[nome] = (vendas[nome] || 0) + (i.quantidade || i.quantity || 0);
    });
  });
  const top  = Object.entries(vendas).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const maxV = top[0]?.[1] || 1;
  const topEl = document.getElementById('topProdutos');
  if (!top.length) {
    topEl.innerHTML = '<div style="color:var(--text3);font-size:13px;text-align:center;padding:24px">Nenhum dado ainda</div>';
  } else {
    topEl.innerHTML = top.map(([nome, qtd]) => `
      <div>
        <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px">
          <span style="color:var(--text)">${nome}</span>
          <span style="color:var(--text3)">${qtd} un.</span>
        </div>
        <div style="background:var(--bg3);border-radius:3px;height:6px;overflow:hidden">
          <div style="width:${(qtd/maxV*100).toFixed(0)}%;height:100%;background:var(--accent);border-radius:3px;transition:width 0.5s"></div>
        </div>
      </div>
    `).join('');
  }
}

function renderAll() {
  renderDashboard();
  renderPedidos();
  renderProdutos();
  renderClientes();
}

/* ══════════════════════════════════════
   INIT — restaura a sessão (localStorage ou sessionStorage)
   Se o JWT sumiu/expirou mas existe refresh token ("Lembrar de mim"),
   renova o JWT antes de entrar.
══════════════════════════════════════ */
(async () => {
  const savedUser    = readAuth(USER_KEY);
  const savedToken   = readAuth(TOKEN_KEY);
  const savedRefresh = readAuth(REFRESH_KEY);

  if (!savedUser || (!savedToken && !savedRefresh)) return;

  try {
    if (!savedToken && savedRefresh) {
      const ok = await refreshAccessToken();
      if (!ok) { doLogout(); return; }
    }
    authToken = readAuth(TOKEN_KEY);
    loginSuccess(JSON.parse(savedUser), { silent: true });
  } catch (e) {
    doLogout();
  }
})();