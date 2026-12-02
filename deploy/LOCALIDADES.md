# Localidades comerciais

Os nomes de cobertura ficam em `src/core/config/commercialLocations.ts`. A lista foi fornecida pela equipe em 12/11/2026. Prefixos de pasta, contagens, acentos e aliases convergem para um nome. Cachoeira, Cunhambe e Cunhambebe são consolidados como Muriqui no mapa e no ranking, conforme orientação da equipe. Backbone2 é uma pasta técnica e não recebe ponto no mapa. Sahy sem indicação explícita permanece Sahy; não presumir Bairro ou Condomínios.

## Origem e identificação

O adaptador aceita bairro/cidade textuais ou objetos com nome/descrição no registro e no endereço de instalação, inclusive em cliente_servico. A projeção guarda somente os campos geográficos necessários e a identidade do serviço. O complemento por protocolo pode preencher campos ausentes da outra resposta validada; divergência entre IDs de serviço não é mesclada.

Para vendas, o bairro da OS de instalação vinculada ao atendimento e ao cliente tem prioridade. Em seguida são usados o endereço estruturado do atendimento, cidade e trechos explicitamente identificados como endereço. Menções em conversas e nomes de ruas não comprovam bairro. Centro/Muriqui (incluindo Cunhambebe)/Junqueira em outra cidade explícita não recebem coordenadas de Mangaratiba.

O mapa usa referências regionais aproximadas já cadastradas, sem coordenadas geradas para desconhecidos. Todos os aliases de Muriqui somam no ponto e no ranking Muriqui. Subdivisões do Sahy somam no ponto Sahy e mantêm seus nomes no ranking. Vendas sem localização continuam no total, com aviso separado, inclusive no PDF.

## Recuperar dados já importados

Este reparo é offline: não consulta a Hubsoft nem inicia nova coleta. Recupera apenas bairro/cidade disponíveis no cache local de atendimento por protocolo, validando ID do atendimento, protocolo, cliente, dia e IDs de serviço conhecidos. Campos existentes não são sobrescritos; caches conflitantes são reportados. Campos descartados antes de entrar no cache não podem ser reconstruídos por esta operação. Assim, normalizar nomes não garante identificar todos os registros antigos.

Depois do merge e deploy, API, web e worker automatic devem usar imagens construídas deste commit. Não há migração de banco nova. A recriação do worker usa os checkpoints existentes; não iniciar outro backfill nem apagar páginas/caches.

Na VPS, no diretório do Sales e com a função `dc` habitual, comece com a prévia:

```bash
dc run --rm --no-deps --entrypoint node history server/jobs/rebuild-locations.mjs plan 2025-10,2026-10
```

`plan` abre transação somente leitura, mostra totais e sem-localidade antes/depois, correspondências, divergências e quantidade de fontes a preencher. Aceita um ou dois meses explícitos desde janeiro/2025 até o mês atual. Os meses podem ser não consecutivos porque não há coleta externa. Não imprime nomes ou endereços de clientes.

Para aplicar o mesmo escopo:

```bash
dc run --rm --no-deps --entrypoint node history server/jobs/rebuild-locations.mjs apply 2025-10,2026-10
```

`apply` disputa sem espera o lock compartilhado com o coletor. Se retornar `SINCRONIZACAO_EM_ANDAMENTO`, não houve aplicação; tente depois de concluir a operação ativa. Não é necessário interromper a coleta para executar a prévia. A aplicação é transacional, registra hashes da evidência no banco e bloqueia qualquer diferença em atributos não geográficos dos indicadores publicados. Localizações publicadas fora dos meses pedidos são preservadas. Reexecuções não duplicam fontes/eventos.

Se o relatório continuar com muitos desconhecidos e nenhum cache aproveitável, o próximo diagnóstico precisa verificar a resposta real da origem por OS/serviço exato. Este patch não adiciona rotas de consulta de cliente nem dispara chamadas adicionais. Não preencher bairro por suposição, nem usar o endereço atual de outro serviço do mesmo cliente como endereço histórico da instalação.


## Recuperacao por servico exato (segunda etapa)

O diagnostico real de outubro/2026 encontrou 35 vendas com OS, atendimento e codigo do cliente, mas sem bairro e sem ID de servico normalizado. Isso nao comprova ausencia do endereco na Hubsoft. A documentacao do atendimento retorna `servico.id_cliente_servico`, agora lido e preservado; o cadastro do cliente retorna `servicos[].endereco_instalacao`.

