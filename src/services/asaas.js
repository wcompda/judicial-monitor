// Cobrança por Pix no Asaas (modelo do Racha Casa, adaptado ao Juds). A chave fica só no servidor,
// na variável ASAAS_API_KEY. Cada pagamento confirmado vale 30 dias; pagar antes de vencer soma os dias.
// As cobranças do Juds são marcadas com externalReference "juds-conta-<id>", então não se misturam
// com as de outros produtos na mesma conta do Asaas.
const BASE = process.env.ASAAS_BASE || 'https://api.asaas.com/v3';
const DIAS = 30;
const PAGOS = ['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'];

const configurado = () => !!process.env.ASAAS_API_KEY;
const referencia = (contaId) => `juds-conta-${contaId}`;
const soDigitos = (s) => String(s || '').replace(/\D/g, '');
const hoje = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10); // dia em Brasília
const addDias = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

async function asaas(caminho, opcoes = {}) {
  const r = await fetch(BASE + caminho, {
    ...opcoes,
    headers: { access_token: process.env.ASAAS_API_KEY, 'Content-Type': 'application/json', 'User-Agent': 'juds-brasil', ...(opcoes.headers || {}) },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error('asaas ' + r.status); e.status = r.status; e.detalhe = j; throw e; }
  return j;
}

function cpfCnpjValido(c) {
  if (c.length === 14) return !/^(\d)\1+$/.test(c);
  if (c.length !== 11 || /^(\d)\1+$/.test(c)) return false;
  let s = 0; for (let i = 0; i < 9; i++) s += +c[i] * (10 - i);
  let d = (s * 10) % 11 % 10; if (d !== +c[9]) return false;
  s = 0; for (let i = 0; i < 10; i++) s += +c[i] * (11 - i);
  d = (s * 10) % 11 % 10; return d === +c[10];
}

async function pagamentosDaConta(contaId, status) {
  const j = await asaas(`/payments?externalReference=${encodeURIComponent(referencia(contaId))}&status=${status}&limit=100`);
  return (j.data || []).filter(p => p.externalReference === referencia(contaId));
}

// Logo depois de criar a cobrança o Asaas ainda não gerou o QR: tenta algumas vezes.
async function comQr(p) {
  const base = { id: p.id, url: p.invoiceUrl, valor: Number(p.value) };
  for (let i = 0; i < 4; i++) {
    try {
      const q = await asaas(`/payments/${p.id}/pixQrCode`);
      if (q.encodedImage && q.payload) return { ...base, qr: q.encodedImage, copia: q.payload };
    } catch (e) { /* tenta de novo */ }
    await new Promise(r => setTimeout(r, 1000));
  }
  return base;
}

// Gera (ou reaproveita) o Pix do plano escolhido. `conta` = { id, nome, email, asaas_customer_id }.
// Devolve { id, url, valor, qr, copia, clienteId }.
async function gerarPix(conta, plano, { nome, cpf }) {
  const aberto = (await pagamentosDaConta(conta.id, 'PENDING')).find(p => p.invoiceUrl && Math.abs(Number(p.value) - plano.preco) < 0.01);
  if (aberto) return { ...(await comQr(aberto)), clienteId: aberto.customer };

  let clienteId = conta.asaas_customer_id;
  if (!clienteId) {
    const doc = soDigitos(cpf);
    if (!doc || !cpfCnpjValido(doc)) { const e = new Error('dados'); e.status = 400; e.msg = 'Informe um CPF ou CNPJ válido para gerar o Pix.'; throw e; }
    const cli = await asaas('/customers', { method: 'POST', body: JSON.stringify({
      name: String(nome || conta.nome || 'Cliente Juds').slice(0, 80), email: conta.email || undefined, cpfCnpj: doc, externalReference: referencia(conta.id) }) });
    clienteId = cli.id;
  }
  const pg = await asaas('/payments', { method: 'POST', body: JSON.stringify({
    customer: clienteId, billingType: 'PIX', value: plano.preco, dueDate: addDias(hoje(), 3),
    description: `Juds Brasil — plano ${plano.nome} (30 dias)`, externalReference: referencia(conta.id) }) });
  return { ...(await comQr(pg)), clienteId };
}

// Lê os pagamentos confirmados e calcula até quando a conta está paga.
// `inicio` (AAAA-MM-DD, opcional) = fim do teste grátis: quem paga durante o teste não perde os dias que faltam.
async function situacaoDaConta(contaId, inicio) {
  let pagos = [];
  for (const st of PAGOS) pagos = pagos.concat(await pagamentosDaConta(contaId, st));
  const vistos = new Set();
  pagos = pagos.filter(p => !vistos.has(p.id) && vistos.add(p.id))
    .map(p => ({ data: String(p.paymentDate || p.clientPaymentDate || p.confirmedDate || p.dateCreated || '').slice(0, 10), valor: Number(p.value) }))
    .filter(p => p.data).sort((a, b) => a.data.localeCompare(b.data));
  let exp = inicio || null;
  for (const p of pagos) exp = addDias(exp && exp > p.data ? exp : p.data, DIAS);
  return { pagamentos: pagos.length, pagoAte: pagos.length ? exp : null, ultimoValor: pagos.length ? pagos[pagos.length - 1].valor : null };
}

module.exports = { configurado, gerarPix, situacaoDaConta, cpfCnpjValido, soDigitos, hoje, addDias };
