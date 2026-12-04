export const states = { match:'已核对', difference:'有差异', 'needs-evidence':'待补证', 'needs-review':'待裁决', 'not-applicable':'不适用' };
export const decisions = { accepted:'确认需修改', dismissed:'已排除', followup:'待查证', pending:'恢复待核对' };
export function latestDecision(job, check) {
  return (job.decisions ?? []).findLast(d => d.attempt === job.attempt && (d.checkId === check.id || d.issueId && d.issueId === check.sourceIssueId));
}
export function isModification(check, decision) {
  return decision === 'accepted' || check.state === 'difference' && !check.requiresDecision
    && decision !== 'followup' && decision !== 'dismissed';
}
export function taskReport(job, audience = 'internal') {
  const clean = s => String(s ?? '').replace(/[\r\n]+/g,' ').trim();
  const out = ['# '+clean(job.name)+(audience==='design'?' · 包装修改清单':' · 内部审查清单'),'','第 '+job.attempt+' 轮 · '+(job.checks?.length ?? 0)+' 项检查',''];
  if (audience==='internal') for(const note of new Set([job.error,...(job.notes ?? [])].filter(Boolean))) out.push('运行提示　'+clean(note),'');
  for (const [group, title] of [['change','修改意见'],['open','待补证与待裁决']]) {
    if(audience==='design' && group==='open') continue;
    out.push('## '+title,'');
    let count=0;
    for (const c of job.checks ?? []) {
      const d=latestDecision(job,c);
      if (d?.decision==='dismissed') continue;
      const change=isModification(c,d?.decision);
      if (!change && ['match','not-applicable'].includes(c.state) && d?.decision!=='followup' || (group==='change')!==change) continue;
      const page=job.pages?.find(p=>p.id===c.pageId);
      out.push('- '+clean(c.title)+' · '+(d && d.decision!=='pending' ? decisions[d.decision] : states[c.state])+(page?' · '+clean(page.label):''),'  '+clean(d?.note || c.reason));
      if(c.quote) out.push('  原文　'+clean(c.quote));
      if(typeof c.reference==='string' && c.reference) out.push('  依据　'+clean(c.reference));
      count++;
    }
    if(!count) out.push(group==='change'?'当前没有已确认或有明确差异的修改意见。未结事项见内部审查清单。':'无');
    out.push('');
  }
  return out.join('\n');
}
