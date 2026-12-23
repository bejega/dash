// Busca as posições na Zerion, criptografa com a tua senha e grava saldo.json.
// Não tem chave, senha nem endereço aqui: tudo vem dos Secrets do GitHub
// (ZERION_KEY, DASH_SENHA, DASH_CONFIG).
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const API = 'https://api.zerion.io/v1';
const ARQ = 'saldo.json';
const ARQ_MANUAL = 'manuais.json'; // valores editados pelo dash, também cifrados
const ITER = 600000;
const CONTA = 2; // versão do cálculo
const espera = ms => new Promise(r => setTimeout(r, ms));

const STABLES = ['USDC','USDT','DAI','USDS','FDUSD','PYUSD','TUSD','USDP','FRAX','GHO','LUSD','CRVUSD','BUSD','USD1','RLUSD','CSUSDL','SUSDS','USDCE'];
const ESCONDER = ['world liberty','wlfi','bnb','hex','maga','polygon','pol','9mm','toke','agi','blur'];
const CONHECIDOS = [
  [/ether\.fi|liquideth/i, 'ether.fi', 'ETH'],
  [/instadapp|fluid/i, 'Fluid', 'ETH'],
  [/compound/i, 'Compound', 'ETH'],
  [/aave/i, 'Aave', 'Stables'],
  [/morpho/i, 'Morpho', 'Stables'],
  [/venice|vvv/i, 'VVV (staked)', 'Outros'],
];

// Cotação oficial em ETH, lida nos contratos (o preço da Zerion atrasa em relação ao ETH)
const TAXAS = {
  LIQUIDETH: ['0x0d05D94a5F1E76C18fbeB7A13d17C8a314088198', '0x679aefce'],
  WEETH: ['0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee', '0x679aefce'],
  WSTETH: ['0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0', '0x035faf82'],
};
const RPCS = ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org', 'https://cloudflare-eth.com'];

export class ErroZerion extends Error {
  constructor(msg, passageiro) { super(msg); this.passageiro = passageiro; }
}

// ---------- cálculo ----------
function grupo(sym) {
  sym = String(sym || '').toUpperCase();
  if (sym.includes('BTC')) return 'BTC';
  if (sym === 'ETH' || sym === 'WETH' || sym.includes('STETH') || sym.includes('EETH') || sym === 'ETHX') return 'ETH';
  if (STABLES.includes(sym) || sym.startsWith('USDC') || sym.startsWith('USDT')) return 'Stables';
  return 'Outros';
}
const escondido = n => ESCONDER.some(h => String(n || '').toLowerCase().includes(h));
const ehVVV = s => /vvv/i.test(String(s || ''));

export function precoNasPosicoes(carteiras, teste) {
  for (const c of carteiras) for (const a of c.posicoes)
    if (teste(String(a.fungible_info?.symbol || '').toUpperCase()) && a.price > 0) return a.price;
  return 0;
}

