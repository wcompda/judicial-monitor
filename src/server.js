require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cron = require('node-cron');
const crypto = require('crypto');
const { query, initSchema } = require('./database/db');
const { verificarProcessos, verificarPessoaAgora } = require('./services/checker');
const { enviarEmail, testarSmtp } = require('./services/email');

const app = express();
const PORT = process.env.PORT || 3000;
const INTERVALO_HORAS = parseInt(process.env.INTERVALO_HORAS || '3');
const APP_PASSWORD = process.env.APP_PASSWORD || 'judicial2024';
const DIAS_DE_TESTE = parseInt(process.env.DIAS_DE_TESTE || '30');

app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.static(require('path').join(__dirname, '../public')));

// ── Auth ────────────────────────────────────────────────────────────────────

function gerarToken() {
  return crypto.randomBytes(32).toString('hex');
}

// Senha guardada como scrypt$<sal>$<hash>. Senha antiga (texto puro) ainda entra e é convertida no primeiro acesso.
function protegerSenha(senha) {
  const sal = crypto.randomBytes(16);
  return `scrypt$${sal.toString('hex')}$${crypto.scryptSync(String(senha), sal, 64).toString('hex')}`;
}

function iguais(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function conferirSenha(senha, guardada) {
  const g = String(guardada || '');
  if (!g.startsWith('scrypt$')) return { ok: iguais(senha, g), antiga: true };
  const [, salHex, hashHex] = g.split('$');
  const hash = crypto.scryptSync(String(senha), Buffer.from(salHex, 'hex'), 64).toString('hex');
  return { ok: iguais(hash, hashHex), antiga: false };
}

function senhaTemporaria() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789@#!';
  let s = '';
  for (let i = 0; i < 10; i++) s += chars[crypto.randomInt(chars.length)];
  return s;
}

async function autenticar(req, res, next) {
  const token = req.headers['x-token'] || req.query.token;
  if (!token) return res.status(401).json({ success: false, message: 'Não autorizado' });
  const { rows } = await query(
    `SELECT s.*, u.role, u.pessoas_ids, u.nome as usuario_nome, u.usuario as usuario_login, u.ativo as usuario_ativo,
            COALESCE(u.conta_id, 1) as conta_id, c.nome as conta_nome, c.status as conta_status, c.plano as conta_plano,
            c.trial_ate, c.pago_ate
     FROM sessoes s
     LEFT JOIN usuarios u ON u.id = s.usuario_id
     LEFT JOIN contas c ON c.id = COALESCE(u.conta_id, 1)
     WHERE s.token = $1 AND s.expires_at > NOW()`, [token]
  );
  if (!rows.length || rows[0].usuario_ativo === 0) return res.status(401).json({ success: false, message: 'Sessão inválida ou expirada' });
  const u = rows[0];
  // Sessão legada (sem usuario_id) é sempre o dono da plataforma (conta 1)
  if (!u.usuario_id) u.role = 'admin';
  u.conta_id = parseInt(u.conta_id) || 1;
  req.usuario = u;
  // Conta de cliente com o teste vencido e sem pagamento: só pode ver a própria situação e sair.
  if (!contaLiberada(u) && !['/api/me', '/api/logout', '/api/conta', '/api/assinatura/pix', '/api/assinatura/pix-automatico', '/api/assinatura/situacao'].includes(req.path))
    return res.status(402).json({ success: false, codigo: 'LICENCA', message: 'Seu período de uso terminou. Abra "Avisos" para renovar por Pix.' });
  next();
}

// A conta 1 é a do dono da plataforma e nunca bloqueia. As demais valem até o fim do teste ou do período pago.
function validadeDaConta(u) {
  const datas = [u.trial_ate, u.pago_ate].filter(Boolean).map(d => new Date(d).getTime());
  return datas.length ? new Date(Math.max(...datas)) : null;
}
function contaLiberada(u) {
  if (u.conta_id === 1) return true;
  if (u.conta_status === 'bloqueada') return false;
  const ate = validadeDaConta(u);
  return !!ate && ate.getTime() > Date.now();
}

