import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {HubsoftClient} from '../hubsoft.mjs';
import {normalized} from '../historyNormalization.mjs';
import {classifyStoredRows,upsertRows,rebuild} from '../records.mjs';
import {planClientReconciliation,captureClientReconciliation,applyClientReconciliation} from '../locationClientReconciliation.mjs';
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

const cancellationProtocol='20260831165640625797';
const oldDisplay=['53769','53216','53031','49817','48854'].map(id=>`hubsoft:${id}`);
const newDisplay=['53769','53216','53031','51722','49817'].map(id=>`hubsoft:${id}`);
async function fixture(){
  const state=await database(),{db}=state;
  const dates=[['53769','30/08/2026'],['53216','20/08/2026'],['53031','10/08/2026'],
    ['49817','01/05/2026'],['48854','01/04/2026'],['40000','01/02/2026'],['39999','01/01/2026'],['39998','01/12/2025']];
  await upsertRows(db,'serviceOrders',dates.map(([id,day])=>normalized('serviceOrders',{
    ...order,id_ordem_servico:id,numero_ordem_servico:id,id_atendimento:`9${id}`,codigo_cliente:spec.newCustomer,tipo:'SUPORTE',
    data_cadastro:`${day} 09:00:00`,data_inicio_programado:`${day} 09:00:00`,
    data_inicio_executado:`${day} 10:00:00`,data_termino_executado:`${day} 11:00:00`
  })),'hubsoft');
  await upsertRows(db,'attendance',[normalized('attendance',{
    ...attendance,id_atendimento:'233283',protocolo:cancellationProtocol,codigo_cliente:spec.newCustomer,
    data_cadastro:'31/08/2026',data_fechamento:'31/08/2026',tipo_atendimento:'CANCELAMENTO',
    descricao_abertura:'Cancelamento realizado.',descricao_fechamento:'Contrato cancelado.'
  })],'hubsoft');
  await rebuild(db);
  return state;
}
const cancelled=async query=>(await query("SELECT * FROM commercial_records WHERE kind='cancellations' AND payload->>'id'=$1",[cancellationProtocol])).rows[0];

test('233283: previa explica 8 -> 9, prova fresca e apply atomico preservam totais, campos e fontes historicas',async()=>{
  const {db,query,pg}=await fixture();const {api,calls}=client();
  try{
    const cacheKey=`location_service_identity:${spec.month}:${eventId}`;
    await put(query,cacheKey,{fingerprint:'old',id_cliente_servico:spec.serviceId});
    const beforeSources=await sources(query),beforeEvents=await events(query),beforeCancellation=await cancelled(query);
    const beforeHistory=(await query('SELECT * FROM history_pages')).rows;
    assert.equal(beforeCancellation.payload.detail.availableOrders,8);
    assert.deepEqual(beforeCancellation.payload.detail.orders.map(o=>o.id),oldDisplay);
    const initial=await plan(db);assert.equal(calls.length,0);assert.equal(initial.state,'needs_capture');
    assert.equal(initial.commercialChanges,1);assert.equal(initial.indicatorChanges,0);
    const impact=initial.commercialDetailChanges[0];
    assert.equal(impact.attendanceId,'233283');assert.equal(impact.customer,spec.newCustomer);
    assert.deepEqual(impact.fields,['detail.availableOrders','detail.orders']);
    assert.equal(impact.availableOrdersBefore,8);assert.equal(impact.availableOrdersAfter,9);
    assert.deepEqual(impact.displayedOrdersBefore,oldDisplay);assert.deepEqual(impact.displayedOrdersAfter,newDisplay);
    assert.notEqual(impact.detailHashBefore,impact.detailHashAfter);
    const proof=await prove(db,api);assert.equal(proof.callsThisRun,3);assert.equal(proof.callsReserved,1103);
    assert.deepEqual(await sources(query),beforeSources);assert.deepEqual(await events(query),beforeEvents);
    await assert.rejects(apply(db,{previewHash:initial.previewHash}),/PREVIA_DIVERGENTE/);
    const result=await apply(db,proof);assert.equal(result.updatedSources,2);assert.equal(result.updatedCommercialDetails,1);
    assert.equal(result.commercialChanges,1);assert.equal(result.indicatorChanges,0);assert.equal(result.geographyPublished,false);
    assert.equal(result.archivedCheckpoints,1);assert.deepEqual(result.counts,initial.counts);
    const after=await cancelled(query);assert.equal(after.payload.detail.availableOrders,9);
    assert.deepEqual(after.payload.detail.orders.map(o=>o.id),newDisplay);
    assert.deepEqual(after,{...beforeCancellation,payload:{...beforeCancellation.payload,detail:{
      ...beforeCancellation.payload.detail,availableOrders:9,orders:after.payload.detail.orders}}});
    assert.deepEqual((await events(query)).filter(r=>r.kind!=='cancellations'),beforeEvents.filter(r=>r.kind!=='cancellations'));
    assert.deepEqual((await query('SELECT * FROM history_pages')).rows,beforeHistory);
    const currentSources=await sources(query);
    assert.equal(currentSources.length,beforeSources.length);
    assert.deepEqual(currentSources.filter(r=>!['hubsoft:228006','hubsoft:51722'].includes(r.id)),beforeSources.filter(r=>!['hubsoft:228006','hubsoft:51722'].includes(r.id)));
    assert.ok(currentSources.some(r=>r.kind==='serviceOrders'&&r.id==='hubsoft:48854'));
    const audit=await get(query,result.auditKey);
    assert.deepEqual(audit.commercialDetailChanges,proof.commercialDetailChanges);assert.equal(audit.indicatorChanges,0);
    assert.notEqual(audit.classificationHash,audit.classificationHashAfter);
    assert.doesNotMatch(JSON.stringify(audit),/openingReport|closingReport|serviceReport|Pessoa ficticia|NAO_PERSISTIR/);
    assert.equal(JSON.stringify(await settings(query)).includes('NAO_PERSISTIR'),false);
    assert.equal((await get(query,budgetKey)).used,1103);
    assert.equal((await apply(db,proof)).updatedSources,0);assert.deepEqual(await cancelled(query),after);
    const resumed=await captureServiceLocations(db,api,spec.scope,{env});assert.equal(resumed.captured,1);
    assert.equal((await planServiceLocations(db,spec.scope)).readyForReview,1);assert.equal((await get(query,originKey)).scope,spec.scope);
    assert.equal((await get(query,budgetKey)).used,1105);
  }finally{await pg.close();}
});

