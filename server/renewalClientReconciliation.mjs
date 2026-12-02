import {createHash,randomUUID} from 'node:crypto';
import {RENEWAL_CLIENT_CASE as spec} from './renewalClientCase.mjs';
import {classifyStoredRows} from './records.mjs';
import {exactId,localDay} from './historyPolicy.mjs';
import {clientCode,normalizeDate} from './historyNormalization.mjs';
import {serviceIdentity} from './locationFields.mjs';
import {canonicalLocation} from '../server-dist/commercial.js';
import {validateLocationTarget,checkedLocationDetail,withLocationRepairLock} from './locationServiceRepair.mjs';

const prefix=`location_client_reconciliation:${spec.caseId}`;
const headKey=`${prefix}:head`,auditKey=`${prefix}:applied`,budgetKey=`location_service_budget:v1:${spec.scope}`;
const MAX_CALLS=1500,MAX_AGE_MS=24*60*60*1000;
const fail=code=>{throw Object.assign(new Error(code),{code});};
function stable(value){
  if(value instanceof Date)return value.toISOString();
  if(Array.isArray(value))return value.map(stable);
  if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])]));
  return value;
}
const hash=value=>createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const read=async(db,key)=>(await db.query('SELECT value FROM application_settings WHERE key=$1',[key])).rows[0]?.value;
const save=(db,key,value)=>db.query('INSERT INTO application_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=excluded.value',[key,JSON.stringify(value)]);
const kinds=['sales','renewals','cancellations','reactivations'];
const normalize=value=>String(value?.descricao??value?.nome??value?.prefixo??value??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toLowerCase();
function classification(rows){
  const result=classifyStoredRows(rows.filter(row=>row.payload.publication_scope!=='manual_staging'));
  if(!result)fail('RECONCILIACAO_CLASSIFICACAO_INDISPONIVEL');
  return Object.fromEntries(kinds.map(kind=>[kind,[...result[kind]].sort((a,b)=>String(a.businessKey??a.id).localeCompare(String(b.businessKey??b.id)))]));
}
export function validateRenewalListPage(listPage){
  if(listPage!==undefined&&(!Number.isSafeInteger(listPage)||listPage<0||listPage>9999))fail('RECONCILIACAO_PAGINA_INVALIDA');
  return listPage;
}
async function snapshot(db,override){
  validateRenewalListPage(override);
  const sources=(await db.query('SELECT kind,id,payload,source FROM source_records ORDER BY kind,id')).rows;
  const attendance=sources.find(row=>row.kind==='attendance'&&row.id===`hubsoft:${spec.attendanceId}`);
  if(!attendance)fail('RECONCILIACAO_FONTE_AUSENTE');
  const a=attendance.payload,applied=await read(db,auditKey),marker=a.client_reconciliation;
  if(applied){
    if(!Object.entries(spec).every(([key,value])=>applied[key]===value&&marker?.[key]===value)||
       exactId(a.id_atendimento)!==spec.attendanceId||exactId(a.protocolo)!==spec.protocol||
       localDay(a.data_cadastro)!==spec.openedDay||a.codigo_cliente!==spec.newCustomer||marker?.auditKey!==auditKey)
      fail('RECONCILIACAO_AUDITORIA_DIVERGENTE');
    return {applied:true};
  }
  if(attendance.source!=='hubsoft'||marker||a.deleted_at||a.classification_status||
     ['manual_staging','installation_context'].includes(a.publication_scope)||a.cliente||a.cliente_servico?.cliente)
    fail('RECONCILIACAO_FONTE_INVALIDA');
  if(exactId(a.id_atendimento)!==spec.attendanceId||exactId(a.protocolo)!==spec.protocol||localDay(a.data_cadastro)!==spec.openedDay)
    fail('RECONCILIACAO_IDENTIDADE_DIVERGENTE');
  if(exactId(a.codigo_cliente)!==spec.oldCustomer||exactId(clientCode(a))!==spec.oldCustomer)fail('RECONCILIACAO_CLIENTE_ESPERADO_DIVERGENTE');
  if(serviceIdentity(a)&&serviceIdentity(a)!==spec.serviceId)fail('HUBSOFT_SERVICO_DIVERGENTE');
  if(sources.some(row=>row.kind==='serviceOrders'&&String(row.payload.id_atendimento)===spec.attendanceId))fail('RECONCILIACAO_OS_ADICIONAL');
  const events=(await db.query(`SELECT kind,id,event_date,payload,
    to_char(event_date AT TIME ZONE 'America/Sao_Paulo','YYYY-MM-DD') AS "eventDay" FROM commercial_records
    WHERE (kind='sales' AND payload->>'attendanceId'=$1)
       OR (kind IN ('renewals','cancellations') AND payload->>'id'=$2)
    ORDER BY kind,id`,[attendance.id,spec.protocol])).rows;
  if(events.length!==1||events[0].kind!=='renewals')fail('RECONCILIACAO_EVENTO_ADICIONAL');
  const event=events[0];
  if(event.eventDay!==spec.openedDay)fail('RECONCILIACAO_DATA_COMERCIAL_DIVERGENTE');
  if(canonicalLocation(event.payload.location)||a.location_recovery)fail('RECONCILIACAO_GEOGRAFIA_EXISTENTE');
  const target={kind:spec.kind,id:event.id,sale:event.payload,attendance:a,attendanceSourceId:attendance.id,month:spec.month,eventDay:spec.openedDay};
  validateLocationTarget(target);
  const changed={...attendance,payload:{...a,codigo_cliente:spec.newCustomer}};
  const candidate={...target,attendance:changed.payload};validateLocationTarget(candidate);
  const before=classification(sources),after=classification(sources.map(row=>row===attendance?changed:row));
  const classificationHash=hash(before);
  if(classificationHash!==hash(after))fail('RECONCILIACAO_ALTERARIA_INDICADORES');
  const keys=['evidence','identity','active_miss','pending','refresh_constraint'].map(kind=>`location_service_${kind}:${spec.month}:renewals:${event.id}`);
  const checkpoints=(await db.query('SELECT key,value FROM application_settings WHERE key=ANY($1::text[]) ORDER BY key',[keys])).rows;
  for(const checkpoint of checkpoints)if(serviceIdentity(checkpoint.value)&&serviceIdentity(checkpoint.value)!==spec.serviceId)fail('HUBSOFT_SERVICO_DIVERGENTE');
  const budget=await read(db,budgetKey),used=Number(budget?.used);
  if(!budget||!Number.isInteger(used)||used<1||used>MAX_CALLS)fail('RECONCILIACAO_ORCAMENTO_DO_LOTE_AUSENTE_OU_INVALIDO');
  let listPage=override;
  if(listPage===undefined){
    const found=await db.query(`SELECT p.page FROM history_pages p JOIN history_jobs j ON j.id=p.job_id
      WHERE p.stream='attendance' AND p.day=$1::date AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(p.records) AS r(item) WHERE r.item->>'id_atendimento'=$2)
      ORDER BY j.created_at DESC,p.job_id,p.page LIMIT 1`,[spec.openedDay,spec.attendanceId]);
    if(!found.rows.length)fail('RECONCILIACAO_PAGINA_NAO_ENCONTRADA');
    listPage=validateRenewalListPage(Number(found.rows[0].page));
  }
  return {attendance,target,candidate,changed,checkpoints,used,listPage,classificationHash,
    fingerprint:hash({attendance,event,checkpoints,classificationHash,listPage}),
    counts:Object.fromEntries(kinds.map(kind=>[kind,before[kind].length]))};
}
function checkedCurrent(state,raw){
  if(!raw||exactId(raw.id_atendimento)!==spec.attendanceId||exactId(raw.protocolo)!==spec.protocol||
     exactId(clientCode(raw))!==spec.newCustomer||raw.deleted_at||
     localDay(normalizeDate(raw.data_cadastro_br??raw.data_cadastro))!==spec.openedDay)fail('RECONCILIACAO_RETORNO_DIVERGENTE');
  if(serviceIdentity(raw)!==spec.serviceId)fail('HUBSOFT_SERVICO_DIVERGENTE');
  if(normalize(raw.tipo_atendimento)!==normalize(state.attendance.payload.tipo_atendimento)||
     normalize(raw.status)!==normalize(state.attendance.payload.status))fail('RECONCILIACAO_ATENDIMENTO_DIVERGENTE');
}
async function preview(db,state){
  if(state.applied)return {caseId:spec.caseId,state:'already_applied',published:false};
  const head=await read(db,headKey);
  if(head&&!(typeof head.proofKey==='string'&&head.proofKey.startsWith(`${prefix}:proof:`)))fail('RECONCILIACAO_PROVA_INVALIDA_OU_EXPIRADA');
  const proof=head?await read(db,head.proofKey):undefined;
  if(head&&!proof)fail('RECONCILIACAO_PROVA_INVALIDA_OU_EXPIRADA');
  if(proof&&(!Object.entries(spec).every(([key,value])=>proof[key]===value)||
     proof.sourceFingerprint!==state.fingerprint||proof.listPage!==state.listPage||proof.detailVerified!==true||proof.listVerified!==true||
     !Number.isFinite(Date.parse(proof.observedAt))||Date.parse(proof.observedAt)>Date.now()||Date.now()-Date.parse(proof.observedAt)>MAX_AGE_MS))
    fail('RECONCILIACAO_PROVA_INVALIDA_OU_EXPIRADA');
  const result={...spec,state:proof?'ready_for_review':'needs_capture',listPage:state.listPage,
    sourceFingerprint:state.fingerprint,counts:state.counts,commercialChanges:0,indicatorChanges:0,
    checkpointsToArchive:state.checkpoints.length,proofKey:head?.proofKey??null,observedAt:proof?.observedAt??null,published:false};
  return {...result,previewHash:hash(result)};
}
export async function planRenewalClientReconciliation(db,{listPage}={}){return preview(db,await snapshot(db,listPage));}
export async function captureRenewalClientReconciliation(pool,client,{env=process.env,listPage}={}){
  if(env.HUBSOFT_HISTORY_IP_COORDINATED!=='true'||!(env.HUBSOFT_AUTOMATIC_ENABLED==='true'||env.HUBSOFT_HISTORY_ENABLED==='true')||client.gate?.interval!==1000)
    fail('LOCALIDADE_EXIGE_GATE_COORDENADO_1_REQ_S');
  return withLocationRepairLock(pool,async db=>{
    const state=await snapshot(db,listPage);if(state.applied)return preview(db,state);
    const original=client.gate;let used=state.used,calls=0;
    if(MAX_CALLS-used<4)fail('LOCALIDADE_ORCAMENTO_ATINGIDO');
    client.gate={interval:original.interval,token:work=>original.token(work),invalidateToken:()=>original.invalidateToken(),
      perform:(meta,send)=>original.perform(meta,async()=>{
        if(calls>=4||used>=MAX_CALLS)fail('LOCALIDADE_ORCAMENTO_ATINGIDO');
        calls++;used++;await save(db,budgetKey,{used,maximum:MAX_CALLS,updatedAt:new Date().toISOString()});return send();
      })};
    try{
      const detail=await client.attendanceDetail(spec.protocol);checkedCurrent(state,detail);
      if(checkedLocationDetail(state.candidate,detail)!==spec.serviceId)fail('HUBSOFT_SERVICO_DIVERGENTE');
      const page=await client.page('attendance',spec.openedDay,state.listPage);
      const matches=page.records.filter(row=>String(row.id_atendimento)===spec.attendanceId);
      if(matches.length!==1)fail('RECONCILIACAO_LISTAGEM_NAO_CONFIRMADA');
      checkedCurrent(state,matches[0]);
      const current=await snapshot(db,listPage);
      if(current.applied||current.fingerprint!==state.fingerprint)fail('RECONCILIACAO_FONTE_ALTERADA');
      const proof={...spec,listPage:state.listPage,sourceFingerprint:state.fingerprint,detailVerified:true,listVerified:true,observedAt:new Date().toISOString()};
      const proofKey=`${prefix}:proof:${randomUUID()}`;
      await save(db,proofKey,proof);await save(db,headKey,{proofKey});
      return {...await preview(db,state),callsThisRun:calls,callsReserved:used,maximumCalls:MAX_CALLS};
    }finally{client.gate=original;}
  });
}
export async function applyRenewalClientReconciliation(pool,{acceptClientChange=false,expectedPreview,listPage}={}){
  if(!acceptClientChange)fail('RECONCILIACAO_ACEITE_OBRIGATORIO');
  if(!/^[a-f0-9]{64}$/.test(expectedPreview??''))fail('RECONCILIACAO_PREVIA_OBRIGATORIA');
  return withLocationRepairLock(pool,async db=>{
    await db.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    try{
      const state=await snapshot(db,listPage);
      if(state.applied){await db.query('COMMIT');return {caseId:spec.caseId,state:'already_applied',updatedSources:0,published:false};}
      const reviewed=await preview(db,state);
      if(reviewed.state!=='ready_for_review'||reviewed.previewHash!==expectedPreview)fail('RECONCILIACAO_PREVIA_DIVERGENTE');
      const marker={...spec,proofKey:reviewed.proofKey,auditKey};
      const updated=await db.query(`UPDATE source_records SET payload=$2::jsonb,updated_at=now()
        WHERE kind='attendance' AND id=$1 RETURNING id`,[state.attendance.id,JSON.stringify({...state.changed.payload,client_reconciliation:marker})]);
      if(updated.rows.length!==1)fail('RECONCILIACAO_FONTE_AUSENTE');
      const archived=[];
      for(const checkpoint of state.checkpoints){
        const archiveKey=`${prefix}:archive:${checkpoint.key}`;
        await db.query('INSERT INTO application_settings(key,value) VALUES($1,$2::jsonb)',[archiveKey,JSON.stringify(checkpoint.value)]);
        await db.query('DELETE FROM application_settings WHERE key=$1',[checkpoint.key]);
        archived.push({originalKey:checkpoint.key,archiveKey,sha256:hash(checkpoint.value)});
      }
      await save(db,auditKey,{...marker,previewHash:expectedPreview,sourceFingerprintBefore:state.fingerprint,
        classificationHash:state.classificationHash,counts:state.counts,commercialChanges:0,indicatorChanges:0,
        archived,appliedAt:new Date().toISOString()});
      await db.query('COMMIT');
      return {caseId:spec.caseId,updatedSources:1,oldCustomer:spec.oldCustomer,newCustomer:spec.newCustomer,
        archivedCheckpoints:archived.length,commercialChanges:0,indicatorChanges:0,counts:state.counts,auditKey,
        published:true,geographyPublished:false,next:'repair-service-locations capture 2025-11,2025-12 --all-events'};
    }catch(error){await db.query('ROLLBACK');throw error;}
  });
}