function isAdmin(req) {
  return req.usuario?.role === 'admin';
}

app.post('/api/login', async (req, res) => {
  try {
    const { usuario, senha } = req.body;

    // Compatibilidade retroativa: se só enviou senha (sem usuario), tenta admin
    if (!usuario) {
      if (!iguais(senha || '', APP_PASSWORD))
        return res.status(401).json({ success: false, message: 'Senha incorreta' });
      const token = gerarToken();
      const { rows: admins } = await query(`SELECT id FROM usuarios WHERE role = 'admin' AND COALESCE(conta_id, 1) = 1 ORDER BY id LIMIT 1`);
      const adminId = admins[0]?.id || null;
      await query(`INSERT INTO sessoes (token, usuario_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '30 days')`, [token, adminId]);
      return res.json({ success: true, token, role: 'admin' });
    }

    const { rows } = await query(
      // Aceita o nome de usuário ou o email do cadastro (quem se cadastra costuma tentar o email).
      `SELECT * FROM usuarios WHERE (usuario = $1 OR LOWER(email) = $1) AND ativo = 1 ORDER BY (usuario = $1) DESC, id LIMIT 1`, [usuario.toLowerCase().trim()]
    );
    const conf = rows.length ? conferirSenha(senha || '', rows[0].senha) : { ok: false };
    if (!conf.ok)
      return res.status(401).json({ success: false, message: 'Usuário ou senha incorretos' });

    const u = rows[0];
    if (conf.antiga) await query(`UPDATE usuarios SET senha = $1 WHERE id = $2`, [protegerSenha(senha), u.id]);
    const token = gerarToken();
    await query(`INSERT INTO sessoes (token, usuario_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '30 days')`, [token, u.id]);
    res.json({ success: true, token, role: u.role, nome: u.nome });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

app.post('/api/logout', async (req, res) => {
  const token = req.headers['x-token'];
  if (token) await query(`DELETE FROM sessoes WHERE token = $1`, [token]);
  res.json({ success: true });
});

// ── Usuários (admin only) ────────────────────────────────────────────────────

app.get('/api/usuarios', autenticar, async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, message: 'Acesso negado' });
  const { rows } = await query(`SELECT id, nome, usuario, email, role, pessoas_ids, ativo, created_at FROM usuarios WHERE COALESCE(conta_id, 1) = $1 ORDER BY id`, [req.usuario.conta_id]);
  res.json({ success: true, data: rows });
});

app.post('/api/usuarios', autenticar, async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, message: 'Acesso negado' });
  try {
    const { nome, usuario, senha, email, pessoas_ids } = req.body;
    if (!nome || !usuario || !senha) return res.status(400).json({ success: false, message: 'Nome, usuário e senha são obrigatórios' });
    const { rows } = await query(
      `INSERT INTO usuarios (nome, usuario, senha, email, role, pessoas_ids, conta_id) VALUES ($1, $2, $3, $4, 'viewer', $5, $6) RETURNING id, nome, usuario, email, role, pessoas_ids`,
      [nome, usuario.toLowerCase().trim(), protegerSenha(senha), email || null, JSON.stringify(pessoas_ids || []), req.usuario.conta_id]
    );
    res.json({ success: true, data: rows[0] });
  } catch (e) {
    res.status(400).json({ success: false, message: 'Nome de usuário já existe' });
  }
});

app.patch('/api/usuarios/:id', autenticar, async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, message: 'Acesso negado' });
  try {
    const { senha, pessoas_ids, ativo } = req.body;
    // Só mexe em usuário da própria conta
    const daConta = [req.params.id, req.usuario.conta_id];
    if (senha !== undefined) {
      await query(`UPDATE usuarios SET senha = $1 WHERE id = $2 AND COALESCE(conta_id, 1) = $3`, [protegerSenha(senha), ...daConta]);
    }
    if (pessoas_ids !== undefined) {
      await query(`UPDATE usuarios SET pessoas_ids = $1 WHERE id = $2 AND COALESCE(conta_id, 1) = $3`, [JSON.stringify(pessoas_ids), ...daConta]);
    }
    if (ativo !== undefined) {
      await query(`UPDATE usuarios SET ativo = $1 WHERE id = $2 AND COALESCE(conta_id, 1) = $3`, [ativo, ...daConta]);
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

app.delete('/api/usuarios/:id', autenticar, async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, message: 'Acesso negado' });
  await query(`UPDATE usuarios SET ativo = 0 WHERE id = $1 AND role != 'admin' AND COALESCE(conta_id, 1) = $2`, [req.params.id, req.usuario.conta_id]);
  res.json({ success: true });
});

