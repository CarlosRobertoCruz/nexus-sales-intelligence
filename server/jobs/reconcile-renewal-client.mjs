import {planRenewalClientReconciliation,captureRenewalClientReconciliation,applyRenewalClientReconciliation,validateRenewalListPage} from '../renewalClientReconciliation.mjs';
const [action='help',...args]=process.argv.slice(2);
let pool;
try{
  if(action==='help'){
    if(args.length)throw new Error('COMANDO_INVALIDO');
    console.log('Proposta pontual: renovacao 213646, cliente 9282 -> 8211, servico 22708, lote 2025-11,2025-12. plan | capture | apply --accept-client-change --expect-preview SHA256. Pagina opcional --list-page N; capture usa ate 4 chamadas no orcamento original. Apply exige aceite expresso da correcao desse cliente e hash da previa revisada.');
  }else{
    if(!['plan','capture','apply'].includes(action))throw new Error('COMANDO_INVALIDO');
    let listPage,expectedPreview,acceptClientChange=false;const seen=new Set();
    for(let i=0;i<args.length;i++){
      const flag=args[i];if(seen.has(flag))throw new Error('COMANDO_INVALIDO');seen.add(flag);
      if(flag==='--accept-client-change'&&action==='apply'){acceptClientChange=true;continue;}
      if(flag!=='--list-page'&&!(flag==='--expect-preview'&&action==='apply'))throw new Error('COMANDO_INVALIDO');
      const value=args[++i];if(value===undefined||value.startsWith('--'))throw new Error('COMANDO_INVALIDO');
      if(flag==='--list-page'){
        if(!/^(?:0|[1-9]\d{0,3})$/.test(value))throw new Error('RECONCILIACAO_PAGINA_INVALIDA');
        listPage=validateRenewalListPage(Number(value));
      }else expectedPreview=value;
    }
    if(action==='apply'&&(!acceptClientChange||!/^[a-f0-9]{64}$/.test(expectedPreview??'')))throw new Error('RECONCILIACAO_PREVIA_OBRIGATORIA');
    ({pool}=await import('../db.mjs'));let result;
    if(action==='plan')result=await planRenewalClientReconciliation(pool,{listPage});
    else if(action==='apply')result=await applyRenewalClientReconciliation(pool,{listPage,acceptClientChange,expectedPreview});
    else{
      const {HubsoftClient}=await import('../hubsoft.mjs'),{HubsoftGate}=await import('../hubsoftGate.mjs');
      result=await captureRenewalClientReconciliation(pool,new HubsoftClient(process.env,fetch,undefined,new HubsoftGate(pool,process.env)),{listPage});
    }
    console.log(JSON.stringify(result,null,2));
  }
}catch(error){const code=error.code??error.message;console.error(/^[A-Z_0-9]{3,100}$/.test(code??'')?code:'RECONCILIACAO_INTERROMPIDA');process.exitCode=1;}
finally{if(pool)await pool.end();}