test('233283: falha de auditoria reverte detalhe comercial, fontes e arquivamento juntos',async()=>{
  const {db,query,pg}=await fixture();const {api}=client();
  try{
    const key=`location_service_identity:${spec.month}:${eventId}`;
    await put(query,key,{fingerprint:'old',id_cliente_servico:spec.serviceId});
    const proof=await prove(db,api),beforeSources=await sources(query),beforeEvents=await events(query);
    const broken={query,connect:async()=>({release(){},query:(sql,args)=>
      sql.startsWith('INSERT INTO application_settings')&&args?.[0]===`${casePrefix}:applied`?
        Promise.reject(new Error('SIMULATED_AUDIT_FAILURE')):query(sql,args)})};
    await assert.rejects(apply(broken,proof),/SIMULATED_AUDIT_FAILURE/);
    assert.deepEqual(await sources(query),beforeSources);assert.deepEqual(await events(query),beforeEvents);
    assert.equal((await get(query,key)).fingerprint,'old');assert.equal(await get(query,`${casePrefix}:applied`),undefined);
    assert.equal((await query("SELECT count(*)::int AS n FROM application_settings WHERE key LIKE '%:archive:%'")).rows[0].n,0);
    assert.equal((await get(query,budgetKey)).used,1103);
  }finally{await pg.close();}
});

test('233283: detalhe publicado divergente bloqueia antes de HTTP, inclusive relatos diferentes ou detalhe ausente',async()=>{
  const {db,query,pg}=await fixture();const {api,calls}=client();
  try{
    const original=await cancelled(query);
    const bad=[{...original.payload,detail:{...original.payload.detail,availableOrders:7}},
      {...original.payload,detail:{...original.payload.detail,closingReport:'Alterado depois da publicacao'}},
      {...original.payload,detail:null}];
    for(const payload of bad){
      await query("UPDATE commercial_records SET payload=$2 WHERE kind='cancellations' AND id=$1",[original.id,payload]);
      await assert.rejects(prove(db,api),/DETALHE_PUBLICADO_DIVERGENTE/);
      assert.equal(calls.length,0);
    }
    assert.equal((await get(query,budgetKey)).used,1100);
  }finally{await pg.close();}
});

test('233283: outra passagem de contagem ou lista dos cinco diferente nao herda autorizacao',async()=>{
  const {db,query,pg}=await fixture();const {api,calls}=client();
  try{
    const oldest=(await query("DELETE FROM source_records WHERE kind='serviceOrders' AND id='hubsoft:39998' RETURNING *")).rows[0];
    await rebuild(db);await assert.rejects(prove(db,api),/ALTERARIA_INDICADORES/);
    await query('INSERT INTO source_records(kind,id,payload,source) VALUES($1,$2,$3,$4)',[oldest.kind,oldest.id,oldest.payload,oldest.source]);
    await query("UPDATE source_records SET id='hubsoft:53770',payload=jsonb_set(payload,'{id_ordem_servico}','\"53770\"') WHERE kind='serviceOrders' AND id='hubsoft:53769'");
    await rebuild(db);await assert.rejects(prove(db,api),/ALTERARIA_INDICADORES/);assert.equal(calls.length,0);
  }finally{await pg.close();}
});