Fontes oficiais: [atendimento](https://github.com/hubsoftbrasil/api/blob/master/docs/source/clientes/atendimento.rst) e [consulta de cliente](https://github.com/hubsoftbrasil/api/blob/master/docs/source/clientes/consulta.rst).

O novo comando e separado do reparo offline. Nao e iniciado por deploy, navegador ou worker automatico. Exige imagem nova da API e worker com o mesmo codigo. Nao ha migracao. A base nao tem teto acumulado por quantidade de linhas (50 mil por arquivo/lote permanecem); esta recuperacao atualiza fontes existentes, sem inserir outros atendimentos/OS.

Na VPS, comece pela previa rapida (somente leitura, sem reclassificar a base inteira):

```bash
dc run --rm --no-deps --entrypoint node history server/jobs/repair-service-locations.mjs plan 2026-10
```

Depois, o primeiro teste captura somente o que couber em quatro chamadas totais, incluindo eventual OAuth. Nao publica indicadores:

```bash
dc run --rm --no-deps --entrypoint node history server/jobs/repair-service-locations.mjs capture 2026-10 4
```

Uma captura consulta o protocolo exato ja vinculado a venda, valida atendimento, cliente, OS, numero e execucao, extrai o ID do servico, e consulta o cliente por codigo exato com limit=1. Dentre os servicos desse cliente, aceita somente o ID comprovado. Consulta o filtro de cancelados apenas se o ID nao apareceu no filtro inicial. Nunca escolhe o primeiro servico nem usa endereco de cobranca/fiscal. A resposta do cliente e reduzida imediatamente a ID, bairro e cidade; contatos, senhas e enderecos completos nao sao persistidos nem impressos.

Exige HUBSOFT_HISTORY_IP_COORDINATED=true, habilitacao historica ou automatica existente, e gate compartilhado de 1 req/s. Cada comando aceita de 4 a 100 chamadas, com teto persistido de 1500 por escopo (ampliado com autorizacao em 17/11/2026) (um ou dois meses explicitos desde janeiro/2025). A reserva ocorre antes do envio, incluindo falhas e OAuth. 429 respeita cooldown; falhas interrompem a execucao. Identidades e evidencias concluidas ficam em checkpoints, evitando repetir protocolos apos interrupcao. O lock compartilhado evita concorrencia com captura/publicacao; ocupado retorna SINCRONIZACAO_EM_ANDAMENTO sem novas chamadas.

Se o piloto funcionar, continuar o mesmo escopo com ate 100 chamadas por execucao e conferir novamente:

```bash
dc run --rm --no-deps --entrypoint node history server/jobs/repair-service-locations.mjs capture 2026-10 100
dc run --rm --no-deps --entrypoint node history server/jobs/repair-service-locations.mjs plan 2026-10
```

**Limitacao historica:** o cadastro mostra o endereco de instalacao atual daquele servico, observado no momento da consulta. Nao comprova que o endereco nunca mudou desde a venda. A evidencia registra essa origem e data; a publicacao exige aceitar explicitamente essa base de endereco. Se a gestao exigir endereco imutavel na data da venda, manter a evidencia para conferencia e obter a fonte historica, sem executar apply.

Para aplicar as evidencias validas apos essa conferencia:

```bash
dc run --rm --no-deps --entrypoint node history server/jobs/repair-service-locations.mjs apply 2026-10 --accept-current-service-address
```

A aplicacao e transacional, verifica se a fonte mudou desde a captura, atualiza somente geografia/ID do servico da OS existente e o campo location da venda correspondente. IDs, datas, planos, atendentes, quantidades e outros meses permanecem intactos. Cidade/bairro existentes divergentes bloqueiam a aplicacao. Ha auditoria com hashes; reexecutar nao duplica eventos. O resultado real da primeira captura deve ser conferido antes de prometer que todos os 35 casos serao recuperados.

Uma listagem futura sem geografia preserva a evidencia recuperada somente quando IDs da OS/atendimento/cliente, numero da OS, execucao e eventual servico continuam iguais. Endereco ou servico explicito divergente nao herda a geografia anterior. Assim, o proximo rebuild nao apaga silenciosamente a recuperacao por receber uma resposta mais pobre.


## Relacao de endereco na consulta de cliente (12/11/2026)

O piloto encontrou o servico exato, mas a resposta veio sem qualquer campo de endereco. A consulta agora solicita explicitamente relacoes=endereco_instalacao, conforme a [documentacao oficial atual](https://docs.hubsoft.com.br/#52a7bdc7-2583-45e9-b2e2-ca1f5796f7b0). Nao ampliar para senhas, parametros ou outros enderecos. O teste HTTP simula a ausencia da relacao quando nao solicitada.

Depois do merge, reconstruir a imagem API e recriar API/automatic com a mesma versao. Nao exige migracao nem rebuild do web. Repetir o piloto capture 2026-10 4 com o coletor parado brevemente e religa-lo ao terminar, inclusive em caso de erro. A identidade ja validada fica no checkpoint: a retomada nao repete o protocolo, preserva o orcamento consumido e nao publica nada. Conferir plan antes de continuar. Se LOCALIDADE_ENDERECO_NAO_RETORNADO persistir, nao presumir que e apenas grafia nem repetir capturas em loop; verificar a resposta real da relacao solicitada.


## Clientes inativos e servico historico ausente (13/11/2026)

A consulta pelo codigo exato inclui inativo=todos, alem dos filtros de servicos ativos/cancelados e relacoes=endereco_instalacao. O parametro documentado evita excluir o cadastro de um cliente hoje inativo; nao comprova que esse era o motivo de toda ausencia de servico antigo. Servico migrado/removido pode continuar indisponivel. Nao usar outro contrato ou inferir bairro.

Se as duas respostas validas nao trouxerem o ID comprovado, a captura guarda LOCALIDADE_SERVICO_NAO_ENCONTRADO como pendencia individual e segue para as demais vendas. A previa separa unresolvedSales/unresolvedByReason, uncaptured (ainda por consultar) e readyForReview. uncaptured=0 sozinho nao significa todos recuperados: conferir unresolvedSales. Pendencias permanecem sem localidade, preservam quantidades e nao sao publicadas como evidencias. Falhas HTTP, 429, autenticacao, pagina cheia/servicos excessivos, conflito de identidade ou bairro ausente continuam interrompendo a captura.

Retomadas normais reutilizam evidencias e pendencias, sem novas chamadas para os casos ja esgotados. A ausencia ativa antiga, obtida sem inativo=todos, nao exclui a consulta nova: seu checkpoint e revalidado pela nova versao do filtro. Identidade e orcamento anteriores sao preservados; nao apagar caches nem reiniciar o lote.

Depois de investigar/corrigir a origem, uma reconsulta explicita dos pendentes usa o mesmo orcamento e limite por execucao:

~~~bash
dc run --rm --no-deps --entrypoint node history server/jobs/repair-service-locations.mjs capture 2025-01,2025-02 100 --retry-unresolved
~~~

Nao executar esse modo em loop. O deploy requer somente nova imagem API e recriacao de API/automatic; sem migracao ou rebuild do web. Para o lote interrompido janeiro/fevereiro de 2025, apos o deploy repetir capture 2025-01,2025-02 100 e plan com o worker parado brevemente na captura e religado ao terminar, inclusive em erro. As quatro evidencias e as treze chamadas ja consumidas permanecem. Conferir a distribuicao antes de aplicar o endereco atual do servico.


## Tres movimentos no mesmo reparo (17/11/2026)

O opt-in --all-events inclui vendas, renovacoes e cancelamentos publicados e sem localidade. Sem a flag os comandos existentes continuam somente vendas. As vendas validam OS de instalacao finalizada e pai exato; renovacoes/cancelamentos validam o atendimento pelo protocolo, ID nativo, cliente, dia e ID do servico. Nao exigem OS de instalacao. Ausencia de servico comprovado fica como LOCALIDADE_SERVICO_NAO_IDENTIFICADO, sem adivinhar contrato.

plan mostra missingEvents e byKind (missing, ready, invalid, unresolved, uncaptured), alem dos totais por tipo. apply registra updatedSales, updatedRenewals e updatedCancellations. Somente location e os campos geograficos/servico/proveniencia da fonte sao atualizados. Cancelamentos mantem motivo, desfecho e relatos; renovacoes mantem status/beneficios; nenhum novo evento e classificado. A geografia recuperada do atendimento sobrevive a uma listagem futura vazia somente com as mesmas identidades e sem novo servico/endereco divergente.

~~~bash
dc run --rm --no-deps --entrypoint node history server/jobs/repair-service-locations.mjs plan 2025-09,2025-10 --all-events
dc run --rm --no-deps --entrypoint node history server/jobs/repair-service-locations.mjs capture 2025-09,2025-10 100 --all-events
dc run --rm --no-deps --entrypoint node history server/jobs/repair-service-locations.mjs apply 2025-09,2025-10 --all-events --accept-current-service-address
~~~

Conferir a previa antes da aplicacao. Parar o worker somente na captura/aplicacao e religa-lo ao terminar, inclusive em erro. Enderecos sao atuais do servico exato, nao prova historica imutavel. O mesmo teto persistido de 1500 inclui TODAS as categorias e as chamadas de vendas ja consumidas; --all-events nao cria outro orcamento. Pode nao caber todo o lote; nesse caso preservar checkpoints e reportar a pendencia, sem zerar contadores nem trocar escopo para contornar o teto. Os meses com vendas ja aplicadas ainda podem ter renovacoes/cancelamentos a recuperar.

Deploy: construir imagem API e recriar API/automatic, sem migracao nem rebuild do web. Nenhuma nova captura e iniciada automaticamente por esse deploy.


## Fuso da validacao automatica (17/11/2026)

O workflow e o teste de reparo usam explicitamente TZ=America/Sao_Paulo, igual ao Dockerfile e compose da API/worker. As datas de atendimento sem horario sao datas do calendario comercial. Em um runner UTC, gerar o indicador com meia-noite local e depois conferir o dia em Sao Paulo deslocava o dia e produzia LOCALIDADE_DATA_DIVERGENTE nos cinco testes novos; a falha foi reproduzida com TZ=UTC. A regra de validacao nao foi relaxada: um teste separado continua recusando um dia efetivamente diferente antes de qualquer chamada. Essa correcao nao exige alterar a VPS, banco ou dados.


## Cobertura de 2025/2026 e teto ampliado (17/11/2026)

O usuario solicitou completar a geografia dos tres tipos de evento em todos os meses importados dos dois anos, em ordem desde janeiro/2025. Setembro/outubro de 2025 era somente o lote em andamento quando --all-events foi adicionado; nao existe dependencia tecnica de comecar por esses meses.

O teto do reparo passa de 500 para 1500 chamadas por lote explicito de ate dois meses. A chave location_service_budget:v1 permanece igual: used=463 continua em 463 apos o deploy, com 1037 chamadas disponiveis, e um contador em 500 pode retomar sem reset. O campo maximum antigo e atualizado na proxima reserva. Preservar 4..100 chamadas por execucao, 1 req/s, limites de meses, locks e verificacoes de identidade. Nao garante que todo lote caiba no novo teto; se esgotado, preservar progresso e reportar. Sem novas chamadas automaticas por deploy, migracao ou rebuild do web.

Primeiro consultar o inventario local dos 24 meses. Nao usa Hubsoft, nao modifica dados, nem reclassifica a base:

~~~bash
dc run --rm --no-deps --entrypoint node history server/jobs/repair-service-locations.mjs inventory 2025,2026
~~~

A tabela mostra sales/renewals/cancellations (totais publicados) e missingSales/missingRenewals/missingCancellations (sem localidade reconhecida). Meses sem registros ficam zerados: isso nao comprova que a importacao daquele mes esteja completa; meses futuros ou sem carga tambem ficam zerados. O inventario nao atesta precisao de coordenadas ou bairro quando ha somente nome generico de municipio.

Depois do deploy, iniciar a previa por janeiro/fevereiro de 2025 e seguir em pares cronologicos ate o ultimo mes importado de 2026. Reaproveitar as vendas ja publicadas e as evidencias existentes; cada captura/aplicacao continua exigindo escopo explicito e conferencia de plan:

~~~bash
dc run --rm --no-deps --entrypoint node history server/jobs/repair-service-locations.mjs plan 2025-01,2025-02 --all-events
~~~

Deploy: construir a imagem API e recriar API/automatic na mesma versao. O teto novo passa a valer nas proximas capturas manuais; a consulta inventory e as previas podem ser executadas com o worker ativo.


## Cliente historico diferente do detalhe atual (19/11/2026)

O diagnostico do atendimento 213646 mostrou cliente 9282 na pagina original, cache de protocolo, staging e base publicada, todos com abertura em 17/11/2025. A consulta atual ao detalhe retornou cliente 8211, sem codigo alternativo. Isso comprova a divergencia entre capturas, sem determinar seu motivo. Nao substituir o cliente historico nem usar o endereco do outro cadastro; a captura interrompida preserva as evidencias ja concluidas.

A opcao --defer-client-conflicts registra LOCALIDADE_CLIENTE_DIVERGENTE como pendencia individual e permite seguir os demais eventos. Exige mesmo ID/protocolo/dia, sem exclusao e com as validacoes restantes de OS/servico. O checkpoint contem somente IDs internos, expectedCustomer/observedCustomer, fingerprint e observedAt. Nao cria identidade nem evidencia de endereco e nao atualiza fonte ou indicador do caso bloqueado. Sem a opcao, a captura continua interrompendo mesmo se o checkpoint ja existir. Um cadastro retornando cliente diferente do solicitado continua erro fatal, inclusive com a opcao.

capture e plan exibem deferredClientConflicts e a contagem continua em unresolvedEvents/unresolvedByReason. uncaptured=0 nao significa lote completo: o conflito permanece em missingEvents e fora da publicacao. apply publica somente evidencias validas dos demais eventos, preservando cliente, quantidades e atributos comerciais do bloqueado. Retomadas com a opcao nao repetem a consulta do conflito; mudanca de fonte/checkpoint bloqueia a retomada.

Depois do merge e deploy da imagem API/automatic, conferir plan e fazer primeiro uma unica captura de ate quatro chamadas, com o coletor parado brevemente e religado ao terminar, inclusive em erro:

~~~bash
dc run --rm --no-deps --entrypoint node history server/jobs/repair-service-locations.mjs plan 2025-11,2025-12 --all-events
dc run --rm --no-deps --entrypoint node history server/jobs/repair-service-locations.mjs capture 2025-11,2025-12 4 --all-events --defer-client-conflicts
dc run --rm --no-deps --entrypoint node history server/jobs/repair-service-locations.mjs plan 2025-11,2025-12 --all-events
~~~

Conferir a previa antes de outras rodadas/aplicacao. Preservar os caches e chamadas anteriores, 1500 por lote, 4..100 por execucao e 1 req/s. O deploy e os scripts antigos nao ativam a opcao. Nao exige migracao nem rebuild do web. O atendimento em conflito continua para revisao do vinculo na origem; esta opcao nao determina qual deveria ser o cliente atual.

Apos investigar/corrigir a origem, uma reconsulta explicita dos pendentes usa --retry-unresolved junto de --defer-client-conflicts, no mesmo escopo e orcamento. Enquanto houver divergencia, manter a pendencia. Se o cliente original e as demais identidades voltarem a coincidir, capturar o endereco do servico exato e remover somente a pendencia resolvida. Nao executar esse modo em loop nem apagar checkpoints para forcar o resultado.


## Reconciliacao pontual do cliente do atendimento 215431 (24/11/2026)

O mesmo atendimento/protocolo e OS foram capturados com codigo_cliente 8211. A interface e as consultas atuais por protocolo e pela listagem diaria concordaram com 14926, servico 22709. Isso comprova a divergencia entre capturas, sem determinar sua causa. O usuario autorizou preparar uma reconciliacao explicita desse caso. Outros conflitos, incluindo o atendimento 213646, continuam sujeitos as regras anteriores.

O novo comando e restrito a atendimento 215431 / protocolo 20251209161519693515 / OS 47911 / numero 037225343161519088 / servico 22709. Nao aceita outros IDs ou meses. Reutiliza a chave location_service_budget:v1:2025-11,2025-12 (1500 acumuladas), lock do coletor e gate compartilhado de 1 req/s. Nao resetar o contador. capture permite ate quatro chamadas, incluindo OAuth/falhas, revalida detalhe e somente a pagina 1 da listagem de 09/12/2025. Se o registro tiver mudado de pagina, reporta ausencia e interrompe; nao varre outras paginas nem escolhe outro cliente. Nao consulta cadastro/endereco de cliente e nao altera a Hubsoft.

plan e apply usam somente o banco local. A simulacao compara a classificacao comercial completa antes/depois da troca do codigo e bloqueia qualquer diferenca nos eventos de venda, renovacao, cancelamento ou reativacao. Registros comerciais publicados nao sao regravados. Nomes, descricoes, motivos, planos, vendedores e datas originais sao preservados. A aplicacao altera apenas codigo_cliente das duas fontes e metadados client_reconciliation. Paginas, history_records, caches historicos e provas anteriores sao preservados. Checkpoints de localidade afetados sao arquivados com seus valores e hashes, removidos apenas do namespace ativo para nova validacao; checkpoints de outros registros e orcamentos permanecem intactos. Uma sincronizacao futura mantem o marcador quando o cliente coincide e falha se tentar restaurar o cliente antigo ou outro servico.

Deploy: construir a imagem API e recriar API/automatic na mesma versao. Sem migracao, rebuild do web ou ativacao automatica. Depois do deploy, com a funcao dc ja definida na pasta do Sales:

```bash
dc run --rm --no-deps --entrypoint node history server/jobs/reconcile-location-client.mjs plan
```

Parar automatic brevemente na captura e religa-lo mesmo em erro:

```bash
(
  set -e
  trap 'dc --profile automation up -d --no-deps --no-build automatic' EXIT
  dc --profile automation stop automatic
  dc run --rm --no-deps -T --entrypoint node history server/jobs/reconcile-location-client.mjs capture
)
dc run --rm --no-deps --entrypoint node history server/jobs/reconcile-location-client.mjs plan
```

Conferir state=ready_for_review, cliente 8211 -> 14926, servico 22709, commercialChanges=0 e os totais. Copiar previewHash real retornado. A prova expira em 24 horas; fonte, eventos relacionados ou checkpoints alterados invalidam a previa. Nova capture e explicita e usa o mesmo orcamento. Nao inventar hash nem usar o da documentacao.

Somente apos revisar a previa, aplicar passando o hash real:

```bash
(
  set -e
  trap 'dc --profile automation up -d --no-deps --no-build automatic' EXIT
  dc --profile automation stop automatic
  dc run --rm --no-deps -T --entrypoint node history \
    server/jobs/reconcile-location-client.mjs apply \
    --accept-client-change --expect-preview HASH_REAL_DA_PREVIA
)
```

A aplicacao e transacional e idempotente; published=true significa reconciliacao das fontes, geographyPublished=false significa que a localidade ainda depende do reparo normal. Depois, conferir plan 2025-11,2025-12 --all-events. Para conferir o caso reconciliado, executar primeiro um piloto capture 2025-11,2025-12 4 somente de vendas (sem --all-events), no mesmo orcamento original, com o worker parado brevemente e religado ao terminar. Investigar a renovacao invalida antes de retomar a captura completa com --all-events --defer-client-conflicts, pois ela continua bloqueando a validacao. Nao aplicar o lote enquanto existir evidencia invalida sem investigacao. Este ajuste nao resolve automaticamente o outro conflito de cliente, a renovacao invalida ou as demais vendas ainda sem captura.


## Evidencia desatualizada por mudanca de fonte (25/11/2026)

A renovacao de dezembro/2025, atendimento 215627, protocolo 20251211172356164035, cliente 4849, passou na validacao da fonte, mas a assinatura atual difere da evidencia capturada. Isso nao identifica quais campos mudaram nem permite aprovar o endereco antigo. As capturas/aplicacoes normais continuam bloqueando qualquer assinatura divergente.

plan-refresh e archive-stale sao procedimentos locais separados, para um evento explicito no mesmo escopo de ate dois meses. Nao fazem HTTP nem alteram fonte, cliente, indicadores, historico ou orcamento. A previa exige evento ainda sem localidade, fonte valida, evidencia antiga integra, sem pendencia concorrente e sem conflito de servico entre fonte e cache. Fonte invalida, exclusao, evidencia ja atual ou checkpoints inconsistentes bloqueiam o procedimento.

Depois do merge/deploy da imagem API/automatic (sem migracao ou rebuild do web), consultar a previa:

```bash
dc run --rm --no-deps --entrypoint node history \
  server/jobs/repair-service-locations.mjs plan-refresh 2025-11,2025-12 \
  renewals renewal:protocolo:20251211172356164035
```

Conferir atendimento 215627, protocolo, cliente e servico retornados, ambas as assinaturas, state=stale_evidence e requiresFreshCapture=true. O hash da previa vincula a fonte atual e todos os checkpoints desse evento. Copiar o previewHash real, sem inventar valores.

Para arquivar, parar o worker brevemente, religa-lo inclusive em erro e executar com o hash revisado:

```bash
(
  set -e
  trap 'dc --profile automation up -d --no-deps --no-build automatic' EXIT
  dc --profile automation stop automatic
  dc run --rm --no-deps -T --entrypoint node history \
    server/jobs/repair-service-locations.mjs archive-stale 2025-11,2025-12 \
    renewals renewal:protocolo:20251211172356164035 \
    --accept-archive --expect-preview HASH_REAL_DA_PREVIA
)
```

O arquivamento e transacional, disputa o lock do coletor e renomeia somente os checkpoints do evento para location_service_evidence_archive:v1:<hash>:checkpoint:<chave-original>, preservando integralmente seus valores. A auditoria registra as assinaturas e hashes, sem copiar textos livres ou nomes. Uma restricao separada guarda a assinatura atual, identidades e servico original: nao e um cache de identidade reutilizavel e nao dispensa a consulta nova ao protocolo. Outra fonte, cliente ou servico continua bloqueando captura/publicacao, inclusive com --defer-client-conflicts. Outros eventos e todas as chamadas consumidas permanecem intactos. Qualquer mudanca de fonte/checkpoint entre previa e arquivamento bloqueia a operacao. Repetir com o mesmo hash retorna already_archived e nao arquiva uma evidencia nova.

O resultado needs_fresh_capture nao aprova endereco. Conferir plan 2025-11,2025-12 --all-events: o caso deixa de estar invalido e passa a uncaptured. Em seguida, uma unica captura padrao de ate quatro chamadas, com --all-events --defer-client-conflicts, deve validar novamente protocolo, ID, cliente, data e servico e consultar somente o endereco de instalacao exato. Usa o mesmo contador de 1500; nao apagar ou editar seu valor. O conflito de cliente do atendimento 213646 continua pendente e nao foi reconciliado por este procedimento. Se a nova captura falhar, preservar arquivos de auditoria e fonte e investigar o erro, sem aprovar o cache antigo. Conferir a nova previa antes de aplicar as localidades validas com --accept-current-service-address.

## Reconciliacao selecionada de vendas equivalentes em 2026

O comando de cliente tambem aceita uma venda de instalacao de 2026 explicitamente selecionada. Nao altera cliente na Hubsoft, nao roda no worker/deploy e nao resolve renovacoes de 2025. O comando legado sem selecao continua reservado ao caso 215431/47911.

Deriva protocolo, numero e datas das duas fontes publicadas. A pagina vem do snapshot do dia de abertura; se nao estiver disponivel, bloqueia. `--list-page N` permite uma pagina explicitamente conferida, nunca varredura. Exige o orcamento existente do lote original; novas capturas normais registram esse lote antes da consulta. O caso 228006/51722, capturado antes desse marcador, fica vinculado exclusivamente a maio/junho conforme o log revisado. Outro caso sem marcador bloqueia, sem criar contador alternativo.

Na VPS, depois de atualizar/reconstruir a imagem da API, com o coletor automatico parado durante `capture`/`apply`:

```bash
dc run --rm --no-deps -T --entrypoint node history \
  server/jobs/reconcile-location-client.mjs plan 2026-05,2026-06 \
  --attendance 228006 --order 51722 --from 14614 --to 12997 --service 22714

dc run --rm --no-deps -T --entrypoint node history \
  server/jobs/reconcile-location-client.mjs capture 2026-05,2026-06 \
  --attendance 228006 --order 51722 --from 14614 --to 12997 --service 22714
```

`plan` e local. `capture` consulta detalhe por protocolo e uma pagina de ate 50 registros de um unico dia, a 1 req/s, usando ate quatro chamadas incluindo OAuth/falhas dentro das mesmas 1500 do lote. Exige cliente e servico exatos nas duas rotas, servico tambem na OS, identidade, datas, tipo/status de atendimento e OS, ausencia de exclusao e simulacao comercial sem qualquer mudanca. Nao consulta endereco nessa etapa. Prova minima, sem nomes/endereco/senha/token, valida por 24 horas.

Revise a previa retornada e use seu `previewHash` real (64 caracteres), sem reaproveitar hash de outra prova:

```bash
dc run --rm --no-deps -T --entrypoint node history \
  server/jobs/reconcile-location-client.mjs apply 2026-05,2026-06 \
  --attendance 228006 --order 51722 --from 14614 --to 12997 --service 22714 \
  --accept-client-change --expect-preview HASH_DA_PREVIA_REVISADA
```

Aplicacao transacional altera somente `codigo_cliente` das duas fontes e adiciona auditoria. Preserva snapshots/historico, textos, contagens e todos os campos comerciais. Arquiva os checkpoints de identidade/evidencia/pendencia/consulta ativa/constraint do evento pelo ID comercial correto (`sale:os:hubsoft:51722`). Importacoes seguintes nao podem desfazer o cliente nem trocar protocolo/numero da mesma identidade reconciliada. Depois retome a captura normal de maio/junho: checkpoints de outros eventos e chamadas ja gastas sao reutilizados. A publicacao de geografia continua separada, com `plan` e `apply --accept-current-service-address`. Sempre reative `automatic` ao finalizar ou interromper.

O servico validado na reconciliacao tambem fica fixado para a captura/publicacao geografica seguinte; uma troca de contrato posterior bloqueia, mesmo que atendimento e OS passem a retornar juntos esse outro contrato.

## Excecao revisada do cancelamento 233283 (30/11/2026)

Ao reconciliar **somente** atendimento 228006 / OS 51722 / cliente 14614 -> 12997 / servico 22714 / lote 2026-05,2026-06, a simulacao mostrou totais inalterados e uma diferenca no cancelamento 233283, protocolo 20260831165640625797, cliente 12997. O usuario autorizou a inclusao dessa OS no detalhe: `availableOrders` passa de 8 para 9 e os cinco IDs exibidos mudam de `[53769,53216,53031,49817,48854]` para `[53769,53216,53031,51722,49817]`. A OS 48854 continua nas fontes, fora somente dos cinco itens exibidos.

Nao e uma permissao geral para ignorar `detail` ou aceitar outras mudancas. A rotina exige exatamente o caso, cliente, servico, fontes, contagens e listas revisados. Compara todos os eventos integralmente, admitindo somente `detail.availableOrders` e `detail.orders` desse cancelamento. Tambem exige igualdade dos itens comuns e do detalhe publicado antes da mudanca. Outra diferenca continua retornando `RECONCILIACAO_ALTERARIA_INDICADORES`; detalhe publicado divergente retorna `RECONCILIACAO_DETALHE_PUBLICADO_DIVERGENTE`.

Os comandos `plan`, `capture` e `apply` permanecem os mesmos da secao anterior. A previa passa a mostrar `commercialChanges: 1`, `indicatorChanges: 0` e `commercialDetailChanges` com protocolo, IDs, contagens e hashes antes/depois. O hash revisado e a prova fresca incluem a classificacao completa e o registro publicado afetado. Uma mudanca concorrente exige nova conferencia/prova. Para casos sem diferenca de detalhe, `commercialChanges` permanece zero.

`apply` grava as duas fontes, os dois campos do detalhe, o arquivamento e a auditoria na mesma transacao serializavel. Nao chama `rebuild`, nao altera datas, localidade, nomes, planos, motivos, status nem quantidades de eventos e nao remove OS. A auditoria registra os IDs e hashes anteriores/posteriores, sem duplicar relatos, nomes ou credenciais. Falha em qualquer escrita faz rollback integral. As provas das duas rotas, gate, locks, quatro chamadas e orcamento original de 1500 continuam obrigatorios. Deploy nao captura nem aplica.

## Proposta da renovacao 213646

O diagnostico de 01/12/2026 confirmou atendimento/protocolo iguais, cliente local 9282 e detalhe atual 8211 com servico 22708. O fluxo especifico prepara essa proposta para revisao; nao transfere automaticamente as permissoes dos casos de venda de 2026 para renovacoes de 2025.

```bash
dc run --rm --no-deps -T --entrypoint node history \
  server/jobs/reconcile-renewal-client.mjs plan

dc run --rm --no-deps -T --entrypoint node history \
  server/jobs/reconcile-renewal-client.mjs capture
```

O caso e fixo: atendimento 213646, protocolo 20251117101414019502, dia 17/11/2025, cliente 9282 -> 8211, servico 22708, lote original 2025-11,2025-12. Nao aceita outros IDs ou periodos. `plan` e local; `capture` exige gate/IP coordenado e usa ate quatro chamadas incluindo OAuth/falhas dentro do contador existente de 1500, sem zerar as 1036 ja consumidas. Consulta detalhe e somente uma pagina de ate 50 registros do dia original. A pagina e derivada do snapshot local; sua ausencia bloqueia. `--list-page N` permite uma pagina explicitamente revisada, sem varredura.

Ambas as rotas devem confirmar ID, protocolo, cliente, dia, tipo/status e servico exato. A simulacao compara todos os campos dos eventos comerciais dos quatro tipos, nao apenas contagens. OS vinculada, evento extra, geografia existente ou qualquer diferenca comercial bloqueiam. Nao consulta endereco nessa fase. A prova valida por 24 horas contem somente identificadores, hash e instante; nunca relatos, nomes, endereco ou credenciais.

**A aplicacao exige aceite expresso dessa proposta apos revisar a previa e as duas rotas.** Use o `previewHash` retornado pela captura fresca:

```bash
dc run --rm --no-deps -T --entrypoint node history \
  server/jobs/reconcile-renewal-client.mjs apply \
  --accept-client-change --expect-preview HASH_DA_PREVIA_REVISADA
```

Pause `automatic` para captura/aplicacao e reative-o ao terminar ou falhar. `apply` modifica somente `codigo_cliente` da fonte desse atendimento e adiciona proveniencia, arquiva os cinco checkpoints dessa renovacao quando presentes e grava auditoria na mesma transacao serializavel. Nao reconstrui nem altera eventos publicados; mantem fontes historicas, snapshots e orcamento. Depois retome `repair-service-locations capture 2025-11,2025-12 4 --all-events`; a captura normal continua exigindo servico 22708, e o `apply --accept-current-service-address` geografico permanece separado.
