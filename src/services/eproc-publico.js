// Responsabilidade única: construir a URL oficial pública do eproc do TJMG.
// Não recebe nem transporta a chave de acesso; use o fluxo oficial do tribunal.
function urlConsultaPublicaEprocTJMG(numeroProcesso) {
  const numero = String(numeroProcesso || '').replace(/\D/g, '');
  if (numero.length !== 20) return null;
  return `https://eproc-consulta-publica-1g.tjmg.jus.br/eproc/externo_controlador.php?acao=processo_consulta_publica&numero_processo=${numero}`;
}

module.exports = { urlConsultaPublicaEprocTJMG };
