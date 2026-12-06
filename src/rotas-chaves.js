// 🔑 Rotas da chave do processo e 🧠 da memória viva, sempre dentro da conta de quem está logado.
// A chave nunca volta inteira: só a máscara. A leitura com a chave no eproc pede CAPTCHA,
// que só uma pessoa digita (o Juds não resolve CAPTCHA); por isso aqui ela é guardada para esse uso
// e para o link "abrir no eproc".
module.exports = function registrarRotasDeChaves(app, { query, autenticar }) {
  const cofre = require('./services/cofre-chaves');
  const memoria = require('./services/memoria-processo');
  const { urlConsultaPublicaEprocTJMG } = require('./services/eproc-publico');
  const contaDe = (req) => req.usuario.conta_id;
  const erro = (res, e) => res.status(500).json({ success: false, message: e.message });

  async function vinculado(req, processoId) {
    const { rows } = await query(`SELECT 1 FROM conta_processos WHERE conta_id = $1 AND processo_id = $2`, [contaDe(req), processoId]);
    return rows.length > 0;
  }

  app.get('/api/processos/:id/chave', autenticar, async (req, res) => {
    try {
      if (!(await vinculado(req, req.params.id))) return res.status(404).json({ success: false, message: 'Processo não encontrado' });
      await cofre.prepararTabela(query);
      const { rows } = await query(`SELECT mascara, updated_at FROM processo_chaves WHERE conta_id = $1 AND processo_id = $2`, [contaDe(req), req.params.id]);
      const { rows: [p] } = await query(`SELECT numero FROM processos WHERE id = $1`, [req.params.id]);
      res.json({ success: true, data: { tem_chave: rows.length > 0, mascara: rows[0]?.mascara || null, atualizada_em: rows[0]?.updated_at || null, link_eproc: p ? urlConsultaPublicaEprocTJMG(p.numero) : null } });
    } catch (e) { erro(res, e); }
  });

  app.post('/api/processos/:id/chave', autenticar, async (req, res) => {
    try {
      if (!(await vinculado(req, req.params.id))) return res.status(404).json({ success: false, message: 'Processo não encontrado' });
      const mascara = await cofre.gravarChave(query, contaDe(req), req.params.id, req.body?.chave);
      res.json({ success: true, data: { mascara }, message: '🔑 Chave guardada com segurança.' });
    } catch (e) { res.status(400).json({ success: false, message: e.message }); }
  });

  app.delete('/api/processos/:id/chave', autenticar, async (req, res) => {
    try {
      if (!(await vinculado(req, req.params.id))) return res.status(404).json({ success: false, message: 'Processo não encontrado' });
      await cofre.apagarChave(query, contaDe(req), req.params.id);
      res.json({ success: true, message: '🗑️ Chave apagada.' });
    } catch (e) { erro(res, e); }
  });

  // 🅰️ Pede agora a leitura com a chave: o código do tribunal vai para o Telegram de quem pediu.
  app.post('/api/processos/:id/ler-com-chave', autenticar, async (req, res) => {
    try {
      if (!(await vinculado(req, req.params.id))) return res.status(404).json({ success: false, message: 'Processo não encontrado' });
      const { rows: [u] } = req.usuario.usuario_id
        ? await query(`SELECT telegram_chat_id FROM usuarios WHERE id = $1`, [req.usuario.usuario_id]) : { rows: [] };
      if (!u || !u.telegram_chat_id) return res.status(400).json({ success: false, message: 'Ligue o Telegram em Avisos: o código do tribunal chega por lá.' });
      await require('./services/eproc-chave').iniciarLeitura({ query, contaId: contaDe(req), processoId: req.params.id, chatId: u.telegram_chat_id });
      res.json({ success: true, message: '📲 Mandei o código do tribunal no seu Telegram. Responda lá com as 4 letras.' });
    } catch (e) { res.status(400).json({ success: false, message: e.message }); }
  });

  // 🅱️ Login do advogado no eproc para a leitura automática oficial (MNI). A senha nunca volta.
  app.get('/api/conta/mni', autenticar, async (req, res) => {
    try {
      const mni = require('./services/mni');
      await mni.prepararTabelas(query);
      const { rows: [c] } = await query(`SELECT usuario, ultimo_teste, updated_at FROM credenciais_mni WHERE conta_id = $1`, [contaDe(req)]);
      res.json({ success: true, data: c ? { ligado: true, usuario: c.usuario, ultimo_teste: c.ultimo_teste, atualizado_em: c.updated_at } : { ligado: false } });
    } catch (e) { erro(res, e); }
  });

  app.post('/api/conta/mni', autenticar, async (req, res) => {
    try {
      if (req.usuario.role !== 'admin') return res.status(403).json({ success: false, message: 'Só o administrador do escritório grava o login do eproc.' });
      await require('./services/mni').gravarCredencial(query, contaDe(req), req.body?.usuario, req.body?.senha);
      res.json({ success: true, message: '🔐 Login do eproc guardado. A leitura automática roda às 5h30 e às 18h30.' });
    } catch (e) { res.status(400).json({ success: false, message: e.message }); }
  });

  app.delete('/api/conta/mni', autenticar, async (req, res) => {
    try {
      if (req.usuario.role !== 'admin') return res.status(403).json({ success: false, message: 'Só o administrador do escritório apaga o login do eproc.' });
      await require('./services/mni').prepararTabelas(query);
      await query(`DELETE FROM credenciais_mni WHERE conta_id = $1`, [contaDe(req)]);
      res.json({ success: true, message: '🗑️ Login do eproc apagado.' });
    } catch (e) { erro(res, e); }
  });

  // 🪪 Certificado A1 (.pfx) do advogado: funciona sozinho (ao contrário do A3) e pode ser enviado do celular.
  app.get('/api/conta/mni-certificado', autenticar, async (req, res) => {
    try {
      const mni = require('./services/mni');
      await mni.prepararTabelas(query);
      const { rows: [c] } = await query(`SELECT usuario, ultimo_teste, updated_at FROM certificados_mni WHERE conta_id = $1`, [contaDe(req)]);
      res.json({ success: true, data: c ? { ligado: true, usuario: c.usuario, ultimo_teste: c.ultimo_teste, atualizado_em: c.updated_at } : { ligado: false } });
    } catch (e) { erro(res, e); }
  });

  app.post('/api/conta/mni-certificado', autenticar, async (req, res) => {
    try {
      if (req.usuario.role !== 'admin') return res.status(403).json({ success: false, message: 'Só o administrador do escritório grava o certificado A1.' });
      // O .pfx chega em base64 e a senha em texto; a conta digita, o servidor nunca devolve.
      await require('./services/mni').gravarCertificado(query, contaDe(req), req.body?.pfx_base64, req.body?.senha, req.body?.usuario);
      res.json({ success: true, message: '🪪 Certificado A1 guardado e conferido. A leitura automática roda às 5h30 e às 18h30.' });
    } catch (e) { res.status(400).json({ success: false, message: e.message }); }
  });

  app.delete('/api/conta/mni-certificado', autenticar, async (req, res) => {
    try {
      if (req.usuario.role !== 'admin') return res.status(403).json({ success: false, message: 'Só o administrador do escritório apaga o certificado A1.' });
      await require('./services/mni').prepararTabelas(query);
      await query(`DELETE FROM certificados_mni WHERE conta_id = $1`, [contaDe(req)]);
      res.json({ success: true, message: '🗑️ Certificado A1 apagado.' });
    } catch (e) { erro(res, e); }
  });

  app.get('/api/processos/:id/memoria', autenticar, async (req, res) => {
    try {
      if (!(await vinculado(req, req.params.id))) return res.status(404).json({ success: false, message: 'Processo não encontrado' });
      await memoria.prepararTabelas(query);
      const { rows: [m] } = await query(`SELECT texto, versao, atualizado_em FROM processo_memoria WHERE processo_id = $1 AND conta_id = $2`, [req.params.id, contaDe(req)]);
      res.json({ success: true, data: m || null });
    } catch (e) { erro(res, e); }
  });

  // 💡 Dica de acordo + jurisprudência (fonte oficial). A IA parte SÓ da ficha; nada de parecer.
  app.get('/api/processos/:id/dica', autenticar, async (req, res) => {
    try {
      if (!(await vinculado(req, req.params.id))) return res.status(404).json({ success: false, message: 'Processo não encontrado' });
      await memoria.prepararTabelas(query);
      const { rows: [m] } = await query(`SELECT texto FROM processo_memoria WHERE processo_id = $1 AND conta_id = $2`, [req.params.id, contaDe(req)]);
      if (!m) return res.json({ success: true, data: null });
      const { rows: [p] } = await query(`SELECT numero, classe, assunto FROM processos WHERE id = $1`, [req.params.id]);
      const dicas = require('./services/dicas-processo');
      const aprend = require('./services/perfil-aprendizado');
      // Personaliza pela "regra" do próprio advogado + teses anônimas da área (aprende de todos sem vazar).
      const perfil = await aprend.lerPerfil(query, contaDe(req));
      const area = dicas.areaDe(`${m.texto}\n${p && p.assunto || ''}\n${p && p.classe || ''}`);
      const teses = await aprend.tesesDaArea(query, area);
      const dica = await dicas.sugerirDica(p || {}, m.texto, { perfil: perfil && perfil.texto, teses });
      res.json({ success: true, data: dica }); // null se a IA não vier ou não passar na trava
    } catch (e) { erro(res, e); }
  });

  // 👍/👎 A nota do advogado sobre a dica: é isto que faz o perfil dele se autocorrigir.
  app.post('/api/processos/:id/dica/feedback', autenticar, async (req, res) => {
    try {
      if (!(await vinculado(req, req.params.id))) return res.status(404).json({ success: false, message: 'Processo não encontrado' });
      const aprend = require('./services/perfil-aprendizado');
      await aprend.registrarFeedback(query, contaDe(req), {
        processoId: req.params.id, voto: req.body?.voto, nota: req.body?.nota,
        area: req.body?.area, compartilhar: !!req.body?.compartilhar, textoDica: req.body?.texto,
      });
      res.json({ success: true, message: '🧠 Anotado. O Juds vai aprender com isso para as próximas dicas.' });
    } catch (e) { res.status(400).json({ success: false, message: e.message }); }
  });

  // 📋 O perfil aprendido do próprio advogado (a "regra" dele). Só a dele.
  app.get('/api/conta/perfil', autenticar, async (req, res) => {
    try {
      const perfil = await require('./services/perfil-aprendizado').lerPerfil(query, contaDe(req));
      res.json({ success: true, data: perfil || null });
    } catch (e) { erro(res, e); }
  });

  app.post('/api/conta/perfil/atualizar', autenticar, async (req, res) => {
    try {
      const r = await require('./services/perfil-aprendizado').atualizarPerfil(query, contaDe(req));
      res.json({ success: true, data: r, message: r.mudou ? '📋 Perfil atualizado com o que você já tem.' : 'ℹ️ Ainda não deu para atualizar: ' + (r.motivo || '') });
    } catch (e) { erro(res, e); }
  });
};
