import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {PGlite} from '@electric-sql/pglite';
import {HubsoftClient} from '../hubsoft.mjs';
import {normalized} from '../historyNormalization.mjs';
import {upsertRows,rebuild} from '../records.mjs';
import {RENEWAL_CLIENT_CASE as spec} from '../renewalClientCase.mjs';
import {planRenewalClientReconciliation,captureRenewalClientReconciliation,applyRenewalClientReconciliation} from '../renewalClientReconciliation.mjs';
import {applyServiceLocations,captureServiceLocations,planServiceLocations} from '../locationServiceRepair.mjs';

process.env.TZ='America/Sao_Paulo';
const env={HUBSOFT_API_URL:'https://example.invalid',HUBSOFT_CLIENT_ID:'fake',HUBSOFT_CLIENT_SECRET:'fake',HUBSOFT_USERNAME:'fake',HUBSOFT_PASSWORD:'fake',HUBSOFT_HISTORY_IP_COORDINATED:'true',HUBSOFT_AUTOMATIC_ENABLED:'true'};
const attendance={id_atendimento:spec.attendanceId,protocolo:spec.protocol,codigo_cliente:spec.oldCustomer,nome_razaosocial:'Pessoa ficticia',
  usuario_abertura:'Beatriz',data_cadastro:'17/11/2025',descricao_abertura:'Renovacao 600 Mega Combo Plus',tipo_atendimento:'RENOVAÇÃO DE CONTRATO',status:'Resolvido'};
const order={id_ordem_servico:'777',numero_ordem_servico:'777',id_atendimento:'777',codigo_cliente:'777',
  nome_razaosocial:'Outra pessoa ficticia',tipo:'SUPORTE',status:'Finalizado',data_cadastro:'17/11/2025 09:00:00',
  data_inicio_programado:'17/11/2025 09:00:00',data_inicio_executado:'17/11/2025 10:00:00',data_termino_executado:'17/11/2025 11:00:00'};
const fresh=()=>({...attendance,codigo_cliente:spec.newCustomer,cliente:{codigo_cliente:spec.newCustomer},
  servico:{id_cliente_servico:spec.serviceId,senha:'NAO_PERSISTIR'},
  ordens_servico:[]});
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
  await query('INSERT INTO application_settings(key,value) VALUES($1,$2)',[budgetKey,{used:1036,maximum:1500}]);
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
const prove=(db,api,extra={})=>captureRenewalClientReconciliation(db,api,{env,...extra});
const plan=db=>planRenewalClientReconciliation(db);
const apply=(db,proof)=>applyRenewalClientReconciliation(db,{acceptClientChange:true,expectedPreview:proof.previewHash});
const eventId=`renewal:protocolo:${spec.protocol}`;
const originKey=`location_service_origin_scope:${spec.month}:renewals:${eventId}`;

const checkpoint=`location_service_pending:${spec.month}:renewals:${eventId}`;

