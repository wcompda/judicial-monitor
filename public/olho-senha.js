// Padrão WCOM: todo campo de senha tem um botão para ver o que foi digitado.
// 👁️ = mostrar a senha · 🙈 = esconder de novo.
// Funciona em qualquer página: basta incluir este arquivo. Não mexe na estrutura da tela;
// o botão fica por cima do campo, acompanhando a posição dele.
(function () {
  if (window.__olhoSenhaWcom) return;
  window.__olhoSenhaWcom = true;
  var pares = []; // { campo, botao }

  function criarBotao(campo) {
    var b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('data-olho-senha', '1');
    b.style.cssText = 'position:fixed;z-index:2147483000;width:40px;height:40px;border:0;background:transparent;' +
      'font-size:22px;line-height:40px;padding:0;cursor:pointer;border-radius:8px;display:none';
    function pintar() {
      var visivel = campo.type === 'text';
      b.textContent = visivel ? '🙈' : '👁️';
      b.setAttribute('aria-label', visivel ? 'Esconder a senha' : 'Mostrar a senha');
      b.title = visivel ? 'Esconder a senha' : 'Mostrar a senha';
      b.setAttribute('aria-pressed', visivel ? 'true' : 'false');
    }
    b.addEventListener('mousedown', function (e) { e.preventDefault(); }); // não tira o cursor do campo
    b.addEventListener('click', function () {
      var pos = campo.selectionStart;
      campo.type = campo.type === 'password' ? 'text' : 'password';
      pintar();
      try { campo.focus(); if (pos !== null) campo.setSelectionRange(pos, pos); } catch (e) {}
    });
    b.addEventListener('focus', function () { b.style.outline = '3px solid #93c5fd'; });
    b.addEventListener('blur', function () { b.style.outline = 'none'; });
    pintar();
    document.body.appendChild(b);
    return b;
  }

  function procurar() {
    var campos = document.querySelectorAll('input[type="password"]');
    for (var i = 0; i < campos.length; i++) {
      var c = campos[i];
      if (c.__olho) continue;
      c.__olho = true;
      c.style.paddingRight = '46px'; // o texto não passa por baixo do botão
      pares.push({ campo: c, botao: criarBotao(c) });
    }
  }

  function posicionar() {
    for (var i = pares.length - 1; i >= 0; i--) {
      var p = pares[i];
      if (!document.body.contains(p.campo)) { p.botao.remove(); pares.splice(i, 1); continue; }
      var r = p.campo.getBoundingClientRect();
      var some = r.width === 0 || r.height === 0 || r.bottom < 0 || r.top > innerHeight;
      p.botao.style.display = some ? 'none' : 'block';
      if (some) continue;
      p.botao.style.left = Math.round(r.right - 44) + 'px';
      p.botao.style.top = Math.round(r.top + (r.height - 40) / 2) + 'px';
    }
  }

  function ciclo() { procurar(); posicionar(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ciclo); else ciclo();
  setInterval(ciclo, 300);
  addEventListener('scroll', posicionar, true);
  addEventListener('resize', posicionar);
})();