// 🛡️ Rodar a sentinela de segurança na hora (só admin). ?dry=1 => simula, não apaga.
app.post('/api/admin/sentinela', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, message: 'Acesso negado' });
  try {
    const dry = req.query.dry === '1' || (req.body && req.body.dry === true);
    const r = await require('./services/sentinela').varrer({ apagar: !dry });
    res.json({ success: true, data: r });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ── Auto-cadastro ────────────────────────────────────────────────────────────

const pedidosDeCadastro = new Map(); // um pedido por email a cada 2 minutos

app.post('/api/solicitar-cadastro', async (req, res) => {
  try {
    const { nome, email } = req.body;
    if (!nome || !email) return res.status(400).json({ success: false, message: 'Nome e email são obrigatórios' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email).trim())) return res.status(400).json({ success: false, message: 'Informe um email válido.' });
    if (require('./services/sentinela').emailDescartavel(email)) {
      console.warn('[CADASTRO] bloqueado email descartável:', String(email).toLowerCase().trim());
      return res.status(400).json({ success: false, message: 'Use um email de verdade (não aceitamos email temporário/descartável).' });
    }
    const chavePedido = String(email).toLowerCase().trim();
    if (Date.now() - (pedidosDeCadastro.get(chavePedido) || 0) < 2 * 60 * 1000) return res.status(429).json({ success: false, message: 'Pedido já feito há pouco. Confira seu email.' });
    pedidosDeCadastro.set(chavePedido, Date.now());
    const { rows: existe } = await query(`SELECT id FROM usuarios WHERE email = $1 AND ativo = 1`, [email.toLowerCase().trim()]);
    if (existe.length > 0) return res.status(400).json({ success: false, message: 'Este email já possui cadastro.' });
    const token = require('crypto').randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await query(`INSERT INTO cadastro_tokens (token, nome, email, expires_at) VALUES ($1, $2, $3, $4)`, [token, nome.trim(), email.toLowerCase().trim(), expires]);
    const link = `https://juds.wcom.udi.br/cadastro?token=${token}`;
    const limpo = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    // O link aparece na tela na hora e também vai para o email de quem pediu, para ele não perder.
    const html = `<div style="font-family:Arial,sans-serif;max-width:500px;margin:0 auto;color:#0f172a"><div style="background:#1e40af;padding:20px;border-radius:12px 12px 0 0;text-align:center"><h2 style="color:white;margin:0">🏛️ Juds Brasil</h2><p style="color:rgba(255,255,255,.85);margin:6px 0 0">Seu acesso está quase pronto</p></div><div style="border:1px solid #e2e8f0;border-top:0;padding:24px;border-radius:0 0 12px 12px"><p>Olá, <strong>${limpo(nome.trim())}</strong>!</p><p>Toque no botão para criar seu usuário e sua senha. São ${DIAS_DE_TESTE} dias de teste grátis.</p><a href="${link}" style="display:block;background:#1e40af;color:white;text-align:center;padding:14px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:16px;margin:20px 0">Criar meu acesso</a><p style="background:#f1f5f9;padding:12px;border-radius:6px;font-size:13px">Ou copie o endereço:<br><code style="word-break:break-all">${link}</code></p><p style="color:#64748b;font-size:12px">O link vale por 24 horas e só pode ser usado uma vez. Se você não pediu este acesso, ignore este email.</p></div></div>`;
    enviarEmail({ para: email.toLowerCase().trim(), assunto: '🏛️ Juds Brasil — crie seu acesso (30 dias grátis)', html })
      .catch(e => console.error('[SOLICITAR-CADASTRO] email ao interessado falhou:', e.message));
    require('./services/assinaturas').avisarDono('📝 Pedido de acesso no Juds Brasil', [
      `Nome: ${nome.trim()}`, `Email: ${email.toLowerCase().trim()}`, 'Ele recebeu o link de cadastro na tela e por email. Ainda não criou a conta.',
    ]).catch(() => {});
    res.json({ success: true, message: 'Pronto! O link também foi para o seu email.', link });
  } catch (e) {
    console.error('[SOLICITAR-CADASTRO]', e.message);
    res.status(500).json({ success: false, message: 'Erro: ' + e.message });
  }
});