test('233283: outro cancelamento afetado continua bloqueando mesmo com totais iguais',async()=>{
  const {db,query,pg}=await fixture();const {api,calls}=client();
  try{
    await upsertRows(db,'attendance',[normalized('attendance',{
      ...attendance,id_atendimento:'999',protocolo:'999',codigo_cliente:spec.oldCustomer,data_cadastro:'31/08/2026',data_fechamento:'31/08/2026',
      tipo_atendimento:'CANCELAMENTO',descricao_abertura:'Cancelamento realizado.',descricao_fechamento:'Contrato cancelado.'
    })],'hubsoft');
    await rebuild(db);const before=await events(query);
    await assert.rejects(prove(db,api),/ALTERARIA_INDICADORES/);assert.equal(calls.length,0);
    assert.deepEqual(await events(query),before);
  }finally{await pg.close();}
});

test('233283: excecao nao mascara planos, datas, motivos, relatos comuns ou casos diferentes',async()=>{
  const {db,query,pg}=await fixture();
  try{
    const {reviewCancellationOrderDetail}=await import('../locationCancellationException.mjs');
    const raw=(await query('SELECT kind,id,payload,source FROM source_records ORDER BY kind,id')).rows;
    const project=list=>{const classified=classifyStoredRows(list);return Object.fromEntries(['sales','renewals','cancellations','reactivations'].map(k=>[k,classified[k]]));};
    const before=project(raw),after=project(raw.map(r=>
      r.kind==='attendance'&&r.id==='hubsoft:228006'||r.kind==='serviceOrders'&&r.id==='hubsoft:51722'?
        {...r,payload:{...r.payload,codigo_cliente:spec.newCustomer}}:r));
    const selectionSpec={...spec,generic2026:true};
    for(const mutate of [
      value=>{value.sales[0].planLabel='Outro plano';},
      value=>{value.cancellations[0].reasonId='outro';},
      value=>{value.cancellations[0].date='2026-08-30T12:00:00Z';},
      value=>{value.cancellations[0].detail.closingReport='Outro relato';},
      value=>{value.cancellations[0].detail.orders[0].closingReport='Outro relato da OS';},
      value=>{value.reactivations.push({id:'fake',date:'2026-08-31T12:00:00Z'});}
    ]){
      const changed=structuredClone(after);mutate(changed);
      await assert.rejects(reviewCancellationOrderDetail(db,selectionSpec,raw,before,changed),/ALTERARIA_INDICADORES/);
    }
    for(const patch of [{serviceId:'999'},{orderId:'999'},{scope:'2026-06'},{oldCustomer:'999'}])
      await assert.rejects(reviewCancellationOrderDetail(db,{...selectionSpec,...patch},raw,before,after),/ALTERARIA_INDICADORES/);
  }finally{await pg.close();}
});

test('233283: mudanca no registro publicado invalida hash; nova prova preserva localidade ao atualizar so detalhe',async()=>{
  const {db,query,pg}=await fixture();const {api}=client();
  try{
    const proof=await prove(db,api),before=await sources(query),row=await cancelled(query);
    const updated={...row.payload,location:'Muriqui'};
    await query("UPDATE commercial_records SET payload=$2 WHERE kind='cancellations' AND id=$1",[row.id,updated]);
    await assert.rejects(apply(db,proof),/PROVA/);assert.deepEqual(await sources(query),before);
    assert.deepEqual((await cancelled(query)).payload,updated);
    const freshProof=await prove(db,api);assert.notEqual(freshProof.previewHash,proof.previewHash);
    await apply(db,freshProof);assert.equal((await cancelled(query)).payload.location,'Muriqui');
    assert.equal((await cancelled(query)).payload.detail.availableOrders,9);
  }finally{await pg.close();}
});

test('233283: mudanca comercial de outra fonte depois da prova invalida a aplicacao inteira',async()=>{
  const {db,query,pg}=await fixture();const {api}=client();
  try{
    const proof=await prove(db,api);
    await upsertRows(db,'attendance',[normalized('attendance',{
      ...attendance,id_atendimento:'999',protocolo:'999',codigo_cliente:'777',data_cadastro:'01/07/2026',tipo_atendimento:'RENOVAÇÃO DE CONTRATO'
    })],'hubsoft');
    const before=await sources(query),commercial=await events(query);
    await assert.rejects(apply(db,proof),/PROVA/);
    assert.deepEqual(await sources(query),before);assert.deepEqual(await events(query),commercial);
    assert.equal(await get(query,`${casePrefix}:applied`),undefined);
  }finally{await pg.close();}
});
