import {planClientReconciliation,captureClientReconciliation,applyClientReconciliation,validateClientReconciliationRequest} from '../locationClientReconciliation.mjs';
const [action='help',...options]=process.argv.slice(2);
let pool;
try{
  if(action==='help'){
    if(options.length)throw new Error('COMANDO_INVALIDO');
    console.log('Excecao revisada: somente o cancelamento 233283 pode incluir a OS 51722 (8 -> 9 OS); previa e auditoria mostram o detalhe alterado, com indicadores preservados.');
    console.log('Legado: plan | capture | apply --accept-client-change --expect-preview SHA256 (caso 215431/47911).');
    console.log('Casos equivalentes de vendas em 2026: plan|capture|apply meses --attendance ID --order ID --from CLIENTE_ANTIGO --to CLIENTE_ATUAL --service ID [--list-page N]. apply exige --accept-client-change --expect-preview SHA256. capture usa ate 4 chamadas no orcamento original do lote.');
  }else{
    if(!['plan','capture','apply'].includes(action))throw new Error('COMANDO_INVALIDO');
    let request={},expectedPreview,acceptClientChange=false;
    if(options[0]&&/^\d{4}-\d{2}(?:,\d{4}-\d{2})?$/.test(options[0])){
      request.scope=options.shift();
      const fields={'--attendance':'attendanceId','--order':'orderId','--from':'oldCustomer','--to':'newCustomer','--service':'serviceId','--list-page':'listPage'};
      const seen=new Set();
      for(let i=0;i<options.length;i++){
        const flag=options[i];
        if(seen.has(flag))throw new Error('COMANDO_INVALIDO');
        seen.add(flag);
        if(flag==='--accept-client-change'){
          if(action!=='apply')throw new Error('COMANDO_INVALIDO');
          acceptClientChange=true;continue;
        }
        if(!fields[flag]&&!(action==='apply'&&flag==='--expect-preview'))throw new Error('COMANDO_INVALIDO');
        const value=options[++i];
        if(value===undefined||value.startsWith('--'))throw new Error('COMANDO_INVALIDO');
        if(flag==='--expect-preview')expectedPreview=value;
        else request[fields[flag]]=flag==='--list-page'?Number(value):value;
      }
      request=validateClientReconciliationRequest(request);
    }else if(action==='apply'){
      if(options.length!==3||options[0]!=='--accept-client-change'||options[1]!=='--expect-preview')throw new Error('RECONCILIACAO_PREVIA_OBRIGATORIA');
      acceptClientChange=true;expectedPreview=options[2];
    }else if(options.length)throw new Error('COMANDO_INVALIDO');
    if(action==='apply'&&(!acceptClientChange||!/^[a-f0-9]{64}$/.test(expectedPreview??'')))throw new Error('RECONCILIACAO_PREVIA_OBRIGATORIA');
    ({pool}=await import('../db.mjs'));
    let result;
    if(action==='plan')result=await planClientReconciliation(pool,request);
    else if(action==='apply')result=await applyClientReconciliation(pool,{...request,acceptClientChange,expectedPreview});
    else{
      const {HubsoftClient}=await import('../hubsoft.mjs'),{HubsoftGate}=await import('../hubsoftGate.mjs');
      const client=new HubsoftClient(process.env,fetch,undefined,new HubsoftGate(pool,process.env));
      result=await captureClientReconciliation(pool,client,request);
    }
    console.log(JSON.stringify(result,null,2));
  }
}catch(error){const code=error.code??error.message;console.error(/^[A-Z_0-9]{3,100}$/.test(code??'')?code:'RECONCILIACAO_INTERROMPIDA');process.exitCode=1;}
finally{if(pool)await pool.end();}
