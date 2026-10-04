<?php
/**
 * Juds — ponte para as APIs públicas do CNJ (DJEN e DataJud).
 * Motivo: o CNJ recusa (403/timeout) chamadas vindas do servidor do Railway, que fica fora do Brasil.
 * Este arquivo roda na HostGator (Brasil) e só repassa a consulta. Não guarda nada.
 * Só atende quem manda o segredo no cabeçalho X-Relay-Token e só fala com os dois endereços abaixo.
 * Publicado em: https://wcom.udi.br/jr/relay.php  ·  segredo em /home2/wcomud67/wcom_privado/juds_relay_token.txt
 */
header('Content-Type: application/json; charset=utf-8');
header('X-Robots-Tag: noindex');

$arq = '/home2/wcomud67/wcom_privado/juds_relay_token.txt';
$segredo = is_file($arq) ? trim((string)file_get_contents($arq)) : '';
$recebido = $_SERVER['HTTP_X_RELAY_TOKEN'] ?? '';
if ($segredo === '' || strlen($segredo) < 32 || !hash_equals($segredo, $recebido)) {
    http_response_code(403);
    echo '{"erro":"acesso negado"}';
    exit;
}

$alvo = $_GET['alvo'] ?? '';
$ch = curl_init();
$cab = ['Accept: application/json'];

if ($alvo === 'djen' && $_SERVER['REQUEST_METHOD'] === 'GET') {
    $permitidos = ['nomeParte', 'numeroOab', 'ufOab', 'nomeAdvogado', 'numeroProcesso', 'siglaTribunal',
                   'dataDisponibilizacaoInicio', 'dataDisponibilizacaoFim', 'itensPorPagina', 'pagina'];
    $q = [];
    foreach ($permitidos as $k) if (isset($_GET[$k]) && is_string($_GET[$k]) && strlen($_GET[$k]) <= 200) $q[$k] = $_GET[$k];
    if (!$q) { http_response_code(400); echo '{"erro":"sem filtro"}'; exit; }
    curl_setopt($ch, CURLOPT_URL, 'https://comunicaapi.pje.jus.br/api/v1/comunicacao?' . http_build_query($q));
} elseif ($alvo === 'datajud' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    $indice = $_GET['indice'] ?? '';
    if (!preg_match('/^api_publica_[a-z0-9-]{2,12}$/', $indice)) { http_response_code(400); echo '{"erro":"indice invalido"}'; exit; }
    $corpo = (string)file_get_contents('php://input');
    if (strlen($corpo) > 20000 || json_decode($corpo) === null) { http_response_code(400); echo '{"erro":"corpo invalido"}'; exit; }
    $auth = $_SERVER['HTTP_X_DATAJUD_AUTH'] ?? '';
    if (!preg_match('/^APIKey [A-Za-z0-9+\/=]{20,200}$/', $auth)) { http_response_code(400); echo '{"erro":"chave ausente"}'; exit; }
    $cab[] = 'Authorization: ' . $auth;
    $cab[] = 'Content-Type: application/json';
    curl_setopt($ch, CURLOPT_URL, 'https://api-publica.datajud.cnj.jus.br/' . $indice . '/_search');
    curl_setopt($ch, CURLOPT_POST, true);
    curl_setopt($ch, CURLOPT_POSTFIELDS, $corpo);
} else {
    http_response_code(400);
    echo '{"erro":"alvo invalido"}';
    exit;
}

curl_setopt_array($ch, [
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_HTTPHEADER => $cab,
    CURLOPT_TIMEOUT => 40,
    CURLOPT_CONNECTTIMEOUT => 10,
    CURLOPT_FOLLOWLOCATION => false,
    CURLOPT_SSL_VERIFYPEER => true,
]);
$resp = curl_exec($ch);
$http = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
if ($resp === false) { http_response_code(502); echo json_encode(['erro' => 'origem nao respondeu']); exit; }
http_response_code($http ?: 502);
echo $resp;