test('renovacao 213646: proposta offline, duas rotas e aceite/hash corrigem uma fonte com auditoria, sem alterar eventos',async()=>{
  const {db,query,pg}=await database();const {api,calls,gate}=client();
  try{
    await put(query,checkpoint,{fingerprint:'before',code:'LOCALIDADE_CLIENTE_DIVERGENTE'});
    await put(query,'unrelated',{untouched:true});
    const before=await sources(query),commercial=await events(query),history=(await query('SELECT * FROM history_pages')).rows;
    const initial=await plan(db);assert.equal(initial.state,'needs_capture');assert.equal(initial.kind,'renewals');
    assert.equal(initial.checkpointsToArchive,1);assert.equal(initial.counts.renewals,1);assert.equal(calls.length,0);
    await assert.rejects(applyRenewalClientReconciliation(db),/ACEITE/);
    const proof=await prove(db,api);assert.equal(proof.state,'ready_for_review');assert.equal(proof.callsThisRun,3);assert.equal(proof.callsReserved,1039);assert.equal(api.gate,gate);
    assert.deepEqual(await sources(query),before);assert.deepEqual(await events(query),commercial);
    const listing=calls.find(c=>c.url.pathname.endsWith('/atendimento/todos'));
    assert.equal(listing.url.searchParams.get('pagina'),'2');assert.equal(listing.url.searchParams.get('itens_por_pagina'),'50');
    assert.equal(listing.url.searchParams.get('data_inicio'),spec.openedDay);assert.equal(listing.url.searchParams.get('data_fim'),spec.openedDay);
    assert.equal(calls.filter(c=>c.url.pathname.endsWith('/cliente')).length,0);
    await assert.rejects(apply(db,{previewHash:'0'.repeat(64)}),/PREVIA_DIVERGENTE/);
    const result=await apply(db,proof);assert.equal(result.updatedSources,1);assert.equal(result.archivedCheckpoints,1);
    assert.equal(result.commercialChanges,0);assert.equal(result.indicatorChanges,0);assert.equal(result.geographyPublished,false);
    assert.deepEqual(await events(query),commercial);assert.deepEqual((await query('SELECT * FROM history_pages')).rows,history);
    const current=await sources(query),a=current.find(r=>r.kind==='attendance');
    const {client_reconciliation,...payload}=a.payload;
    assert.equal(client_reconciliation.serviceId,spec.serviceId);assert.deepEqual(payload,{...before.find(r=>r.kind==='attendance').payload,codigo_cliente:spec.newCustomer});
    assert.deepEqual(current.filter(r=>r.kind==='serviceOrders'),before.filter(r=>r.kind==='serviceOrders'));
    assert.equal(await get(query,checkpoint),undefined);assert.equal((await get(query,`${casePrefix}:archive:${checkpoint}`)).fingerprint,'before');
    assert.equal((await get(query,'unrelated')).untouched,true);assert.equal((await get(query,budgetKey)).used,1039);
    assert.equal(JSON.stringify(await settings(query)).includes('NAO_PERSISTIR'),false);
    assert.equal((await apply(db,proof)).updatedSources,0);assert.equal((await plan(db)).state,'already_applied');
    const resumed=await captureServiceLocations(db,api,spec.scope,{env,allEvents:true});assert.equal(resumed.captured,1);
    assert.equal((await planServiceLocations(db,spec.scope,{allEvents:true})).readyForReview,1);
    assert.equal((await get(query,originKey)).scope,spec.scope);assert.equal((await get(query,budgetKey)).used,1041);
    const published=await applyServiceLocations(db,spec.scope,{allEvents:true,acceptCurrentServiceAddress:true});
    assert.equal(published.updatedRenewals,1);assert.equal(published.pendingEvents,0);
    assert.equal((await planServiceLocations(db,spec.scope,{allEvents:true})).missingEvents,0);
    const afterGeography=await events(query);
    assert.equal(afterGeography.length,commercial.length);
    const geoRenewal=afterGeography.find(row=>row.kind==='renewals'),oldRenewal=commercial.find(row=>row.kind==='renewals');
    assert.equal(geoRenewal.payload.location,'Muriqui');
    assert.deepEqual({...geoRenewal.payload,location:oldRenewal.payload.location},oldRenewal.payload);
    assert.deepEqual(afterGeography.filter(row=>row.kind!=='renewals'),commercial.filter(row=>row.kind!=='renewals'));
    assert.equal((await plan(db)).state,'already_applied');
  }finally{await pg.close();}
});

test('renovacao 213646: identidade, cliente, data, tipo/status e servico precisam coincidir nas duas rotas',async()=>{
  const {db,query,pg}=await database();
  try{
    const before=await sources(query),commercial=await events(query);
    const cases=[
      {detail:{...fresh(),id_atendimento:'999'}},{detail:{...fresh(),protocolo:'999'}},
      {detail:{...fresh(),codigo_cliente:'999',cliente:{codigo_cliente:'999'}}},
      {detail:{...fresh(),data_cadastro:'18/11/2025'}},{detail:{...fresh(),deleted_at:'2026-12-01'}},
      {detail:{...fresh(),tipo_atendimento:'SUPORTE'}},{detail:{...fresh(),status:'Pendente'}},
      {detail:{...fresh(),servico:undefined}},{detail:{...fresh(),servico:{id_cliente_servico:'999'}}},
      {list:[]},{list:[listed(),listed()]},
      {list:[{...listed(),codigo_cliente:'999',cliente_servico:{id_cliente_servico:spec.serviceId,cliente:{codigo_cliente:'999'}}}]},
      {list:[{...listed(),cliente_servico:{cliente:{codigo_cliente:spec.newCustomer}}}]},
      {list:[{...listed(),cliente_servico:{id_cliente_servico:'999',cliente:{codigo_cliente:spec.newCustomer}}}]},
      {list:[{...listed(),data_cadastro:'18/11/2025'}]},{list:[{...listed(),status:'Pendente'}]},
      {list:[{...listed(),tipo_atendimento:'SUPORTE'}]},{list:[{...listed(),deleted_at:'2026-12-01'}]},{failList:true}
    ];
    for(const option of cases){
      const {api,gate}=client(option);await assert.rejects(prove(db,api));assert.equal(api.gate,gate);
      assert.deepEqual(await sources(query),before);assert.deepEqual(await events(query),commercial);
      assert.equal((await query("SELECT count(*)::int AS n FROM application_settings WHERE key LIKE 'location_client_reconciliation:%'")).rows[0].n,0);
    }
    assert.ok((await get(query,budgetKey)).used>1036);
  }finally{await pg.close();}
});

