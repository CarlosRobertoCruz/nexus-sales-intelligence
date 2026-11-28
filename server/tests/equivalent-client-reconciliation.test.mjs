import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {PGlite} from '@electric-sql/pglite';
import {HubsoftClient} from '../hubsoft.mjs';
import {normalized} from '../historyNormalization.mjs';
import {upsertRows,rebuild} from '../records.mjs';
import {validateClientReconciliationRequest,planClientReconciliation,captureClientReconciliation,applyClientReconciliation} from '../locationClientReconciliation.mjs';
import {captureServiceLocations,planServiceLocations} from '../locationServiceRepair.mjs';

const spec={"caseId":"attendance-228006-order-51722","attendanceId":"228006","orderId":"51722","protocol":"20260601180539223936","orderNumber":"037226152180539900","oldCustomer":"14614","newCustomer":"12997","serviceId":"22714","openedDay":"2026-06-01","started":"02/06/2026 12:03:13","finished":"02/06/2026 13:26:04","month":"2026-06","scope":"2026-05,2026-06","listPage":2};
const selection=Object.fromEntries(['scope','attendanceId','orderId','oldCustomer','newCustomer','serviceId'].map(k=>[k,spec[k]]));
process.env.TZ='America/Sao_Paulo';
const env={HUBSOFT_API_URL:'https://example.invalid',HUBSOFT_CLIENT_ID:'fake',HUBSOFT_CLIENT_SECRET:'fake',HUBSOFT_USERNAME:'fake',HUBSOFT_PASSWORD:'fake',HUBSOFT_HISTORY_IP_COORDINATED:'true',HUBSOFT_AUTOMATIC_ENABLED:'true'};
const attendance={id_atendimento:spec.attendanceId,protocolo:spec.protocol,codigo_cliente:spec.oldCustomer,nome_razaosocial:'Pessoa ficticia',
  usuario_abertura:'Beatriz',data_cadastro:'01/06/2026',descricao_abertura:'Instalação 600 Mega Combo Plus',tipo_atendimento:'INSTALAÇÃO',status:'Resolvido'};
const order={id_ordem_servico:spec.orderId,numero_ordem_servico:spec.orderNumber,id_atendimento:spec.attendanceId,codigo_cliente:spec.oldCustomer,
  nome_razaosocial:'Pessoa ficticia',tipo:'INSTALAÇÃO',status:'Finalizado',data_cadastro:'01/06/2026 16:15:19',
  data_inicio_programado:'02/06/2026 09:00:00',data_inicio_executado:spec.started,data_termino_executado:spec.finished};
const fresh=()=>({...attendance,codigo_cliente:spec.newCustomer,cliente:{codigo_cliente:spec.newCustomer},
  servico:{id_cliente_servico:spec.serviceId,senha:'NAO_PERSISTIR'},
  ordens_servico:[{...order,codigo_cliente:spec.newCustomer,cliente:{codigo_cliente:spec.newCustomer},servico:{id_cliente_servico:spec.serviceId}}]});