app.get('/api/cadastro-token/:token', async (req, res) => {
  const { rows } = await query(`SELECT * FROM cadastro_tokens WHERE token = $1 AND usado = 0 AND expires_at > NOW()`, [req.params.token]);
  if (rows.length === 0) return res.status(404).json({ success: false, message: 'Link inválido ou expirado.' });
  res.json({ success: true, data: { nome: rows[0].nome, email: rows[0].email } });
});

app.post('/api/completar-cadastro', async (req, res) => {
  try {
    const { token, cpf, funcao, senha, usuario } = req.body;
    if (!token || !senha || !usuario) return res.status(400).json({ success: false, message: 'Dados incompletos.' });
    const { rows } = await query(`SELECT * FROM cadastro_tokens WHERE token = $1 AND usado = 0 AND expires_at > NOW()`, [token]);
    if (rows.length === 0) return res.status(404).json({ success: false, message: 'Link inválido ou expirado.' });
    const t = rows[0];
    const login = usuario.toLowerCase().trim();
    const { rows: ocupado } = await query(`SELECT id FROM usuarios WHERE usuario = $1`, [login]);
    if (ocupado.length) return res.status(400).json({ success: false, message: 'Este nome de usuário já existe.' });
    // Cada cadastro novo abre uma conta própria (um escritório), com 30 dias de teste. Quem se cadastra é o dono dela.
    const { rows: [conta] } = await query(
      `INSERT INTO contas (nome, email, status, trial_ate) VALUES ($1, $2, 'trial', NOW() + INTERVAL '${DIAS_DE_TESTE} days') RETURNING id, trial_ate`,
      [t.nome, t.email]
    );
    await query(
      `INSERT INTO usuarios (nome, usuario, senha, email, cpf, funcao, role, pessoas_ids, conta_id) VALUES ($1, $2, $3, $4, $5, $6, 'admin', '[]', $7)`,
      [t.nome, login, protegerSenha(senha), t.email, cpf || null, funcao || null, conta.id]
    );
    await query(`UPDATE cadastro_tokens SET usado = 1 WHERE token = $1`, [token]);
    console.log(`[CONTAS] conta ${conta.id} criada em teste até ${new Date(conta.trial_ate).toISOString().slice(0, 10)}`);
    require('./services/assinaturas').avisarCadastroNovo({ nome: t.nome, email: t.email, trial_ate: conta.trial_ate }).catch(() => {});
    res.json({ success: true, message: `Cadastro realizado! Você tem ${DIAS_DE_TESTE} dias de teste. Entre com seu usuário e senha.` });
  } catch (e) {
    if (e.message.includes('unique')) return res.status(400).json({ success: false, message: 'Este nome de usuário já existe.' });
    res.status(500).json({ success: false, message: 'Erro: ' + e.message });
  }
});

// Um pedido de senha por usuário a cada 10 minutos (evita trocar a senha de alguém em sequência).
const pedidosDeSenha = new Map();