test('renovacao 213646: gate, lock, orcamento existente e pagina original sao obrigatorios',async()=>{
  const {db,query,pg,busy}=await database();const {api,calls}=client();
  try{
    await assert.rejects(prove(db,api,{env:{...env,HUBSOFT_HISTORY_IP_COORDINATED:'false'}}),/GATE/);
    busy(true);await assert.rejects(prove(db,api),/SINCRONIZACAO/);busy(false);
    for(const used of [0,-1,1497,1500,1501,'bad']){await put(query,budgetKey,{used});await assert.rejects(prove(db,api),/ORCAMENTO/);}
    await query('DELETE FROM application_settings WHERE key=$1',[budgetKey]);await assert.rejects(plan(db),/ORCAMENTO/);
    await put(query,budgetKey,{used:1036});await query('DELETE FROM history_pages');await assert.rejects(plan(db),/PAGINA/);
    assert.equal((await planRenewalClientReconciliation(db,{listPage:2})).listPage,2);
    await assert.rejects(planRenewalClientReconciliation(db,{listPage:-1}),/PAGINA/);assert.equal(calls.length,0);
  }finally{await pg.close();}
});

test('renovacao 213646: outra fonte, geografia, cliente/servico diferente e OS vinculada bloqueiam sem HTTP',async()=>{
  const {db,query,pg}=await database();const {api,calls}=client();
  try{
    const original=(await query("SELECT payload FROM source_records WHERE kind='attendance'")).rows[0].payload;
    for(const patch of [{codigo_cliente:'999'},{id_cliente_servico:'999'},{deleted_at:'2026-12-01'},
      {location_recovery:{source:'already'}},{cliente:{codigo_cliente:spec.oldCustomer}},{tipo_atendimento:'SUPORTE'}]){
      await query("UPDATE source_records SET payload=$1 WHERE kind='attendance'",[{...original,...patch}]);
      await assert.rejects(prove(db,api));
    }
    await query("UPDATE source_records SET payload=$1 WHERE kind='attendance'",[original]);
    await query("UPDATE source_records SET payload=jsonb_set(payload,'{id_atendimento}',$1::jsonb) WHERE kind='serviceOrders'",[JSON.stringify(spec.attendanceId)]);
    await assert.rejects(prove(db,api),/OS_ADICIONAL/);assert.equal(calls.length,0);
  }finally{await pg.close();}
});

test('renovacao 213646: prova adulterada/expirada e checkpoint alterado impedem gravacao',async()=>{
  const {db,query,pg}=await database();const {api}=client();
  try{
    const proof=await prove(db,api),original=await get(query,proof.proofKey),before=await sources(query);
    for(const patch of [{serviceId:'999'},{newCustomer:'999'},{scope:'2025-11'},{observedAt:'2000-01-01T00:00:00Z'},{listVerified:false},{sourceFingerprint:'invalid'}]){
      await put(query,proof.proofKey,{...original,...patch});await assert.rejects(apply(db,proof),/PROVA/);
    }
    await put(query,proof.proofKey,original);await put(query,checkpoint,{});
    await assert.rejects(apply(db,proof),/PROVA/);assert.deepEqual(await sources(query),before);
    assert.equal(await get(query,`${casePrefix}:applied`),undefined);
  }finally{await pg.close();}
});

