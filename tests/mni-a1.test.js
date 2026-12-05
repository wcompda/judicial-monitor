// Teste do caminho B com certificado A1 (.pfx). Gera um certificado descartável com openssl.
// Se não houver openssl, pula as partes que precisam do arquivo (mas ainda testa o envelope).
// Rodar: node tests/mni-a1.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
process.env.JUDS_COFRE_SEGREDO = process.env.JUDS_COFRE_SEGREDO || 'segredo-de-teste-com-mais-de-32-caracteres!!';
const mni = require('../src/services/mni');

let ok = 0;
const t = (nome, fn) => Promise.resolve(fn()).then(() => { ok++; console.log('✅', nome); });

function gerarPfx(senha) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'juds-a1-'));
  const k = path.join(dir, 'k.pem'), c = path.join(dir, 'c.pem'), p = path.join(dir, 't.pfx');
  try {
    execSync(`openssl req -x509 -newkey rsa:2048 -keyout "${k}" -out "${c}" -days 2 -nodes -subj "/CN=TESTE JUDS"`, { stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
    execSync(`openssl pkcs12 -export -inkey "${k}" -in "${c}" -out "${p}" -passout pass:${senha}`, { stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
    return fs.readFileSync(p);
  } catch (e) { return null; }
}

// Banco de mentira em memória para as duas tabelas do MNI.
function bancoFalso() {
  const cert = new Map();
  return {
    cert,
    query: async (sql, args = []) => {
      if (/CREATE TABLE/.test(sql)) return { rows: [] };
      if (/INSERT INTO certificados_mni/.test(sql)) { cert.set(args[0], { conta_id: args[0], usuario: args[1], pfx_cifrado: args[2], senha_cifrada: args[3] }); return { rowCount: 1 }; }
      if (/FROM certificados_mni/.test(sql)) return { rows: [...cert.values()] };
      if (/FROM credenciais_mni/.test(sql)) return { rows: [] };
      if (/FROM processos p JOIN/.test(sql)) return { rows: [{ id: 'p1', numero: '1062203-64.2026.8.13.0702' }] };
      if (/UPDATE certificados_mni/.test(sql)) return { rowCount: 1 };
      if (/INSERT INTO movimentos_mni_vistos/.test(sql)) return { rowCount: 1 };
      if (/INSERT INTO movimentacoes/.test(sql)) return { rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
}

(async () => {
  await t('o envelope sem senha não manda senhaConsultante (caso do certificado)', () => {
    const comSenha = mni.envelopeConsultarProcesso('user', 'segredo', '1062203-64.2026.8.13.0702');
    assert.ok(comSenha.includes('<tip:senhaConsultante>'));
    const soCert = mni.envelopeConsultarProcesso('', '', '1062203-64.2026.8.13.0702');
    assert.ok(!soCert.includes('senhaConsultante'), 'não deveria mandar senha');
    assert.ok(!soCert.includes('idConsultante'), 'não deveria mandar id vazio');
    assert.ok(soCert.includes('<tip:numeroProcesso>10622036420268130702</tip:numeroProcesso>'));
  });

  await t('consultarProcesso usa o transporte do certificado quando há pfx', async () => {
    let usouCert = false, usouFetch = false;
    const transporte = async (end, corpo, cab, pfx, pass) => { usouCert = !!pfx; return { ok: true, status: 200, text: async () => '<sucesso>true</sucesso>' }; };
    const rede = async () => { usouFetch = true; return { ok: true, status: 200, text: async () => '<sucesso>true</sucesso>' }; };
    const r = await mni.consultarProcesso({ numero: '1062203-64.2026.8.13.0702', pfx: Buffer.from('x'), passphrase: 'y', transporte, rede });
    assert.strictEqual(usouCert, true, 'devia usar o certificado');
    assert.strictEqual(usouFetch, false, 'não devia usar o login quando há certificado');
    assert.strictEqual(r.sucesso, true);
  });

  await t('sem pfx, continua no caminho do login (fetch)', async () => {
    let usouFetch = false;
    const rede = async () => { usouFetch = true; return { ok: true, status: 200, text: async () => '<sucesso>true</sucesso>' }; };
    await mni.consultarProcesso({ usuario: 'u', senha: 's', numero: '1062203-64.2026.8.13.0702', rede });
    assert.strictEqual(usouFetch, true);
  });

  const pfx = gerarPfx('senha123');
  if (!pfx) { console.log('⏭️  openssl indisponível: pulei os testes que precisam de .pfx real'); console.log(`\n${ok} de 3 verificações (parcial) passaram`); return; }

  await t('validarCertificado aceita a senha certa e recusa a errada', () => {
    assert.strictEqual(mni.validarCertificado(pfx, 'senha123'), true);
    assert.throws(() => mni.validarCertificado(pfx, 'errada'), /não abriu/);
    assert.throws(() => mni.validarCertificado(Buffer.alloc(0), 'x'), /Envie o arquivo/);
  });

  await t('gravarCertificado cifra o pfx e a rotina lê pela conta do certificado', async () => {
    const db = bancoFalso();
    await mni.gravarCertificado(db.query, 7, pfx.toString('base64'), 'senha123', 'advogado1');
    const guardado = db.cert.get(7);
    assert.ok(guardado && guardado.pfx_cifrado && !guardado.pfx_cifrado.includes('senha123'), 'senha não pode aparecer em claro');
    // A rotina diária deve decifrar e chamar o consultar com o pfx (não com senha de login).
    let recebeuPfx = false, recebeuSenha = false;
    const consultar = async (op) => { recebeuPfx = Buffer.isBuffer(op.pfx) && op.pfx.length === pfx.length; recebeuSenha = op.passphrase === 'senha123'; return { sucesso: true, movimentos: [] }; };
    const relato = await mni.conferirTodas({ db, consultar, intervaloMs: 0 });
    assert.strictEqual(recebeuPfx, true, 'a rotina devia passar o certificado decifrado');
    assert.strictEqual(recebeuSenha, true, 'a rotina devia passar a senha do .pfx (passphrase)');
    assert.strictEqual(relato.contas, 1);
  });

  console.log(`\n${ok} de 5 verificações passaram`);
})().catch(e => { console.error('❌', e.message); process.exit(1); });
