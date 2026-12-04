// NAS-local operational checks. No model calls, editorial scoring or subscriber lookup.
import {existsSync,mkdirSync,readdirSync,openSync,readSync,closeSync} from 'node:fs';
import {join} from 'node:path';
import nodemailer from 'nodemailer';
import {active,atomic,day,localParts,read,RECIPIENT,stamp,trial,type Row} from './core.ts';

/** 单次费用回执缺失属于每天都可能出现的正常抖动：只有次数或金额变大才升级成需要通知的异常。 */
const UNKNOWN_COST_NOTICE_LIMIT=2;
const UNKNOWN_COST_NOTICE_CNY=0.05;

/** 每个检查项的「人话」说明：发生了什么、影响是什么、要不要处理。 */
const ISSUE_TEXT:Record<string,{title:string,impact:string,action:string}>={
  no_smtp_acceptance_by_deadline:{title:'到今天 09:05 还没有一封早报被邮件服务器确认接收',impact:'订阅者今天很可能没收到早报。',action:'先看邮箱垃圾箱，再查发件账号的授权码是否还有效；确认后可以让我手动补发。'},
  delivery_result_unknown_do_not_resend:{title:'有一封投递的结果不确定（发送中途连接断开）',impact:'订阅者可能收到，也可能没收到；为免重复打扰，系统不会自动重发。',action:'先确认对方实际有没有收到，再决定是否手动补发。'},
  frozen_edition_missing:{title:'今天已经出刊，但冻结的成品文件找不到了',impact:'早报本身可能已经发出，但归档和订阅网页会缺这一期。',action:'我这边可以从备份或投递回执里恢复这一期。'},
  model_cost_unknown_held:{title:'有几次模型调用没拿到费用回执',impact:'这些调用的花费算不准，账上按预留金额先占着，预算上限依然生效，不会超支。',action:'一般不用处理，后续结算会自动修正；如果连续多天出现，再查模型接口的用量返回。'},
  daily_budget_exceeded:{title:'今天的模型花费已经超过每日预算上限',impact:'取预算的闸门会自动收紧，可能少写几篇稿，但不影响已经出刊的内容。',action:'看看是不是当天重试变多；必要时把每日预算调高一点。'},
  all_sources_unavailable:{title:'所有信源今天都不可用，抓不到新文章',impact:'今天没有新素材，早报会退化成少量稿件或直接跳过。',action:'检查 NAS 的网络和代理，再看各站点的抓取是否有报错。'},
  all_sources_unavailable_transient:{title:'最近一轮抓取全部失败，上一轮还是正常的',impact:'多数是开机后网络或代理还没起来，或者其他临时抖动；这一轮没抓到新素材，下一轮会自动重抓。',action:'一般不用处理；如果连续两轮都失败，我会再单独提醒你。'},
  health_state_unreadable:{title:'本地状态文件读不出来，这次自检本身失败了',impact:'无法判断今天早报到底有没有出，需要人工看一眼。',action:'检查 data 目录里的 state.json 和磁盘空间。'},
};