// carteiras: [{rotulo, posicoes:[attributes da Zerion]}]
export function montar(carteiras, cfg, px, taxas = {}, edits = {}) {
  const blocos = { BTC: {}, ETH: {}, Stables: {}, Outros: {} };
  const add = (b, nome, usd, q = 0, un = '') => {
    const l = blocos[b][nome] ??= { u: 0, q: 0, unit: un };
    l.u += usd; l.q += q;
  };
  // ETH e BTC sempre em equivalente (1 weETH vale mais que 1 ETH)
  const qtd = (b, sym, usd, q) => {
    if (b === 'ETH' && taxas[sym.toUpperCase()]) return q * taxas[sym.toUpperCase()];
    if (b === 'ETH') return ['ETH', 'WETH'].includes(sym.toUpperCase()) ? q : usd / px.ETH;
    if (b === 'BTC') return grupo(sym) === 'BTC' ? q : usd / px.BTC;
    return ehVVV(sym) ? q : 0;
  };
  const unidade = (b, sym) => b === 'ETH' || b === 'BTC' ? b : ehVVV(sym) ? 'VVV' : '';

  for (const c of carteiras) {
    // token-recibo (aToken, cota de vault) já contado dentro da posição do protocolo
    const recibos = new Set();
    const contratos = fi => (fi?.implementations || []).filter(i => i.address).map(i => i.chain_id + ':' + i.address.toLowerCase());
    for (const a of c.posicoes) if (a.position_type !== 'wallet') contratos(a.receipt?.fungible_info).forEach(x => recibos.add(x));

    for (const a of c.posicoes) {
      if (a.flags?.displayable === false) continue;
      const bruto = Math.abs(a.value || 0);
      if (bruto < 5) continue;
      const naCarteira = a.position_type === 'wallet';
      if (naCarteira && contratos(a.fungible_info).some(x => recibos.has(x))) continue;
      const sinal = a.position_type === 'loan' ? -1 : 1; // dívida desconta
      const q = Math.abs(a.quantity?.float || 0) * sinal;
      const sym = a.fungible_info?.symbol || a.name || '?';
      const taxa = taxas[sym.toUpperCase()];
      // stable a até 1% da paridade conta 1 = US$ 1, como nos apps; se descolar mais, vale o preço de mercado
      const naParidade = grupo(sym) === 'Stables' && q && Math.abs(bruto / Math.abs(q) - 1) <= 0.01;
      const usd = taxa ? q * taxa * px.ETH : naParidade ? q : bruto * sinal;
      const app = a.application_metadata?.name || a.protocol || '';

      const k = CONHECIDOS.find(([re]) => re.test(app) || re.test(sym));
      if (k) { add(k[2], k[1], usd, qtd(k[2], sym, usd, q), k[2] === 'Outros' ? 'VVV' : unidade(k[2], sym)); continue; }

      const b = grupo(sym);
      if (naCarteira) {
        if (b === 'ETH' || escondido(sym)) continue; // igual ao dash antigo
        const nome = sym.toUpperCase() === 'CBBTC' ? 'cbBTC' : b === 'Stables' ? 'USDC' : c.rotulo + ': ' + sym;
        add(b, nome, usd, qtd(b, sym, usd, q), unidade(b, sym));
      } else {
        if (escondido(app) || (b === 'Outros' && bruto < 100)) continue;
        add(b, app || sym, usd, qtd(b, sym, usd, q), unidade(b, sym));
      }
    }
  }
  for (const m of cfg.manuais || []) {
    if (!blocos[m.bloco]) throw new Error(`DASH_CONFIG: bloco "${m.bloco}" não existe (use BTC, ETH, Stables ou Outros)`);
    const temPreco = m.bloco === 'BTC' || m.bloco === 'ETH';
    const ed = edits[m.nome], v = ed ? ed.v : temPreco ? m.qtd : m.usd;
    if (!(v >= 0)) throw new Error(`DASH_CONFIG: valor inválido em "${m.nome}"`);
    add(m.bloco, m.nome, temPreco ? v * px[m.bloco] : v, temPreco ? v : 0, temPreco ? m.bloco : '');
    Object.assign(blocos[m.bloco][m.nome], { m: 1, em: ed?.em || null });
  }
  const out = {};
  for (const [b, ls] of Object.entries(blocos))
    out[b] = Object.entries(ls)
      .map(([n, l]) => ({ n, u: l.u, q: l.q, unit: l.unit, ...(l.m && { m: 1, em: l.em }) }))
      .filter(l => l.m || Math.abs(l.u) >= (b === 'Outros' ? 100 : 5))
      .sort((a, z) => z.u - a.u);
  return out;
}

export function resumo(blocos) {
  const s = (b, k) => blocos[b].reduce((t, l) => t + (l[k] || 0), 0);
  return { usd: s('BTC','u') + s('ETH','u') + s('Stables','u') + s('Outros','u'), btc: s('BTC','q'), eth: s('ETH','q'), st: s('Stables','u') };
}

// um ponto por dia: rodadas do mesmo dia substituem o ponto
export function anexar(hist, ponto) {
  return [...(hist || []).filter(h => h.d !== ponto.d), ponto].slice(-1500);
}

// ---------- criptografia (AES-256-GCM, chave por PBKDF2) ----------
const b64 = u => Buffer.from(u).toString('base64');
const deB64 = s => new Uint8Array(Buffer.from(s, 'base64'));
async function chave(senha, salt, iter) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(senha), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function cifrar(obj, senha, saltB64) {
  const salt = saltB64 ? deB64(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const dados = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await chave(senha, salt, ITER), new TextEncoder().encode(JSON.stringify(obj)));
  return { v: 1, iter: ITER, salt: b64(salt), iv: b64(iv), dados: b64(new Uint8Array(dados)) };
}
export async function decifrar(e, senha) {
  const p = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: deB64(e.iv) }, await chave(senha, deB64(e.salt), e.iter), deB64(e.dados));
  return JSON.parse(new TextDecoder().decode(p));
}