const listed=()=>({...attendance,codigo_cliente:spec.newCustomer,cliente_servico:{id_cliente_servico:spec.serviceId,cliente:{codigo_cliente:spec.newCustomer}}});
function client(options={}){
  const calls=[];let token;
  const gate={interval:1000,token:async work=>token??(token=await work()),invalidateToken:async()=>{token=null;},perform:async(meta,send)=>{
    const response=await send();if(response.status===429)throw Object.assign(new Error('HUBSOFT_LIMITE_AGUARDE'),{code:'HUBSOFT_LIMITE_AGUARDE'});
    if(response.error)throw response.error;return response.data;
  }};
  const api=new HubsoftClient(env,async(url,request)=>{
    const u=new URL(url);calls.push({url:u,method:request.method,redirect:request.redirect});
    if(u.pathname==='/oauth/token')return Response.json({access_token:'NAO_PERSISTIR',expires_in:3600});
    if(u.pathname.endsWith('/cliente/atendimento'))return Response.json({atendimentos:[options.detail??fresh()]});
    if(u.pathname.endsWith('/atendimento/todos')){
      if(options.failList)return Response.json({}, {status:429});
      return Response.json({atendimentos:options.list??[listed()],paginacao:{pagina_atual:2,ultima_pagina:2}});
    }
    if(u.pathname.endsWith('/cliente'))return Response.json({clientes:[{codigo_cliente:spec.newCustomer,servicos:[{id_cliente_servico:spec.serviceId,endereco_instalacao:{bairro:'Muriqui',cidade:'Mangaratiba'}}]}]});
    throw new Error('Unexpected route');
  },async()=>{},gate);
  return {api,calls,gate};
}
async function database(){
  const pg=new PGlite();
  for(const name of ['001_initial.sql','002_history.sql','003_attendance_followups.sql','004_automatic_sync.sql'])await pg.exec(await readFile(new URL('../../database/migrations/'+name,import.meta.url),'utf8'));
  let busy=false;
  const query=(sql,args=[])=>sql.includes('advisory')?Promise.resolve({rows:[{locked:!busy}]}):pg.query(sql,args);
  const db={query,connect:async()=>({query,release(){}})};
  await upsertRows(db,'attendance',[normalized('attendance',attendance)],'hubsoft');
  await upsertRows(db,'serviceOrders',[{...normalized('serviceOrders',order),data_referencia_bi:'data_termino_executado'}],'hubsoft');
  await rebuild(db);
  await query('INSERT INTO application_settings(key,value) VALUES($1,$2)',[budgetKey,{used:1100,maximum:1500}]);
  await query("INSERT INTO history_jobs(id,phase,manifest) VALUES('00000000-0000-4000-8000-000000000001','automatic','{}')");
  await query("INSERT INTO history_pages(job_id,day,stream,page,records,complete) VALUES('00000000-0000-4000-8000-000000000001',$1,'attendance',2,$2,true)",[spec.openedDay,[{id_atendimento:spec.attendanceId}]]);
  return {db,query,pg,busy:v=>{busy=v;}};
}
const sources=async q=>(await q('SELECT * FROM source_records ORDER BY kind,id')).rows;
const events=async q=>(await q('SELECT * FROM commercial_records ORDER BY kind,id')).rows;
const settings=async q=>(await q('SELECT key,value FROM application_settings ORDER BY key')).rows;
const budgetKey=`location_service_budget:v1:${spec.scope}`;
const casePrefix=`location_client_reconciliation:${spec.caseId}`;

const get=async(q,key)=>(await q('SELECT value FROM application_settings WHERE key=$1',[key])).rows[0]?.value;
const put=(q,key,value)=>q('INSERT INTO application_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value',[key,value]);
const prove=(db,api,extra={})=>captureClientReconciliation(db,api,{env,...selection,...extra});
const plan=db=>planClientReconciliation(db,selection);
const apply=(db,proof)=>applyClientReconciliation(db,{...selection,acceptClientChange:true,expectedPreview:proof.previewHash});
const eventId=`sale:os:hubsoft:${spec.orderId}`;
const originKey=`location_service_origin_scope:${spec.month}:sales:${eventId}`;

test('2026: duas rotas, pagina original, previa, auditoria e retomada estrita sem mudar indicadores',async()=>{
  const {db,query,pg}=await database();const {api,calls}=client();
  try{
    const checkpoints=['identity','pending','refresh_constraint'].map(k=>`location_service_${k}:${spec.month}:${eventId}`);
    for(const key of checkpoints)await put(query,key,{fingerprint:'old',id_cliente_servico:spec.serviceId});
    await put(query,'unrelated',{preserved:true});
    const before=await sources(query),commercial=await events(query),history=(await query('SELECT * FROM history_pages')).rows;
    const preview=await plan(db);assert.equal(preview.state,'needs_capture');assert.equal(preview.checkpointsToArchive,3);assert.equal(preview.scope,spec.scope);assert.equal(preview.listPage,2);
    assert.equal(calls.length,0);
    const proof=await prove(db,api);assert.equal(proof.state,'ready_for_review');assert.equal(proof.callsThisRun,3);assert.equal(proof.callsReserved,1103);
    const listing=calls.find(c=>c.url.pathname.endsWith('/atendimento/todos'));
    assert.equal(listing.url.searchParams.get('pagina'),'2');assert.equal(listing.url.searchParams.get('itens_por_pagina'),'50');
    assert.equal(listing.url.searchParams.get('data_inicio'),spec.openedDay);assert.equal(listing.url.searchParams.get('data_fim'),spec.openedDay);
    assert.equal(calls.filter(c=>c.url.pathname.endsWith('/cliente')).length,0);
    assert.equal(JSON.stringify(await settings(query)).includes('NAO_PERSISTIR'),false);
    assert.deepEqual(await sources(query),before);
    await assert.rejects(apply(db,{previewHash:'0'.repeat(64)}),/PREVIA_DIVERGENTE/);
    const result=await apply(db,proof);assert.equal(result.updatedSources,2);assert.equal(result.archivedCheckpoints,3);assert.equal(result.commercialChanges,0);assert.equal(result.geographyPublished,false);
    assert.deepEqual(await events(query),commercial);assert.deepEqual((await query('SELECT * FROM history_pages')).rows,history);
    const after=await sources(query);
    for(let i=0;i<after.length;i++){
      const {client_reconciliation,...payload}=after[i].payload;
      assert.deepEqual(payload,{...before[i].payload,codigo_cliente:spec.newCustomer});assert.equal(client_reconciliation.scope,spec.scope);
    }
    for(const key of checkpoints){assert.equal(await get(query,key),undefined);assert.equal((await get(query,`${casePrefix}:archive:${key}`)).fingerprint,'old');}
    assert.deepEqual(await get(query,'unrelated'),{preserved:true});assert.equal((await get(query,budgetKey)).used,1103);
    assert.equal((await apply(db,proof)).updatedSources,0);assert.equal((await plan(db)).state,'already_applied');
    const captured=await captureServiceLocations(db,api,spec.scope,{env});assert.equal(captured.captured,1);
    assert.equal((await planServiceLocations(db,spec.scope)).readyForReview,1);assert.equal((await get(query,budgetKey)).used,1105);
    assert.equal((await get(query,originKey)).scope,spec.scope);
  }finally{await pg.close();}
});

