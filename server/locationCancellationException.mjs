import {createHash} from 'node:crypto';

const fail=code=>{throw Object.assign(new Error(code),{code});};
function stable(value){
  if(value instanceof Date)return value.toISOString();
  if(Array.isArray(value))return value.map(stable);
  if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])]));
  return value;
}
const hash=value=>createHash('sha256').update(JSON.stringify(stable(value))??'undefined').digest('hex');
const equal=(a,b)=>hash(a)===hash(b);
const approved={caseId:'attendance-228006-order-51722',attendanceId:'228006',orderId:'51722',
  protocol:'20260601180539223936',orderNumber:'037226152180539900',oldCustomer:'14614',newCustomer:'12997',
  serviceId:'22714',scope:'2026-05,2026-06',month:'2026-06',openedDay:'2026-06-01',
  started:'02/06/2026 12:03:13',finished:'02/06/2026 13:26:04'};
const cancellationId='233283',protocol='20260831165640625797';
const beforeIds=['53769','53216','53031','49817','48854'].map(id=>`hubsoft:${id}`);
const afterIds=['53769','53216','53031','51722','49817'].map(id=>`hubsoft:${id}`);

// The operator reviewed precisely this 8 -> 9 change on 30/11/2026.
// Every other kind, event and detail field remains subject to exact comparison.
export async function reviewCancellationOrderDetail(db,spec,sources,before,after){
  if(equal(before,after))return null;
  const blocked=()=>fail('RECONCILIACAO_ALTERARIA_INDICADORES');
  if(!Object.entries(approved).every(([key,value])=>spec[key]===value))return blocked();
  const candidates=sources.filter(row=>row.kind==='attendance'&&String(row.payload.protocolo)===protocol);
  if(candidates.length!==1)return blocked();
  const source=candidates[0],a=source.payload;
  if(source.id!==`hubsoft:${cancellationId}`||String(a.id_atendimento)!==cancellationId||source.source!=='hubsoft'||
     String(a.codigo_cliente)!==approved.newCustomer||a.deleted_at||a.classification_status||
     a.publication_scope==='manual_staging'||String(a.tipo_atendimento).trim().toLowerCase()!=='cancelamento'||
     String(a.status).trim().toLowerCase()!=='resolvido')return blocked();
  const old=before.cancellations.filter(event=>String(event.id)===protocol);
  const next=after.cancellations.filter(event=>String(event.id)===protocol);
  if(old.length!==1||next.length!==1)return blocked();
  const previous=old[0].detail,current=next[0].detail;
  if(!previous||!current||previous.availableOrders!==8||current.availableOrders!==9||
     !Array.isArray(previous.orders)||!Array.isArray(current.orders)||
     !equal(previous.orders.map(order=>order.id),beforeIds)||!equal(current.orders.map(order=>order.id),afterIds))return blocked();
  for(const item of previous.orders){
    const common=current.orders.find(order=>order.id===item.id);
    if(common&&!equal(common,item))return blocked();
  }
  const added=current.orders.find(order=>order.id==='hubsoft:51722');
  if(added.number!==approved.orderNumber||added.linkedToCancellation!==false)return blocked();
  // Mask only the two reviewed paths, then require full equality of all commercial events.
  const masked={...after,cancellations:after.cancellations.map(event=>String(event.id)===protocol?
    {...event,detail:{...event.detail,availableOrders:previous.availableOrders,orders:previous.orders}}:event)};
  if(!equal(before,masked))return blocked();
  const rows=(await db.query(`SELECT kind,id,event_date,payload FROM commercial_records
    WHERE kind='cancellations' AND payload->>'id'=$1`,[protocol])).rows;
  if(rows.length!==1||!equal(rows[0].payload.detail,previous))fail('RECONCILIACAO_DETALHE_PUBLICADO_DIVERGENTE');
  const published=rows[0];
  const summary={authorization:'cancellation-233283-order-51722',kind:'cancellations',eventId:published.id,
    protocol,attendanceId:cancellationId,customer:approved.newCustomer,
    fields:['detail.availableOrders','detail.orders'],availableOrdersBefore:8,availableOrdersAfter:9,
    displayedOrdersBefore:[...beforeIds],displayedOrdersAfter:[...afterIds],
    detailHashBefore:hash(previous),detailHashAfter:hash(current),
    publishedFingerprintBefore:hash(published),
    publishedFingerprintAfter:hash({...published,payload:{...published.payload,detail:{...published.payload.detail,
      availableOrders:current.availableOrders,orders:current.orders}}}),cancellationSourceFingerprint:hash(source)};
  // Keep reports only in the in-memory patch; previews, proofs and audits contain IDs and hashes.
  return {summary,published,nextDetail:current};
}