app.post('/api/recuperar-senha', async (req, res) => {
  try {
    const { usuario } = req.body;
    if (!usuario) return res.status(400).json({ success: false, message: 'Informe o usuário' });
    const chave = String(usuario).toLowerCase().trim();
    if (Date.now() - (pedidosDeSenha.get(chave) || 0) < 10 * 60 * 1000)
      return res.status(429).json({ success: false, message: 'Pedido já feito há pouco. Confira seu email ou tente de novo em 10 minutos.' });
    pedidosDeSenha.set(chave, Date.now());
    const { rows } = await query(`SELECT id, nome, usuario, email, COALESCE(conta_id, 1) AS conta_id FROM usuarios WHERE (usuario = $1 OR LOWER(email) = $1) AND ativo = 1 ORDER BY (usuario = $1) DESC, id LIMIT 1`, [usuario.toLowerCase().trim()]);
    if (rows.length === 0) return res.status(404).json({ success: false, message: 'Usuário não encontrado' });
    const u = rows[0];
    const novaSenha = senhaTemporaria();
    const destinatario = u.email || (parseInt(u.conta_id) === 1 ? process.env.EMAIL_TO || '' : '');
    if (!destinatario) return res.status(500).json({ success: false, message: 'Nenhum email configurado para este usuário' });
    const emailHtml = `<div style="font-family:Arial,sans-serif;max-width:500px;margin:0 auto"><div style="background:#1e40af;padding:20px;border-radius:12px 12px 0 0;text-align:center"><h2 style="color:white;margin:0">🔑 Recuperação de Senha</h2><p style="color:rgba(255,255,255,.85);margin:6px 0 0">JudicialMonitor</p></div><div style="background:white;padding:24px;border-radius:0 0 12px 12px"><p>Olá, <strong>${u.nome}</strong>!</p><p>Sua nova senha temporária é:</p><div style="background:#f1f5f9;padding:16px;border-radius:8px;text-align:center;font-size:28px;font-weight:bold;letter-spacing:6px;color:#1e40af;margin:16px 0">${novaSenha}</div><p>Login: <code style="background:#f1f5f9;padding:2px 6px;border-radius:4px">${u.usuario}</code></p><p style="color:#64748b;font-size:13px">Por segurança, altere sua senha após o primeiro acesso.</p><a href="https://juds.wcom.udi.br" style="display:block;background:#1e40af;color:white;text-align:center;padding:12px;border-radius:8px;text-decoration:none;font-weight:bold;margin-top:16px">Acessar JudicialMonitor</a></div></div>`;
    const via = await enviarEmail({ para: destinatario, assunto: '🔑 Recuperação de Senha — JudicialMonitor', html: emailHtml });
    console.log(`[RECUPERAR-SENHA] email enviado (${via})`);
    // Só troca a senha depois que o email saiu; se o envio falhar, a senha antiga continua valendo.
    await query(`UPDATE usuarios SET senha = $1 WHERE id = $2`, [protegerSenha(novaSenha), u.id]);
    await query(`DELETE FROM sessoes WHERE usuario_id = $1`, [u.id]);
    res.json({ success: true, message: 'Senha temporária enviada para seu email!' });
  } catch (e) {
    console.error('[RECUPERAR-SENHA]', e.message);
    res.status(500).json({ success: false, message: 'Não foi possível enviar o email. Sua senha atual continua valendo; fale com o administrador.' });
  }
});

// Retorna dados do usuário logado (role, nome)
app.get('/api/me', autenticar, async (req, res) => {
  const u = req.usuario;
  const ate = validadeDaConta(u);
  res.json({ success: true, data: {
    role: u?.role || 'admin',
    nome: u?.usuario_nome || '',
    usuario: u?.usuario_login || '',
    conta: {
      id: u.conta_id,
      nome: u.conta_nome || '',
      situacao: u.conta_id === 1 ? 'dona' : (contaLiberada(u) ? (u.pago_ate && new Date(u.pago_ate) > new Date() ? 'paga' : 'teste') : 'vencida'),
      valida_ate: u.conta_id === 1 ? null : ate,
      dias_restantes: u.conta_id === 1 || !ate ? null : Math.max(0, Math.ceil((ate.getTime() - Date.now()) / 86400000)),
    }
  }});
});

// ── Dados da conta (pessoas, processos, radar, tarefas…) ───────────────────────

require('./rotas-dados')(app, { query, autenticar, isAdmin, verificarPessoaAgora });
require('./rotas-conta').registrarRotasDaConta(app, { query, autenticar });
require('./rotas-chaves')(app, { query, autenticar });