test('2026: divergencias e falta de servico/tipo/status na segunda rota nao produzem prova',async()=>{
  const {db,query,pg}=await database();
  try{
    const before=await sources(query),commercial=await events(query);
    const cases=[
      {detail:{...fresh(),id_atendimento:'228007'}},
      {detail:{...fresh(),protocolo:'999'}},
      {detail:{...fresh(),cliente:{codigo_cliente:'999'}}},
      {detail:{...fresh(),data_cadastro:'02/06/2026'}},
      {detail:{...fresh(),deleted_at:'2026-11-28'}},
      {detail:{...fresh(),tipo_atendimento:'SUPORTE'}},
      {detail:{...fresh(),status:'Pendente'}},
      {detail:{...fresh(),ordens_servico:[{...fresh().ordens_servico[0],id_ordem_servico:'999'}]}},
      {detail:{...fresh(),ordens_servico:[{...fresh().ordens_servico[0],numero_ordem_servico:'999'}]}},
      {detail:{...fresh(),ordens_servico:[{...fresh().ordens_servico[0],id_atendimento:'999'}]}},
      {detail:{...fresh(),ordens_servico:[{...fresh().ordens_servico[0],tipo:'SUPORTE'}]}},
      {detail:{...fresh(),ordens_servico:[{...fresh().ordens_servico[0],data_termino_executado:'02/06/2026 14:26:04'}]}},
      {detail:{...fresh(),ordens_servico:[{...fresh().ordens_servico[0],servico:undefined}]}},
      {list:[]},{list:[listed(),listed()]},
      {list:[{...listed(),cliente_servico:{cliente:{codigo_cliente:spec.newCustomer}}}]},
      {list:[{...listed(),cliente_servico:{id_cliente_servico:'999',cliente:{codigo_cliente:spec.newCustomer}}}]},
      {list:[{...listed(),status:'Pendente'}]}, {list:[{...listed(),tipo_atendimento:'SUPORTE'}]}, {failList:true}
    ];
    for(const options of cases){
      const {api,gate}=client(options);await assert.rejects(prove(db,api));assert.equal(api.gate,gate);
      assert.deepEqual(await sources(query),before);assert.deepEqual(await events(query),commercial);
      assert.equal((await query("SELECT count(*)::int AS n FROM application_settings WHERE key LIKE 'location_client_reconciliation:%'")).rows[0].n,0);
    }
    assert.ok((await get(query,budgetKey)).used>1100);
  }finally{await pg.close();}
});

test('2026: requer verba existente do lote original, gate, lock e pagina comprovada',async()=>{
  const {db,query,pg,busy}=await database();const {api,calls}=client();
  try{
    await assert.rejects(prove(db,api,{env:{...env,HUBSOFT_HISTORY_IP_COORDINATED:'false'}}),/GATE/);
    busy(true);await assert.rejects(prove(db,api),/SINCRONIZACAO/);busy(false);
    for(const used of [0,-1,1497,1500,1501,'bad']){
      await put(query,budgetKey,{used});await assert.rejects(prove(db,api),/ORCAMENTO/);
    }
    await query('DELETE FROM application_settings WHERE key=$1',[budgetKey]);await assert.rejects(plan(db),/ORCAMENTO/);
    await put(query,budgetKey,{used:1100});
    await assert.rejects(planClientReconciliation(db,{...selection,scope:'2026-06'}),/LOTE_ORIGINAL/);
    assert.equal(await get(query,'location_service_budget:v1:2026-06'),undefined);
    await query('DELETE FROM history_pages');await assert.rejects(plan(db),/PAGINA_NAO_ENCONTRADA/);
    assert.equal((await planClientReconciliation(db,{...selection,listPage:2})).listPage,2);assert.equal(calls.length,0);
  }finally{await pg.close();}
});

