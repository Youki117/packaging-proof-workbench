import { $, make, downloadBlob } from './utils.mjs';
import { states, decisions, isModification, latestDecision, taskReport } from './task-report.mjs';
import { mountExperiences } from './experiences.mjs';

const labels={queued:'排队中',running:'执行中',needs_review:'待处理',failed:'执行未完成',completed:'已完成'};
const categories={food:'普通食品',pet:'宠物饲料',auto:'自动识别',unknown:'品类待确定'};
let model={}, job, jobs=[], filter='all', selected, seed, timer, sequence=0, mode, submitKey;
const active=j=>['queued','running'].includes(j.status);
const apiPath=id=>'/api/jobs/'+encodeURIComponent(id);
async function api(path, options) {
  const res=await fetch(path,options);
  const body=await res.json();
  if(!res.ok) throw Error(body.error || '读取失败');
  return body;
}
function notice(message=''){
  $('message').textContent=message;
  $('message').hidden=!message;
}
const action=(label,fn,primary=false)=>{
  const b=make('button',label,primary?'primary':'');
  b.type='button';
  b.onclick=async()=>{b.disabled=true;try{await fn()}catch(e){notice(e.message)}finally{b.disabled=false}};
  return b;
};
function renderJobs(){
  const visible=jobs.filter(j=>filter==='all' || (filter==='running'?active(j):filter==='pending'?['needs_review','failed'].includes(j.status):j.status===filter));
  $('job-count').textContent=visible.length+' 个任务';
  const rows=visible.map(j=>{
    const link=make('a',undefined,'job-row');link.href='#job/'+encodeURIComponent(j.id);
    const name=make('div'); name.append(make('strong',j.name),make('small',[categories[j.category] || '待识别',j.site,j.product].filter(Boolean).join(' · ')));
    link.append(name,make('span',labels[j.status] || j.status,'job-state'),make('span',active(j)?j.progress?.message || '等待执行':(j.exceptionCount ?? 0)+' 项待处理','subtle'));
    return link;
  });
  $('jobs').replaceChildren(...(rows.length?rows:[make('p',jobs.length?'当前筛选下没有任务。':'暂无审查任务。点击「新建审查」上传第一份原稿。','empty-state')]));
}
function isOpen(c){
  const decision=latestDecision(job,c)?.decision;
  return decision==='followup' || !['accepted','dismissed'].includes(decision) && ['difference','needs-review','needs-evidence'].includes(c.state);
}
function filtered(c){
  const f=$('check-filter').value;
  return f==='all' || f==='open' && isOpen(c) || f==='change' && isModification(c,latestDecision(job,c)?.decision)
    || f==='materials' && c.state==='needs-evidence' || f==='decided' && !!latestDecision(job,c);
}
function showDetail(){
  $('job-title').textContent=job.name;
  $('job-subtitle').textContent=[categories[job.reviewCategory || job.category],job.site,job.product,'第 '+job.attempt+' 轮'].filter(Boolean).join(' · ');
  $('proof-link').href='/proof?job='+encodeURIComponent(job.id)+'&attempt='+job.attempt+'&decisions='+job.decisionCount;
  $('proof-link').hidden=active(job)||!job.pages?.length;
  $('new-revision').disabled=active(job);$('supplement').disabled=active(job);$('job-export').disabled=!job.checks?.length;
  $('run-info').textContent=[...new Set([labels[job.status],job.progress?.message,job.error,...(job.notes??[])].filter(Boolean))].join(' · ');
  const priority={'difference':0,'needs-review':1,'needs-evidence':2,'match':3,'not-applicable':4};
  const checks=(job.checks ?? []).filter(filtered).sort((a,b)=>priority[a.state]-priority[b.state]);
  $('check-count').textContent=checks.length+' 项';
  if(!checks.some(c=>c.id===selected)) selected=checks[0]?.id;
  $('checks').replaceChildren(...checks.map(c=>{
    const b=action(c.title,()=>{selected=c.id;showDetail()});
    b.setAttribute('aria-pressed',String(c.id===selected));
    b.append(make('small',decisions[latestDecision(job,c)?.decision] || states[c.state]));return b;
  }));
  const c=checks.find(x=>x.id===selected), panel=$('evidence');
  panel.replaceChildren();
  if(!c){panel.append(make('p',active(job)?'后台正在执行，关闭页面也会继续。':'当前筛选下没有待办。可切换到「全部检查」查看覆盖范围。','empty-state'));return}
  panel.append(make('small',states[c.state]+' · '+(c.ruleVersion || '本轮结果')),make('h2',c.title),make('p',c.reason));
  if(c.quote) panel.append(make('blockquote',c.quote));
  if(c.priorEvidence && job.previousId){
    const prior=c.priorEvidence;
    panel.append(make('h3','上一稿证据'),make('p',[prior.quote,prior.reason].filter(Boolean).join(' · ')));
    if(c.revisionReason) panel.append(make('p',c.revisionReason));
    if(prior.pageId){
      const original=make('a','查看上一稿原图');original.target='_blank';original.rel='noopener';
      original.href=apiPath(prior.jobId || job.previousId)+'/pages/'+encodeURIComponent(prior.pageId);
      panel.append(original);
    }
  }
  if(c.reference) panel.append(make('p','参照材料　'+(typeof c.reference==='string'?c.reference:JSON.stringify(c.reference)),'subtle'));
  const page=job.pages?.find(p=>p.id===c.pageId);
  if(page){
    const link=make('a','查看整页原稿 · '+page.label);link.href=page.url;link.target='_blank';link.rel='noopener';
    if(Array.isArray(c.box) && c.box.length===4){
      const canvas=make('canvas');canvas.setAttribute('aria-label','原稿证据区域');const img=new Image();
      img.onload=()=>{
        const [x,y,w,h]=c.box; const sx=Math.max(0,x-.025)*img.width, sy=Math.max(0,y-.025)*img.height;
        const sw=Math.max(1,Math.min(img.width-sx,(w+.05)*img.width)), sh=Math.max(1,Math.min(img.height-sy,(h+.05)*img.height));
        const scale=Math.min(1,1000/sw,350/sh);
        canvas.width=Math.max(1,Math.ceil(sw*scale));canvas.height=Math.max(1,Math.ceil(sh*scale));
        const ctx=canvas.getContext('2d');ctx.drawImage(img,sx,sy,sw,sh,0,0,canvas.width,canvas.height);
        ctx.strokeStyle='#a84513';ctx.lineWidth=2;ctx.strokeRect((x*img.width-sx)*scale,(y*img.height-sy)*scale,w*img.width*scale,h*img.height*scale);
      };img.src=page.url;panel.append(canvas);
    }
    panel.append(link);
  }
  const last=latestDecision(job,c);
  if(last)panel.append(make('p','本轮人工处理　'+decisions[last.decision]+'　'+(last.note||'')));
  const lab=make('label','处理意见'), note=make('textarea');note.value=last?.note || '';lab.append(note);panel.append(lab);
  const buttons=make('div',undefined,'action-row');
  for(const key of ['accepted','followup','dismissed',...(last?['pending']:[])]){
    buttons.append(action(decisions[key],async()=>{
      const current=job.id;
      await api(apiPath(current)+'/decisions',{method:'POST',headers:{'x-review-client':'workbench','content-type':'application/json'},body:JSON.stringify({checkId:c.id,attempt:job.attempt,decision:key,note:note.value})});
      if(location.hash==='#job/'+current) await refresh();
    },key==='accepted'));
  }
  buttons.append(action('记为经验',()=>{
    seed={
      scope:{category:job.reviewCategory || job.category,site:job.site,product:job.product},
      fields:{trigger:c.quote || c.title,action:note.value,basis:typeof c.reference==='string'?c.reference:''},
      context:{
        jobId:job.id,checkId:c.id,pageId:c.pageId,pageLabel:page?.label,quote:c.quote,box:c.box,
        originalSuggestion:c.reason,humanDecision:last?.decision,humanNote:last?.note,recordedAt:last?.at
      }
    };
    location.hash='experiences';
  }));panel.append(buttons);
}
async function refresh(){
  const n=++sequence;clearTimeout(timer);
  const hash=location.hash.slice(1) || 'tasks', detail=hash.startsWith('job/'), exp=hash==='experiences';
  for(const [id,visible] of [['tasks-view',!detail&&!exp],['detail-view',detail],['experiences-view',exp]])$(id).hidden=!visible;
  $('nav-tasks').setAttribute('aria-current',exp?'false':'page');$('nav-experiences').setAttribute('aria-current',exp?'page':'false');
  try{
    if(exp){await mountExperiences($('experiences-view'),{seed,onChange:()=>{}});seed=null;return}
    if(detail){
      const data=await api(apiPath(hash.slice(4)));
      if(n!==sequence)return;
      job=data.job;showDetail();
    }else{
      const data=await api('/api/jobs');if(n!==sequence)return;jobs=data.jobs;renderJobs();
    }
    if(detail?active(job):jobs.some(active)) timer=setTimeout(refresh,2200);
  }catch(e){if(n===sequence){notice(e.message);timer=setTimeout(refresh,7000)}}
}
function openForm(which){
  mode=which;submitKey=crypto.randomUUID();const f=$('task-form');f.reset();
  const retry=mode==='retry',related=mode!=='new';
  $('task-dialog-title').textContent=retry?'补资料 / 重审':related?'提交修订稿':'新建审查';
  $('task-hint').textContent=retry?'保留已提交原稿和历轮人工处理记录。':related?'新稿关联上一份任务，重新核对修改结果。':'任务提交后由本机服务继续审查。';
  $('proof-field').hidden=retry;$('proof-files').disabled=retry;$('proof-files').required=!retry;$('name-field').hidden=retry;
  if(related){for(const k of ['site','product','category','name'])f.elements[k].value=job[k] || (k==='category'?'auto':'');}
  $('remote-field').hidden=!(model.vision?model.visionRemote:model.remote);
  $('remote-label').textContent='允许本稿提交至 '+(model.visionDestination || model.destination || '')+' 进行模型审查';
  $('form-error').hidden=true;$('task-dialog').showModal();
}
$('task-form').onsubmit=async e=>{
  e.preventDefault();const btn=$('task-submit');btn.disabled=true;
  try{
    const data=new FormData(e.target);
    if(!data.get('formula')?.size)data.delete('formula');
    if(mode==='revision')data.set('previousId',job.id);
    if(mode==='retry') data.set('attempt',String(job.attempt));
    else data.set('clientId',submitKey);
    const path=mode==='retry'?apiPath(job.id)+'/retry':'/api/jobs';
    const res=await api(path,{method:'POST',headers:{'x-review-client':'workbench'},body:data});
    $('task-dialog').close();notice();const next='#job/'+res.job.id;
    if(location.hash===next) await refresh();else location.hash=next;
  } catch(err){$('form-error').hidden=false;$('form-error').textContent=err.message}
  finally{btn.disabled=false}
};
$('task-close').onclick=()=>$('task-dialog').close();
$('new-task').onclick=()=>openForm('new');$('new-revision').onclick=()=>openForm('revision');$('supplement').onclick=()=>openForm('retry');
$('check-filter').onchange=()=>showDetail();
$('job-filters').onclick=e=>{if(!e.target.dataset.filter)return;filter=e.target.dataset.filter;for(const b of $('job-filters').children)b.setAttribute('aria-pressed',String(b===e.target));renderJobs()};
$('job-export').onclick=()=>{
  const audience=$('report-kind').value;
  downloadBlob(new Blob(['\ufeff',taskReport(job,audience)],{type:'text/markdown;charset=utf-8'}),job.name+(audience==='design'?'-修改清单.md':'-内部审查清单.md'));
};
window.onhashchange=()=>{notice();selected=null;refresh()};
api('/api/ai').then(m=>{model=m;$('model-state').textContent=m.available?(m.vision?m.visionModel:m.model)+' · '+((m.vision?m.visionRemote:m.remote)?'远程':'本地模型'):'未配置模型'}).catch(e=>notice(e.message));
await refresh();