// ── E-mail de rotina do servidor da WCOM (HostGator) para o DONO ───────────────────────────────
// O Gmail não aceita o remetente da HostGator; o Juds já entrega pelo Resend com domínio verificado.
// Esta rota NÃO é um envio livre: o destinatário é sempre o e-mail do dono (conta 1), quem chama
// precisa do segredo que só os dois servidores têm (o mesmo da ponte do CNJ), e há limite por dia.
const rotinaEnvios = { dia: '', n: 0 };
app.post('/api/interno/email-ao-dono', async (req, res) => {
  try {
    const segredo = process.env.CNJ_RELAY_TOKEN || '';
    const recebido = String(req.headers['x-relay-token'] || '');
    if (!segredo || recebido.length !== segredo.length
      || !crypto.timingSafeEqual(Buffer.from(recebido), Buffer.from(segredo))) return res.status(403).json({ ok: false });
    const assunto = String((req.body && req.body.assunto) || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 150);
    const html = String((req.body && req.body.html) || '');
    if (assunto.length < 5 || html.length < 20 || html.length > 200000) return res.status(400).json({ ok: false, motivo: 'assunto ou corpo inválido' });
    const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
    if (rotinaEnvios.dia !== hoje) { rotinaEnvios.dia = hoje; rotinaEnvios.n = 0; }
    if (++rotinaEnvios.n > 12) return res.status(429).json({ ok: false, motivo: 'limite diário' });
    const { rows: [dono] } = await query(`SELECT email FROM contas WHERE id = 1`);
    if (!dono || !dono.email) return res.status(503).json({ ok: false, motivo: 'dono sem e-mail' });
    const por = await enviarEmail({ para: dono.email, assunto, html });
    console.log('[ROTINA] e-mail ao dono enviado:', assunto.slice(0, 60), '·', por);
    res.json({ ok: true, por });
  } catch (e) {
    console.error('[ROTINA] e-mail ao dono falhou:', e.message);
    res.status(502).json({ ok: false, motivo: 'envio falhou' });
  }
});

app.get('/api/health', (req, res) => {
  res.json({ success: true, timestamp: new Date().toISOString(), version: '2.3.0-contas', db: 'postgresql' });
});

// ── SPA fallback ─────────────────────────────────────────────────────────────

app.get('*', (req, res) => {
  res.sendFile(require('path').join(__dirname, '../public/index.html'));
});

// ── Start ────────────────────────────────────────────────────────────────────