test('2026: novos casos usam marcador do lote salvo antes da falha normal, sem herdar excecao pontual',async()=>{
  const {db,query,pg}=await database();
  try{
    const other={...selection,attendanceId:'228007',orderId:'51723'};
    const a={...attendance,id_atendimento:other.attendanceId,protocolo:'20260601180539223937'};
    const o={...order,id_ordem_servico:other.orderId,numero_ordem_servico:'037226152180539901',id_atendimento:other.attendanceId};
    await upsertRows(db,'attendance',[normalized('attendance',a)],'hubsoft');await upsertRows(db,'serviceOrders',[{...normalized('serviceOrders',o),data_referencia_bi:'data_termino_executado'}],'hubsoft');await rebuild(db);
    await assert.rejects(planClientReconciliation(db,{...other,listPage:2}),/LOTE_ORIGINAL_NAO_CONFIRMADO/);
    const marker={version:1,scope:spec.scope,month:spec.month,kind:'sales',eventId:'sale:os:hubsoft:51723',attendanceId:other.attendanceId,orderId:other.orderId,protocol:a.protocolo};
    const key='location_service_origin_scope:2026-06:sales:sale:os:hubsoft:51723';
    await put(query,key,marker);
    const [one,two]=await Promise.all([plan(db),planClientReconciliation(db,{...other,listPage:2})]);
    assert.equal(one.caseId,spec.caseId);assert.equal(two.caseId,'attendance-228007-order-51723');assert.notEqual(one.sourceFingerprint,two.sourceFingerprint);
    await put(query,key,{...marker,scope:'2026-06'});await assert.rejects(planClientReconciliation(db,{...other,listPage:2}),/LOTE_ORIGINAL_DIVERGENTE/);
  }finally{await pg.close();}
});

test('2026: prova expirada/adulterada e checkpoints alterados invalidam hash antes de gravar fontes',async()=>{
  const {db,query,pg}=await database();const {api}=client();
  try{
    const proof=await prove(db,api),original=await get(query,proof.proofKey),before=await sources(query);
    for(const patch of [{scope:'2026-06'},{month:'2026-05'},{listServiceVerified:false},{observedAt:'2000-01-01T00:00:00Z'},{sourceFingerprint:'invalid'}]){
      await put(query,proof.proofKey,{...original,...patch});await assert.rejects(apply(db,proof),/PROVA/);
    }
    await put(query,proof.proofKey,original);await put(query,`location_service_pending:${spec.month}:${eventId}`,{});
    await assert.rejects(apply(db,proof),/PROVA/);assert.deepEqual(await sources(query),before);
    assert.equal((await query("SELECT count(*)::int AS n FROM application_settings WHERE key LIKE '%:archive:%'")).rows[0].n,0);
  }finally{await pg.close();}
});

test('2026: transacao reverte auditoria e importacoes nao sobrescrevem reconciliacao por outro protocolo/numero',async()=>{
  const {db,query,pg}=await database();const {api}=client();
  try{
    const proof=await prove(db,api),before=await sources(query);
    const broken={query,connect:async()=>({release(){},query:(sql,args)=>sql.startsWith('INSERT INTO application_settings')&&args?.[0]===`${casePrefix}:applied`?Promise.reject(new Error('SIMULATED_AUDIT_FAILURE')):query(sql,args)})};
    await assert.rejects(apply(broken,proof),/SIMULATED/);assert.deepEqual(await sources(query),before);
    await apply(db,proof);
    for(const [kind,original,field] of [['attendance',attendance,'protocolo'],['serviceOrders',order,'numero_ordem_servico']]){
      await assert.rejects(upsertRows(db,kind,[normalized(kind,original)],'hubsoft'),/CLIENTE_RECONCILIADO/);
      await assert.rejects(upsertRows(db,kind,[normalized(kind,{...original,codigo_cliente:spec.newCustomer,[field]:'999'})],'hubsoft'),/CLIENTE_RECONCILIADO/);
      await upsertRows(db,kind,[normalized(kind,{...original,codigo_cliente:spec.newCustomer})],'hubsoft');
    }
    const changed=await sources(query);assert.ok(changed.every(r=>r.payload.client_reconciliation?.newCustomer===spec.newCustomer));
  }finally{await pg.close();}
});