test('renovacao 213646: falha de auditoria reverte fonte e arquivo; importacao nao desfaz cliente/protocolo',async()=>{
  const {db,query,pg}=await database();const {api}=client();
  try{
    await put(query,checkpoint,{fingerprint:'old'});
    const proof=await prove(db,api),before=await sources(query),commercial=await events(query);
    const broken={query,connect:async()=>({release(){},query:(sql,args)=>sql.startsWith('INSERT INTO application_settings')&&args?.[0]===`${casePrefix}:applied`?Promise.reject(new Error('SIMULATED_AUDIT_FAILURE')):query(sql,args)})};
    await assert.rejects(apply(broken,proof),/SIMULATED/);assert.deepEqual(await sources(query),before);assert.deepEqual(await events(query),commercial);
    assert.equal((await get(query,checkpoint)).fingerprint,'old');assert.equal(await get(query,`${casePrefix}:archive:${checkpoint}`),undefined);
    await apply(db,proof);
    await assert.rejects(upsertRows(db,'attendance',[normalized('attendance',attendance)],'hubsoft'),/CLIENTE_RECONCILIADO/);
    await assert.rejects(upsertRows(db,'attendance',[normalized('attendance',{...attendance,codigo_cliente:spec.newCustomer,protocolo:'999'})],'hubsoft'),/CLIENTE_RECONCILIADO/);
    await upsertRows(db,'attendance',[normalized('attendance',{...attendance,codigo_cliente:spec.newCustomer})],'hubsoft');
    assert.equal((await query("SELECT payload FROM source_records WHERE kind='attendance'")).rows[0].payload.client_reconciliation.caseId,spec.caseId);
  }finally{await pg.close();}
});

test('renovacao 213646: captura geografica posterior permanece fixada ao servico 22708',async()=>{
  const {db,query,pg}=await database();const {api}=client();
  try{
    const proof=await prove(db,api);await apply(db,proof);
    const {api:wrong,calls}=client({detail:{...fresh(),servico:{id_cliente_servico:'999'}}});
    await assert.rejects(captureServiceLocations(db,wrong,spec.scope,{env,allEvents:true}),/SERVICO_DIVERGENTE/);
    assert.equal(calls.filter(c=>c.url.pathname.endsWith('/cliente')).length,0);
    const result=await captureServiceLocations(db,api,spec.scope,{env,allEvents:true});assert.equal(result.captured,1);
    assert.equal((await planServiceLocations(db,spec.scope,{allEvents:true})).readyForReview,1);
    const a=(await query("SELECT payload FROM source_records WHERE kind='attendance'")).rows[0].payload;
    await query("UPDATE source_records SET payload=$1 WHERE kind='attendance'",[{...a,client_reconciliation:{...a.client_reconciliation,attendanceId:'999'}}]);
    await assert.rejects(captureServiceLocations(db,api,spec.scope,{env,allEvents:true}),/AUDITORIA/);
  }finally{await pg.close();}
});

test('renovacao 213646: mudanca comercial concorrente invalida previa global e nao altera fonte',async()=>{
  const {db,query,pg}=await database();const {api}=client();
  try{
    const proof=await prove(db,api);
    await upsertRows(db,'attendance',[normalized('attendance',{...attendance,id_atendimento:'999',protocolo:'999',codigo_cliente:'777'})],'hubsoft');
    const before=await sources(query),commercial=await events(query);
    await assert.rejects(apply(db,proof),/PROVA/);assert.deepEqual(await sources(query),before);assert.deepEqual(await events(query),commercial);
  }finally{await pg.close();}
});

test('renovacao 213646: CLI fixa rejeita outros IDs, periodos e aplicacao sem aceite/hash antes do banco',()=>{
  for(const args of [['capture','213647'],['plan','2025-11'],['capture','--all-events'],['plan','--list-page','-1'],
    ['plan','--list-page','2','--list-page','2'],['apply'],['apply','--expect-preview','0'.repeat(64)],['apply','--accept-client-change','--expect-preview','fake']]){
    const result=spawnSync(process.execPath,['server/jobs/reconcile-renewal-client.mjs',...args],{cwd:new URL('../..',import.meta.url),encoding:'utf8',env:{...process.env,DATABASE_URL:'invalid'}});
    assert.equal(result.status,1);assert.match(result.stderr,/COMANDO_INVALIDO|RECONCILIACAO_/);assert.doesNotMatch(result.stderr,/DATABASE|ECONN/);
  }
});