async function start() {
  await initSchema();

  testarSmtp(); // diagnóstico da conta de email (não envia nada)
  require('./services/telegram').iniciar(); // liga o robô do Telegram, se houver token

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🏛️  JudicialMonitor Backend rodando na porta ${PORT}`);
    console.log(`🐘 Banco: PostgreSQL (dados permanentes)`);
    console.log(`👤 Monitorando: ${process.env.USER_NAME || 'WENRRY JOSE RODRIGUES'}`);
    console.log(`⏰ Verificação automática a cada ${INTERVALO_HORAS}h\n`);
  });

  cron.schedule(`0 */${INTERVALO_HORAS} * * *`, () => {
    verificarProcessos().catch(console.error);
  });

  // Recado das 8h e das 18h (horário de Brasília) para cada escritório, com novidade ou sem.
  cron.schedule('0 8,18 * * *', () => {
    require('./services/resumo').enviarResumos().catch(e => console.error('[RESUMO]', e.message));
  }, { timezone: 'America/Sao_Paulo' });

  // 📅 Audiência marcada: 7h30 e 17h30 lê a pauta pública do eproc TJMG (sem chave, sem CAPTCHA),
  // avisa pelo Telegram na hora e deixa a novidade pronta para o recado das 8h e das 18h.
  cron.schedule('30 7,17 * * *', () => {
    require('./services/pauta-eproc').conferirPautas()
      .then(r => console.log(`[PAUTA] ${r.processos_tjmg} processo(s) TJMG, ${r.audiencias_lidas} audiência(s) lidas, ${r.novas.length} nova(s), ${r.erros.length} erro(s)`))
      .catch(e => console.error('[PAUTA]', e.message));
  }, { timezone: 'America/Sao_Paulo' });

  // 🅱️ Leitura oficial MNI (advogados com login do eproc gravado): 5h30 e 18h30, antes da memória.
  cron.schedule('30 5,18 * * *', () => {
    require('./services/mni').conferirTodas()
      .then(r => console.log(`[MNI] ${r.contas} conta(s), ${r.processos} processo(s), ${r.novos} movimento(s) novo(s), ${r.erros.length} erro(s)`))
      .catch(e => console.error('[MNI]', e.message));
  }, { timezone: 'America/Sao_Paulo' });

  // 🅰️ Leitura com chave (quem não é advogado): 9h manda o código do tribunal a cada pessoa com chave
  // gravada cujo processo não é aberto há 3 dias. Só a pessoa digita o código.
  cron.schedule('0 9 * * *', async () => {
    try {
      const { query } = require('./database/db');
      await require('./services/eproc-chave').prepararTabelas(query);
      await require('./services/cofre-chaves').prepararTabela(query);
      const { rows } = await query(
        `SELECT DISTINCT u.telegram_chat_id FROM usuarios u JOIN processo_chaves pc ON pc.conta_id = COALESCE(u.conta_id, 1)
         WHERE u.ativo = 1 AND u.telegram_chat_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM leituras_chave l WHERE l.processo_id = pc.processo_id AND l.status = 'lida' AND l.created_at > NOW() - INTERVAL '3 days')`);
      for (const r of rows) await require('./rotas-conta').pedirLeituraComChave(query, r.telegram_chat_id);
    } catch (e) { console.error('[CHAVE]', e.message); }
  }, { timezone: 'America/Sao_Paulo' });

  // 🧠 Memória viva: 6h e 19h o Nemotron junta as novidades na ficha de cada processo (aprende dia a dia).
  cron.schedule('0 6,19 * * *', () => {
    require('./services/memoria-processo').atualizarTodas()
      .then(r => console.log(`[MEMORIA] ${r.processos} processo(s), ${r.atualizados} atualizado(s), ${r.com_ia} pelo Nemotron, ${r.sem_ia} sem IA, ${r.erros.length} erro(s)`))
      .catch(e => console.error('[MEMORIA]', e.message));
  }, { timezone: 'America/Sao_Paulo' });

  // 📋 Aprendizado por usuário: 7h e 20h o Juds atualiza o perfil de cada advogado (só com os dados dele).
  cron.schedule('0 7,20 * * *', () => {
    require('./services/perfil-aprendizado').atualizarTodos()
      .then(r => console.log(`[PERFIL] ${r.contas} conta(s), ${r.atualizados} perfil(is) atualizado(s)`))
      .catch(e => console.error('[PERFIL]', e.message));
  }, { timezone: 'America/Sao_Paulo' });

  // A cada 10 minutos confere no Asaas quem pagou (libera o acesso e avisa o dono, mesmo com a tela do cliente fechada).
  cron.schedule('*/10 * * * *', () => {
    require('./services/assinaturas').conferirTodas().catch(e => console.error('[ASSINATURAS]', e.message));
  });

  // 🛡️ Sentinela de segurança: todo dia 4h varre atrás de invasor e age (só ataque inequívoco apaga; suspeito bloqueia e avisa).
  cron.schedule('0 4 * * *', () => {
    require('./services/sentinela').varrer()
      .then(r => console.log(`[SENTINELA] invasoras=${r.invasoras_apagadas.length} processos_ataque=${r.processos_maliciosos_apagados.length} suspeitos=${r.suspeitos_bloqueados.length} erros=${r.erros.length}`))
      .catch(e => console.error('[SENTINELA]', e.message));
  }, { timezone: 'America/Sao_Paulo' });

  setTimeout(() => verificarProcessos().catch(console.error), 5000);
}

start().catch(err => {
  console.error('Erro ao iniciar:', err);
  process.exit(1);
});