test('2026: evento dependente e servico de fonte divergente bloqueiam antes de HTTP',async()=>{
  const {db,query,pg}=await database();const {api,calls}=client();
  try{
    await query("UPDATE source_records SET payload=payload||'{\"id_cliente_servico\":\"999\"}' WHERE kind='serviceOrders'");
    await assert.rejects(prove(db,api),/SERVICO/);
    await query("UPDATE source_records SET payload=payload-'id_cliente_servico' WHERE kind='serviceOrders'");
    await upsertRows(db,'attendance',[normalized('attendance',{...attendance,id_atendimento:'999',protocolo:'999',data_cadastro:'03/06/2026',tipo_atendimento:'CANCELAMENTO',descricao_abertura:'Cancelamento realizado.',descricao_fechamento:'Contrato cancelado.',data_fechamento:'03/06/2026'})],'hubsoft');
    await rebuild(db);await assert.rejects(prove(db,api),/ALTERARIA_INDICADORES/);assert.equal(calls.length,0);
  }finally{await pg.close();}
});

test('2026: selecao invalida e CLI incompleta falham sem importar banco',()=>{
  for(const patch of [{scope:'2025-11,2025-12'},{oldCustomer:spec.newCustomer},{listPage:-1},{attendanceId:'x'},{listPage:1.5},{scope:'2026-01,2026-03'},{extra:true}])assert.throws(()=>validateClientReconciliationRequest({...selection,...patch}));
  for(const args of [
    ['plan','2026-05,2026-06'],
    ['capture','2026-05,2026-06','--attendance',spec.attendanceId,'--attendance',spec.attendanceId],
    ['apply','2026-05,2026-06','--attendance',spec.attendanceId,'--order',spec.orderId,'--from',spec.oldCustomer,'--to',spec.newCustomer,'--service',spec.serviceId],
    ['plan','2025-11,2025-12','--attendance',spec.attendanceId,'--order',spec.orderId,'--from',spec.oldCustomer,'--to',spec.newCustomer,'--service',spec.serviceId]
  ]){
    const result=spawnSync(process.execPath,['server/jobs/reconcile-location-client.mjs',...args],{cwd:new URL('../..',import.meta.url),encoding:'utf8',env:{...process.env,DATABASE_URL:'invalid'}});
    assert.equal(result.status,1);assert.match(result.stderr,/IDENTIFICADOR_INVALIDO|COMANDO_INVALIDO|RECONCILIACAO_/);assert.doesNotMatch(result.stderr,/DATABASE|ECONN/);
  }
});

test('2026: falha da captura registra origem antes do HTTP e impede trocar escopo na retomada',async()=>{
  const {db,query,pg}=await database();const {api}=client();
  try{
    await assert.rejects(captureServiceLocations(db,api,spec.scope,{env,allEvents:true,deferClientConflicts:true}),/OS_DIVERGENTE/);
    const marker=await get(query,originKey);
    assert.equal(marker.scope,spec.scope);assert.equal(marker.attendanceId,spec.attendanceId);assert.equal(marker.orderId,spec.orderId);
    const spent=(await get(query,budgetKey)).used;assert.ok(spent>1100);
    const {api:second,calls}=client();
    await assert.rejects(captureServiceLocations(db,second,'2026-06',{env,allEvents:true,deferClientConflicts:true}),/LOTE_ORIGINAL_DIVERGENTE/);
    assert.equal(calls.length,0);assert.equal((await get(query,budgetKey)).used,spent);
    assert.equal((await plan(db)).state,'needs_capture');
  }finally{await pg.close();}
});

test('2026: contrato da prova continua obrigatorio na captura normal apos reconciliar cliente',async()=>{
  const {db,query,pg}=await database();const {api}=client();
  try{
    const proof=await prove(db,api);await apply(db,proof);
    const changed=fresh();changed.servico={id_cliente_servico:'999'};changed.ordens_servico[0].servico={id_cliente_servico:'999'};
    const {api:other,calls}=client({detail:changed});
    await assert.rejects(captureServiceLocations(db,other,spec.scope,{env}),/SERVICO_DIVERGENTE/);
    assert.equal(calls.filter(c=>c.url.pathname.endsWith('/cliente')).length,0);
    assert.equal((await query("SELECT count(*)::int AS n FROM application_settings WHERE key LIKE 'location_service_evidence:%'")).rows[0].n,0);
    const {api:correct}=client();assert.equal((await captureServiceLocations(db,correct,spec.scope,{env})).captured,1);
  }finally{await pg.close();}
});
