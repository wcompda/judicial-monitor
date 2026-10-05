// Cobrança por Pix no Asaas (modelo do Racha Casa, adaptado ao Juds). A chave fica só no servidor,
// na variável ASAAS_API_KEY. Cada pagamento confirmado vale 30 dias; pagar antes de vencer soma os dias.
// As cobranças do Juds são marcadas com externalReference "juds-conta-<id>", então não se misturam
// com as de outros produtos na mesma conta do Asaas.
const BASE = process.env.ASAAS_BASE || 'https://api.asaas.com/v3';
const DIAS = 30;
// No Pix Automático a cobrança vem uma vez por mês do calendário (28 a 31 dias): cada pagamento vale 31,
// para o acesso nunca cair um dia antes de o banco debitar.
const DIAS_AUTOMATICO = 31;
const PRIMEIRO_MES = 'Juds Brasil primeiro mes';
const semAcento = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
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

// Cliente do Asaas desta conta do Juds: usa o que já existe ou cria com o CPF/CNPJ informado.
async function clienteDaConta(conta, { nome, cpf }) {
  if (conta.asaas_customer_id) return conta.asaas_customer_id;
  const doc = soDigitos(cpf);
  if (!doc || !cpfCnpjValido(doc)) { const e = new Error('dados'); e.status = 400; e.msg = 'Informe um CPF ou CNPJ válido para gerar o Pix.'; throw e; }
  const cli = await asaas('/customers', { method: 'POST', body: JSON.stringify({
    name: String(nome || conta.nome || 'Cliente Juds').slice(0, 80), email: conta.email || undefined, cpfCnpj: doc, externalReference: referencia(conta.id) }) });
  return cli.id;
}

// Pix Automático: o cliente paga o primeiro mês por um QR e, no mesmo ato, autoriza o banco dele a
// pagar as próximas mensalidades sozinho. Quem gera as cobranças seguintes é o próprio Asaas.
// `inicio` (AAAA-MM-DD, opcional) = até quando a conta já está liberada hoje (teste grátis ou meses pagos).
async function criarPixAutomatico(conta, plano, dados, inicio) {
  const clienteId = await clienteDaConta(conta, dados);
  const base = inicio && inicio > hoje() ? inicio : hoje();
  const a = await asaas('/pix/automatic/authorizations', { method: 'POST', body: JSON.stringify({
    frequency: 'MONTHLY', contractId: `${referencia(conta.id)}-${Date.now().toString(36)}`.slice(0, 35),
    startDate: addDias(base, DIAS), value: plano.preco, description: semAcento(`Juds Brasil plano ${plano.nome}`).slice(0, 35),
    customerId: clienteId, paymentCreationMode: 'SUBSCRIPTION', retryPolicy: 'ALLOW_THREE_IN_SEVEN_DAYS',
    immediateQrCode: { expirationSeconds: 3600, originalValue: plano.preco, description: PRIMEIRO_MES } }) });
  return { id: a.id, status: a.status || 'CREATED', assinaturaId: a.subscriptionId || null, qr: a.encodedImage || null, copia: a.payload || null, valor: plano.preco, clienteId };
}
const lerAutomatico = (id) => asaas(`/pix/automatic/authorizations/${encodeURIComponent(id)}`);
const cancelarAutomatico = (id) => asaas(`/pix/automatic/authorizations/${encodeURIComponent(id)}`, { method: 'DELETE' });

// Pagamentos que vieram do Pix Automático desta conta: não trazem a nossa marca (externalReference),
// então são reconhecidos pelo cliente do Asaas + a assinatura ou a autorização a que pertencem.
async function pagamentosDoAutomatico(auto, status) {
  const j = await asaas(`/payments?customer=${encodeURIComponent(auto.clienteId)}&status=${status}&limit=100`);
  return (j.data || []).filter(p => p.customer === auto.clienteId && (
    (auto.assinaturaId && p.subscription === auto.assinaturaId)
    || p.pixAutomaticAuthorizationId === auto.autorizacaoId
    || String(p.description || '').startsWith(PRIMEIRO_MES)));
}

// Gera (ou reaproveita) o Pix do plano escolhido. `conta` = { id, nome, email, asaas_customer_id }.
// Devolve { id, url, valor, qr, copia, clienteId }.
async function gerarPix(conta, plano, { nome, cpf }) {
  const aberto = (await pagamentosDaConta(conta.id, 'PENDING')).find(p => p.invoiceUrl && Math.abs(Number(p.value) - plano.preco) < 0.01);
  if (aberto) return { ...(await comQr(aberto)), clienteId: aberto.customer };

  const clienteId = await clienteDaConta(conta, { nome, cpf });
  const pg = await asaas('/payments', { method: 'POST', body: JSON.stringify({
    customer: clienteId, billingType: 'PIX', value: plano.preco, dueDate: addDias(hoje(), 3),
    description: `Juds Brasil — plano ${plano.nome} (30 dias)`, externalReference: referencia(conta.id) }) });
  return { ...(await comQr(pg)), clienteId };
}

// Lê os pagamentos confirmados e calcula até quando a conta está paga.
// `inicio` (AAAA-MM-DD, opcional) = fim do teste grátis: quem paga durante o teste não perde os dias que faltam.
// `auto` (opcional) = { clienteId, autorizacaoId, assinaturaId } quando a conta usa Pix Automático.
async function situacaoDaConta(contaId, inicio, auto) {
  const dias = auto ? DIAS_AUTOMATICO : DIAS;
  let pagos = [];
  for (const st of PAGOS) {
    pagos = pagos.concat(await pagamentosDaConta(contaId, st));
    if (auto && auto.clienteId) pagos = pagos.concat(await pagamentosDoAutomatico(auto, st));
  }
  const vistos = new Set();
  pagos = pagos.filter(p => !vistos.has(p.id) && vistos.add(p.id))
    .map(p => ({ data: String(p.paymentDate || p.clientPaymentDate || p.confirmedDate || p.dateCreated || '').slice(0, 10), valor: Number(p.value) }))
    .filter(p => p.data).sort((a, b) => a.data.localeCompare(b.data));
  let exp = inicio || null;
  for (const p of pagos) exp = addDias(exp && exp > p.data ? exp : p.data, dias);
  return { pagamentos: pagos.length, pagoAte: pagos.length ? exp : null, ultimoValor: pagos.length ? pagos[pagos.length - 1].valor : null };
}

module.exports = { configurado, gerarPix, criarPixAutomatico, lerAutomatico, cancelarAutomatico, situacaoDaConta, cpfCnpjValido, soDigitos, hoje, addDias };