export function readCalls(file:string):Row[] {
  const fd=openSync(file,'r');const chunk=Buffer.alloc(1024*1024);let position=0,carry='',found=false,depth=0,inString=false,escaped=false,out='';
  try {
    while(true){
      const n=readSync(fd,chunk,0,chunk.length,position);if(!n)break;position+=n;
      let text=carry+chunk.toString('utf8',0,n);
      if(!found){
        const match=/"calls"\s*:\s*\[/.exec(text);if(!match){carry=text.slice(-32);continue;}
        text=text.slice(match.index+match[0].length);found=true;depth=1;out='[';
      }
      let used=text.length;
      for(let i=0;i<text.length;i++){
        const ch=text[i];out+=ch;
        if(inString){if(escaped)escaped=false;else if(ch==='\\')escaped=true;else if(ch==='"')inString=false;continue;}
        if(ch==='"'){inString=true;continue;}
        if(ch==='['||ch==='{')depth++;
        else if(ch===']'||ch==='}'){depth--;if(depth===0){used=i+1;break;}}
      }
      carry=used===text.length?'' : '';
      if(depth===0){return JSON.parse(out) as Row[];}
    }
  } finally { closeSync(fd); }
  throw Error('state_calls_unreadable');
}

export function inspectHealth(root:string,now=new Date()):Row {
  const date=day(now),t=trial(root),issues:string[]=[],notices:string[]=[];
  if(!active(t,now))return {date,status:'disabled',issues,notices};
  const local=localParts(now);if(local.hour<9||local.hour===9&&local.minute<5)return {date,status:'before_deadline',issues,notices};
  const id='test-'+date,receipts=existsSync(root+'/deliveries')?readdirSync(root+'/deliveries').filter(f=>f.endsWith('.json')).map(f=>read(join(root,'deliveries',f))).filter(r=>r.issue===id||r.issue?.startsWith(id+'-r-')):[];
  const accepted=receipts.find(r=>r.status==='smtp_accepted');
  if(!accepted)issues.push('no_smtp_acceptance_by_deadline');
  if(receipts.some(r=>['sending','unknown_do_not_retry'].includes(r.status)))issues.push('delivery_result_unknown_do_not_resend');
  const selected=accepted?.issue??id,p=root+'/issues/'+selected+'/edition.json',edition=existsSync(p)?read(p):null;
  if(!edition)issues.push('frozen_edition_missing');
  const calls=readCalls(root+'/durable/state.json').filter(c=>c.day===date);
  // 单次费用回执缺失只是账上一个待修正的小口子，每天都会偶发；只有成规模或金额变大才算异常。
  const unknown=calls.filter(c=>c.cost==null),unknownCny=unknown.reduce((n,c)=>n+Number(c.reserved??0),0);
  if(unknown.length>UNKNOWN_COST_NOTICE_LIMIT||unknownCny>UNKNOWN_COST_NOTICE_CNY)issues.push('model_cost_unknown_held');
  else if(unknown.length)notices.push('model_cost_unknown_held');
  const reserved=calls.reduce((n,c)=>n+Number(c.cost??c.reserved??0),0);if(reserved>Math.min(2,t.daily_budget_cny)+1e-8)issues.push('daily_budget_exceeded');
  const health=existsSync(root+'/source-health.json')?read(root+'/source-health.json'):null;
  // 一次全失败多半是开机/代理抖动；只有连续两轮都抓不到才算「信源不可用」，避免半夜重启后误报一封邮件。
  const allFailed=(h:Row)=>Boolean(h?.sources?.length)&&h.sources.every((s:Row)=>!s.ok);
  const historyPath=root+'/durable/source-health-history.json';
  const snapshots:Row[]=existsSync(historyPath)?(read(historyPath).snapshots??[]):[];
  const sustained=snapshots.length>=2&&snapshots.slice(-2).every((s:Row)=>Number(s.total)>0&&Number(s.ok)===0);
  if(sustained)issues.push('all_sources_unavailable');
  else if(allFailed(health))notices.push('all_sources_unavailable_transient');
  // A delivered diagnostic already informs the only test recipient; don't send the same fault twice.
  const diagnostic=accepted&&edition?.kind==='diagnostic';
  return {date,checked_at:stamp(now),status:issues.length?'abnormal':diagnostic?'diagnostic_already_notified':'healthy',issues,notices,
    edition:edition?.kind??'missing',smtp:accepted?'accepted_not_inbox_confirmation':'not_confirmed',model_calls:calls.length,accounted_cny:reserved,
    unknown_cost_calls:unknown.length,unknown_cost_cny:unknownCny,source_count:health?.sources?.length??0};
}

/** 把自检结果写成给人看的信：先说结论，再逐条说影响和建议，最后才是技术细节。 */
export function humanReport(r:Row):string {
  const issues=(r.issues??[]) as string[],notices=(r.notices??[]) as string[];
  const lines:string[]=[];
  lines.push('高级版早报自检 · '+r.date+' '+String(r.checked_at??'').slice(11,16));
  lines.push('');
  lines.push(issues.length?'今天早报有 '+issues.length+' 项需要你留意，第 2 部分逐条说清楚。':'今天早报自检通过，没有需要处理的问题。');
  lines.push('');
  lines.push('一、今天的情况');
  lines.push('- 出刊：'+(r.edition==='missing'?'没有找到今天的成品文件':r.edition==='diagnostic'?'只出了内部诊断刊，订阅者收不到正文':'已经生成成品（'+String(r.edition)+'）'));
  lines.push('- 投递：'+(r.smtp==='accepted_not_inbox_confirmation'?'邮件服务器已接收，收件箱里是否真的看到需要你自己确认':'还没有确认被邮件服务器接收'));
  lines.push('- 今日模型调用：'+Number(r.model_calls??0)+' 次，已结算 '+Number(r.accounted_cny??0).toFixed(2)+' 元');
  lines.push('- 今日信源：'+Number(r.source_count??0)+' 个');
  if(issues.length){
    lines.push('');lines.push('二、需要你留意的 '+issues.length+' 项');
    issues.forEach((code,index)=>{
      const text=ISSUE_TEXT[code]??{title:'未登记的检查项 '+code,impact:'暂时没有对应的说明。',action:'需要人工排查。'};
      lines.push((index+1)+'. '+text.title);
      lines.push('   影响：'+text.impact);
      lines.push('   建议：'+text.action);
    });
  }
  if(notices.length){
    lines.push('');lines.push((issues.length?'三':'二')+'、其他记录（不需要处理）');
    for(const code of notices){
      const text=ISSUE_TEXT[code]?.title??code;
      const detail=code==='model_cost_unknown_held'?'（共 '+Number(r.unknown_cost_calls??0)+' 次，约 '+Number(r.unknown_cost_cny??0).toFixed(3)+' 元，已按预留金额挂账）':'';
      lines.push('- '+text+detail);
    }
  }
  lines.push('');lines.push('技术细节（平时不用看，排查时贴给我是最快的）：');
  lines.push(JSON.stringify(r,null,2));
  return lines.join('\n');
}
export async function checkHealth(root:string,deps:{now?:()=>Date;transport?:any}={}):Promise<Row>{
  const now=deps.now?.()??new Date();
  if(!deps.transport&&(process.platform!=='linux'||process.env.NEWS_HEALTH_AUTHORITY!=='nas'||!existsSync(root+'/.nas-authority.json')))throw Error('health_requires_nas_authority');
  let result:Row;try{result=inspectHealth(root,now);}catch{result={date:day(now),checked_at:stamp(now),status:'abnormal',issues:['health_state_unreadable']};}
  const directory=root+'/durable/health';mkdirSync(directory,{recursive:true,mode:0o700});atomic(directory+'/'+result.date+'.json',result);
  if(result.status!=='abnormal')return {...result,notification:'not_needed'};
  // 一天一封是为了防刷屏，但不能让上午的误报把下午的新问题一起吞掉：只对「已经报过的问题类型」去重。
  const claim=directory+'/'+result.date+'-notification.json';
  if(existsSync(claim)){
    const prior=read(claim);
    if(prior.status!=='smtp_accepted'||!Array.isArray(prior.issues)||result.issues.every((i:string)=>prior.issues.includes(i)))return {...result,notification:prior.status};
  }
  if(!process.env.SENDING_ACCOUNT||!process.env.SENDING_PASSWORD||!process.env.SERVER)return {...result,notification:'smtp_configuration_missing'};
  atomic(claim,{status:'sending',claimed_at:stamp(now),issues:result.issues});
  const transport=deps.transport??nodemailer.createTransport({host:process.env.SERVER,port:465,secure:true,auth:{user:process.env.SENDING_ACCOUNT,pass:process.env.SENDING_PASSWORD},connectionTimeout:20000,greetingTimeout:20000,socketTimeout:45000,logger:false,debug:false});
  let notification='unknown_do_not_retry';
  try{const r=await transport.sendMail({from:process.env.SENDING_ACCOUNT,to:RECIPIENT,subject:'高级版早报自检｜'+result.date+' 有 '+result.issues.length+' 项需要留意',text:humanReport(result),disableFileAccess:true,disableUrlAccess:true});notification=r.accepted?.includes(RECIPIENT)?'smtp_accepted':'unknown_do_not_retry';}
  catch{/* A possibly submitted notification never auto-retries. */}finally{try{transport.close();}catch{/* SMTP acceptance survives connection shutdown errors. */}}
  atomic(claim,{status:notification,finished_at:stamp(),issues:result.issues});return {...result,notification};
}
if(process.argv[1]?.endsWith('/health.ts'))console.log(JSON.stringify(await checkHealth(process.argv[2]??'/data')));
