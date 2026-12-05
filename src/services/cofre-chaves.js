// 🔑 Cofre das chaves de processo (eproc): cada escritório guarda a chave de cada processo.
// A chave abre o processo inteiro na consulta pública, então é tratada como senha:
// - fica CIFRADA no banco (AES-256-GCM) com o segredo JUDS_COFRE_SEGREDO, que só existe no servidor;
// - nunca volta inteira pela tela nem por e-mail/Telegram: só mascarada (ab••••yz);
// - é de cada conta: outra conta não lê nem sobrescreve.
// Sem JUDS_COFRE_SEGREDO o cofre se recusa a gravar (não guarda chave em claro, nunca).
const crypto = require('crypto');

function segredo() {
  const s = process.env.JUDS_COFRE_SEGREDO;
  if (!s || s.length < 32) return null;
  return crypto.createHash('sha256').update(s).digest();
}

function cifrar(texto) {
  const k = segredo();
  if (!k) throw new Error('Cofre sem segredo configurado (JUDS_COFRE_SEGREDO)');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', k, iv);
  const dados = Buffer.concat([c.update(String(texto), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), dados.toString('base64')].join('.');
}

function decifrar(guardado) {
  const k = segredo();
  if (!k) throw new Error('Cofre sem segredo configurado (JUDS_COFRE_SEGREDO)');
  const [v, iv, tag, dados] = String(guardado || '').split('.');
  if (v !== 'v1') throw new Error('formato de chave desconhecido');
  const d = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(dados, 'base64')), d.final()]).toString('utf8');
}

const mascarar = (chave) => {
  const c = String(chave || '');
  return c.length <= 4 ? '••••' : `${c.slice(0, 2)}••••${c.slice(-2)}`;
};

// A chave do eproc é um código curto de letras e números (o fórum entrega no papel).
function limparChave(chave) {
  const c = String(chave || '').trim().replace(/\s+/g, '');
  return /^[A-Za-z0-9]{6,40}$/.test(c) ? c : null;
}

async function prepararTabela(query) {
  await query(`CREATE TABLE IF NOT EXISTS processo_chaves (
    conta_id INTEGER NOT NULL,
    processo_id TEXT NOT NULL,
    chave_cifrada TEXT NOT NULL,
    mascara TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (conta_id, processo_id)
  )`);
}

async function gravarChave(query, contaId, processoId, chave) {
  const limpa = limparChave(chave);
  if (!limpa) throw new Error('Chave inválida: use só letras e números, como está no papel do fórum');
  await prepararTabela(query);
  await query(
    `INSERT INTO processo_chaves (conta_id, processo_id, chave_cifrada, mascara) VALUES ($1,$2,$3,$4)
     ON CONFLICT (conta_id, processo_id) DO UPDATE SET chave_cifrada = $3, mascara = $4, updated_at = NOW()`,
    [contaId, processoId, cifrar(limpa), mascarar(limpa)]);
  return mascarar(limpa);
}

async function lerChave(query, contaId, processoId) {
  await prepararTabela(query);
  const { rows } = await query(`SELECT chave_cifrada FROM processo_chaves WHERE conta_id = $1 AND processo_id = $2`, [contaId, processoId]);
  return rows.length ? decifrar(rows[0].chave_cifrada) : null;
}

async function apagarChave(query, contaId, processoId) {
  await prepararTabela(query);
  await query(`DELETE FROM processo_chaves WHERE conta_id = $1 AND processo_id = $2`, [contaId, processoId]);
}

module.exports = { cifrar, decifrar, mascarar, limparChave, gravarChave, lerChave, apagarChave, prepararTabela };