// ---------- rede ----------
async function zerion(url, key) {
  let ultimo;
  for (let t = 0; t < 4; t++) {
    if (t) await espera(4000 * t);
    let r;
    try {
      r = await fetch(url, { headers: { Authorization: 'Basic ' + Buffer.from(key + ':').toString('base64'), Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
    } catch (e) { ultimo = 'sem resposta (' + e.message + ')'; continue; }
    if (r.status === 200) return r.json();
    if (r.status === 401 || r.status === 403) throw new ErroZerion(`Zerion recusou a chave (${r.status}). Confira o secret ZERION_KEY.`, false);
    if (r.status === 429 && Number(r.headers.get('retry-after')) > 60)
      throw new ErroZerion('429: IP deste servidor já usado por outras contas grátis hoje, ou cota esgotada. A próxima rodada tenta de outro servidor.', true);
    if (r.status === 400 || r.status === 404) throw new ErroZerion(`Zerion respondeu ${r.status}. Confira os endereços em DASH_CONFIG.`, false);
    ultimo = 'HTTP ' + r.status;
  }
  throw new ErroZerion('Zerion falhou: ' + ultimo, true);
}
async function posicoes(addr, key) {
  let url = `${API}/wallets/${addr}/positions/?currency=usd&filter[positions]=no_filter&filter[trash]=only_non_trash`;
  const out = [];
  while (url) {
    const j = await zerion(url, key);
    out.push(...(j.data || []).map(p => p.attributes).filter(Boolean));
    url = j.links?.next?.startsWith(API) ? j.links.next : null;
  }
  return out;
}
async function json(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

export async function lerTaxas() {
  const out = {};
  for (const [sym, [to, data]] of Object.entries(TAXAS)) for (const u of RPCS) {
    try {
      const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }) });
      const v = Number(BigInt((await r.json()).result)) / 1e18;
      if (v >= 1 && v < 2) { out[sym] = v; break; }
    } catch { /* tenta o próximo nó */ }
  }
  return out;
}
const ler = async arq => { try { return JSON.parse(await readFile(arq, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

async function principal() {
  const { ZERION_KEY: key, DASH_SENHA: senha, DASH_CONFIG: bruto } = process.env;
  for (const [n, v] of Object.entries({ ZERION_KEY: key, DASH_SENHA: senha, DASH_CONFIG: bruto })) if (!v) throw new Error(`Falta o secret ${n}`);
  if (senha.length < 16) throw new Error('DASH_SENHA precisa de 16 caracteres ou mais (o arquivo cifrado fica público).');
  let cfg;
  try { cfg = JSON.parse(bruto); } catch { throw new Error('DASH_CONFIG não é um JSON válido'); }

  let antigo = null, edits = {};
  const env = await ler(ARQ), envM = await ler(ARQ_MANUAL);
  if (env) {
    try { antigo = await decifrar(env, senha); }
    catch { throw new Error('A senha mudou e não abre o saldo.json atual. Volte a senha antiga, ou apague saldo.json do repositório (perde o histórico).'); }
  }

  if (envM) {
    try { edits = await decifrar(envM, senha); }
    catch { throw new Error('A senha atual não abre o manuais.json. Apague esse arquivo do repositório e edite os valores de novo no dash.'); }
  }

  try {
    const carteiras = [];
    for (const c of cfg.carteiras) {
      if (carteiras.length) await espera(1500);
      carteiras.push({ rotulo: c.rotulo, posicoes: await posicoes(c.endereco, key) });
    }
    const px = {
      ETH: precoNasPosicoes(carteiras, s => s === 'ETH' || s === 'WETH'),
      BTC: precoNasPosicoes(carteiras, s => s === 'CBBTC' || s === 'WBTC'),
    };
    if (!px.ETH || !px.BTC) {
      const g = await json('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum&vs_currencies=usd').catch(() => ({}));
      px.ETH ||= g.ethereum?.usd || antigo?.px.ETH; px.BTC ||= g.bitcoin?.usd || antigo?.px.BTC;
    }
    if (!px.ETH || !px.BTC) throw new ErroZerion('Sem preço de BTC/ETH agora', true);
    const fx = await json('https://open.er-api.com/v6/latest/USD').then(j => j.rates.BRL).catch(() => antigo?.fx || null);

    if (!carteiras.some(c => c.posicoes.length)) throw new ErroZerion('Zerion respondeu sem nenhuma posição', true);
    const taxas = { ...antigo?.taxas, ...await lerTaxas() };
    if (!taxas.LIQUIDETH) throw new ErroZerion('Sem a cotação do liquidETH agora', true);
    const blocos = montar(carteiras, cfg, px, taxas, edits);
    const d = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
    const novo = { em: new Date().toISOString(), px, fx, taxas, blocos,
      // mudou a forma de calcular: recomeça o histórico para a correção não parecer ganho ou perda
      conta: CONTA, hist: anexar(antigo?.conta === CONTA ? antigo.hist : [], { d, ...resumo(blocos) }),
    };
    await writeFile(ARQ, JSON.stringify(await cifrar(novo, senha, env?.salt)));
    console.log('Saldo atualizado e cifrado.'); // log é público: nunca imprimir valores
  } catch (e) {
    if (e.passageiro && antigo) {
      // aviso sem dado sensível, fora da parte cifrada, para o dash mostrar o motivo
      await writeFile(ARQ, JSON.stringify({ ...env, falha: { em: new Date().toISOString(), msg: e.message } }));
      console.log('::warning::' + e.message + ' Mantido o saldo anterior.');
      return;
    }
    throw e;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  principal().catch(e => { console.log('::error::' + e.message); process.exit(1); });
