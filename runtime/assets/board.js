// Quest journal page: the approved 2026-12-13 mockup's script
// (rev 3), fed by the live board. The server injects the journal
// model (src/board-journal.mjs) as <script id="data">. Changes
// against the mockup: values are escaped before innerHTML, the
// short ask is generic (no hard-coded variants), the selected
// quest survives the 300 s refresh via location.hash, and an
// expanded ask offers an answer box that posts the unchanged
// POST /actions/answer envelope. Quest rows carry the owner chat
// suffix (NOT-1924) and the selected detail an owner line with an
// optional Move to a new chat action behind the server's
// move_to_new_chat support flag. NOT-1963: the selected detail
// also carries two short summary lines (why; by + done-when) from
// fields the snapshot already carries, and the full finished list
// behind a closed Completed (N) disclosure under the open rows.
(function () {
const $=s=>document.querySelector(s),model=JSON.parse($('#data').textContent),{goals,quests,misc}=model
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const active=quests.filter(q=>!q.done),all=[...active,misc,...quests.filter(q=>q.done)]
const waiting=all.flatMap(q=>q.tasks.filter(t=>t.ask).map(t=>[q,t]))
const mobile=matchMedia('(max-width:760px)'),page=$('#page')
const knot='<span class=rule><svg viewBox="0 0 50 22"><path d="M0 9H11L21 3 39 17 48 11 39 5 21 19 11 13H0 M10 11 21 6 29 11 21 16Z M37 11 48 3V19Z"/></svg></span>'
function mark(live){
 return '<svg role="img" aria-label="'+(live?'Active':'Planned')+'" class="symbol '+(live?'live':'planned')+'" viewBox="0 0 22 22"><title>'+(live?'Active':'Planned')+'</title><path d="M2 11 16 2 20 5 20 17 16 20Z"/>'+(live?'<path d="M15 3 15 19"/><path fill="currentColor" stroke="none" d="M6 11 10 7 14 11 10 15Z"/>':'<path d="M16 7 12 11 16 15"/>')+'</svg>'
}
function swatch(id){return goals[id]?'<span class="swatch" style="--hue:'+esc(goals[id][1])+'" title="'+esc(goals[id][0])+'"></span>':''}
// NOT-1924 owner suffix, sketch: [marker] Quest title · chat A
// (unknown) [goal swatch]. A running owner is named plainly; an
// ended or unknown owner is flagged in words and by class so a
// scan of the list shows where wakes would go nowhere. Unowned
// quests (no lead, incl. legacy snapshots) carry no suffix.
function leadSuffix(q){
 if(!q.lead)return ''
 const state=['running','ended','unknown'].includes(q.lead_state)?q.lead_state:'unknown'
 const label=state==='running'?q.lead:q.lead+' ('+state+')'
 return ' · <span class="quest-lead lead-'+state+'" title="Quest owner chat ('+state+')">'+esc(label)+'</span>'
}
$('.key').innerHTML='<span>'+mark(true)+' Active</span><span>'+mark(false)+' Planned</span>'
$('.goals').innerHTML=Object.entries(goals).map(([id,g])=>'<span title="'+esc(g[2]||g[0])+'">'+swatch(id)+esc(g[0].replace(' (placeholder)',''))+'</span>').join('')
const bang='<b title="Needs you">!</b>'
let current=active[0]||misc,target=-1
$('#needs').innerHTML=bang+' Needs you ('+waiting.length+')'
$('#needs').title='Jump to the next written ask'
$('#needs').setAttribute('aria-label',waiting.length+' written asks. Next request')
$('#needs').hidden=!waiting.length
for(const q of all){
 const b=q.button=document.createElement('button');b.className='row'
 b.innerHTML='<span class=t>'+(q.tasks.some(t=>t.ask)?bang:q.tasks.some(t=>t.live)?mark(true):q.tasks.some(t=>t.planned)?mark(false):'')+esc(q.title)+'</span>'+leadSuffix(q)+swatch(q.goal)
 $(q===misc?'#misc':q.done?'#completed':'#list').append(b)
 b.onclick=()=>show(q)
}
function shortAsk(t){return t.ask.length>90?t.ask.slice(0,89).trimEnd()+'…':t.ask}
// NOT-1924 selected-detail owner line: inspect who owns the
// selected Quest (chat label plus its Sessions state, or none
// when unowned). The Move to a new chat button sits beside the
// owner and renders only when the server advertised support
// (model.move_to_new_chat, i.e. an action command is configured
// on the board server); it posts the scoped identity -- leader,
// goal and this Quest only -- through the board-server action
// bridge. Creating the new chat and re-pointing the Quest stay
// with that external handler: this renderer never launches a
// chat or mutates ownership itself.
function questOwnerLine(q){
 const line=document.createElement('div');line.className='quest-owner'
 const state=['running','ended','unknown'].includes(q.lead_state)?q.lead_state:'unknown'
 line.innerHTML=q.lead
  ?'Owner <span class="quest-lead lead-'+state+'">'+esc(q.lead)+' ('+state+')</span>'
  :'Owner <span class="quest-lead">none</span>'
 if(model.move_to_new_chat&&q.goal&&q.id!=='misc'){
  const b=document.createElement('button');b.type='button';b.className='move-chat';b.textContent='Move to a new chat'
  const status=document.createElement('span');status.className='move-chat-status';status.setAttribute('role','status')
  b.onclick=async()=>{
   b.disabled=true;status.textContent='Moving…'
   try{
    const r=await fetch('/actions/move-to-new-chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({leader:model.leader||'',goal_id:q.goal,quest_id:q.id,lead:q.lead||null})})
    const data=await r.json().catch(()=>({}))
    status.textContent=r.ok&&data.ok!==false?'Sent — refresh to see the new owner':'Failed'
   }catch{status.textContent='Failed'}
   b.disabled=false
  }
  line.append(b,status)
 }
 return line
}
function answerBox(q,t,row){
 const form=document.createElement('form');form.className='answer'
 form.innerHTML='<input name=answer aria-label="Your answer" placeholder="Your answer" autocomplete=off><button type=submit>Answer</button><span role=status></span>'
 form.onsubmit=async e=>{
  e.preventDefault()
  const value=form.answer.value.trim(),status=form.querySelector('span')
  if(!value){status.textContent='Write an answer first';return}
  form.querySelector('button').disabled=true
  try{
   const r=await fetch('/actions/answer',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({goal_id:q.goal,quest_id:q.id,objective_id:t.id,answer:value})})
   const data=await r.json().catch(()=>({}))
   if(r.ok&&data.ok!==false){status.textContent='Sent';location.reload()}else status.textContent='Failed'
  }catch{status.textContent='Failed'}
  form.querySelector('button').disabled=false
 }
 row.after(form);return form
}
// NOT-1963 summary lines: one visual line on desktop, at most two
// at 760px and narrower (board.css). Each line is a button, so a
// click or keyboard activation expands a cut line in place; the
// full text also rides its title. Values are set as textContent.
// Why uses why, else the older summary with no prefix, else
// "Why: not recorded". The date leads its line in a no-cut span.
function questLine(fullText){
 const b=document.createElement('button');b.type='button';b.className='quest-line';b.title=fullText;b.textContent=fullText
 b.onclick=()=>b.classList.toggle('expanded')
 return b
}
function questSummary(q){
 if(q.id==='misc'){const p=document.createElement('p');p.textContent=q.summary||'';return p}
 const wrap=document.createElement('div');wrap.className='quest-summary'
 const whyFallback=!q.why&&!q.summary
 const whyBody=q.why||q.summary||'not recorded'
 const whyText=whyFallback?'Why: not recorded':(q.why?'Why: '+q.why:whyBody)
 const whyLine=questLine(whyText)
 const whySpan=document.createElement('span');whySpan.className='quest-why-text';whySpan.textContent=whyText
 whyLine.replaceChildren(whySpan)
 wrap.append(whyLine)
 const byText=q.by?'By '+q.by:'No date'
 const doneText=q.done_when?'Done when: '+q.done_when:'Done when: not recorded'
 const finish=questLine(byText+' · '+doneText)
 const bySpan=document.createElement('span');bySpan.className='quest-by';bySpan.textContent=byText
 const doneSpan=document.createElement('span');doneSpan.className='quest-done-when';doneSpan.textContent=' · '+doneText
 finish.replaceChildren(bySpan,doneSpan)
 wrap.append(finish)
 return wrap
}
// The left list's completed-quests disclosure, scoped so the
// selected quest's own Completed disclosure never takes its place.
const leftCompleted=()=>document.querySelector('.frame>nav details')
function taskRow(q,t,focus){
 let row=document.createElement('div')
 row.className='task'+(t.done?' done':'')+(focus===t?' focus':'')
 row.innerHTML=t.ask?bang:t.live?mark(true):t.planned?mark(false):t.done?'<i></i>':'<span></span>'
 if(t.ask){
  const a=document.createElement('button'),short=shortAsk(t)
  let form=null
  a.className='ask';a.title=t.label+' — '+t.ask;a.textContent=short
  a.setAttribute('aria-expanded','false')
  a.onclick=()=>{let expand=a.getAttribute('aria-expanded')==='false';a.setAttribute('aria-expanded',expand);
   if(expand){
    const label=document.createElement('span')
    label.textContent=t.label
    a.replaceChildren(label,' — '+t.ask)
    form=answerBox(q,t,row)
   }else{a.textContent=short;form?.remove();form=null}
  }
  row.append(a)
 }else{const label=document.createElement('span');label.className='label';label.title=t.label;label.textContent=t.label;row.append(label)}
 const worker=document.createElement('span')
 worker.className='worker';worker.textContent=t.worker;row.append(worker)
 return row
}
function show(q,focus){
 current=q
 if(!focus)target=-1
 if(q.done&&leftCompleted())leftCompleted().open=true
 for(const a of all)a.button.setAttribute('aria-current',a===q&&(!mobile.matches||document.body.classList.contains('open'))?'true':'false')
 document.body.classList.add('open')
 history.replaceState(null,'','#'+encodeURIComponent(q.id))
 syncJournalBackLink(q)
 page.innerHTML='<div class=goal>'+esc(goals[q.goal]?.[0]?.replace(' (placeholder)','')||'')+'</div><h1>'+knot+esc(q.title)+knot+'</h1><h2>'+knot+'Objectives'+knot+'</h2>'
 const summaryEl=questSummary(q)
 page.querySelector('h1').after(summaryEl)
 summaryEl.after(questOwnerLine(q))
 for(const t of q.tasks.filter((t)=>!t.done))page.append(taskRow(q,t,focus))
 // NOT-1963: the real finished count as a closed disclosure under
 // the open rows, replacing the loose finished rows. Closed at
 // first; one click (or Enter/Space on its summary) opens every
 // finished objective in place, newest first, dimmed as before.
 const completed=q.completed_tasks||q.tasks.filter((t)=>t.done)
 const completedCount=q.completed_count!=null?q.completed_count:completed.length
 if(completed.length){
  const det=document.createElement('details');det.className='completed-objectives'
  const sum=document.createElement('summary');sum.textContent='Completed ('+completedCount+')';det.append(sum)
  const list=document.createElement('div');list.className='completed-list';det.append(list)
  for(const t of completed)list.append(taskRow(q,t))
  page.append(det)
 }
 page.querySelector('.goal').style.color=goals[q.goal]?.[1]||''
 page.scrollTop=0
 if(focus)page.querySelector('.focus')?.scrollIntoView({block:'nearest'})
 if(mobile.matches)scrollTo(0,0)
}
$('#needs').onclick=()=>{target=(target+1)%waiting.length;show(...waiting[target])}
function move(n){let options=leftCompleted()?.open?all:[...active,misc];show(options[(options.indexOf(current)+n+options.length)%options.length])}
$('#prev').onclick=()=>move(-1);$('#next').onclick=()=>move(1)
$('#back').onclick=()=>{document.body.classList.remove('open');current.button.setAttribute('aria-current','true');current.button.focus({preventScroll:true})}
onkeydown=e=>{if(e.target.closest?.('input'))return;if(e.key==='Escape'&&mobile.matches)$('#back').click();if(e.key==='ArrowLeft')move(-1);if(e.key==='ArrowRight')move(1)}
// Scoped Journal (tack.scope.v1): the server renders a Board
// back-link with every query filter preserved. Keep its
// #quest=<leader>::<questId> selection in step with the quest
// shown here (show() uses replaceState, which fires no
// hashchange), so returning to the board restores the same
// project selection. Incoming selections may be the journal's
// bare quest id or the board's #quest=<leader>::<questId>.
const journalBackLink=document.querySelector('.tack-journal-back')
const journalBackBase=journalBackLink?journalBackLink.getAttribute('href'):null
function syncJournalBackLink(q){
 if(!journalBackLink||!journalBackBase||!q)return
 try{
  const url=new URL(journalBackBase,location.href)
  const leader=journalBackLink.dataset.tackLeader||url.searchParams.get('leader')||''
  const key=leader&&leader!=='all'?leader+'::'+q.id:String(q.id)
  url.hash='quest='+encodeURIComponent(key)
  // tack.board.v1: the parent goal rides the back-link too, so
  // returning to the Board restores the same goal-focused context.
  // On an All-leaders board the goal is scoped by leader
  // (leader::goal): two leaders can share a bare goal ID, and a
  // bare ?goal= would focus the first matching goal card instead
  // of this quest's parent goal.
  const goalKey=leader&&leader!=='all'?leader+'::'+q.goal:String(q.goal)
  if(q.goal)url.searchParams.set('goal',goalKey);else url.searchParams.delete('goal')
  journalBackLink.href=url.toString()
 }catch{}
}
const keptRaw=decodeURIComponent(location.hash.slice(1))
let kept=keptRaw
try{const scopedQuest=new URLSearchParams(keptRaw).get('quest');if(scopedQuest)kept=scopedQuest}catch{}
const keptBare=kept.includes('::')?kept.slice(kept.indexOf('::')+2):kept
const start=all.find(q=>q.id===kept||q.id===keptBare)
// A scoped selection names its leader (jin::jin/G1/Q1). If that
// leader is not this journal's leader — e.g. a direct
// /journal?leader=all#quest=jin::... link the fragment-only
// transfer never saw — re-route to the selected leader's
// journal (preserving filters and the #quest hash) instead of
// showing the wrong leader's first quest and rewriting the
// Board back-link to it. The scoped key decides even when a
// bare quest ID also exists in this leader's snapshot: shared
// IDs stay distinct by leader+object key.
const keptLeader=kept.includes('::')?kept.slice(0,kept.indexOf('::')):''
const journalLeader=journalBackLink?journalBackLink.dataset.tackLeader:''
if(keptLeader&&keptLeader!=='all'&&journalLeader&&keptLeader!==journalLeader){
 try{const dest=new URL(location.href);dest.searchParams.set('leader',keptLeader);dest.searchParams.set('quest',kept);location.replace(dest.toString());return}catch{}
}
show(start||current);if(!start)document.body.classList.remove('open')
// tack.board.v1: a quest opened from a goal card carries ?goal=
// — focus that parent goal chip in the header.
try{const goalFocus=new URLSearchParams(location.search).get('goal');if(goalFocus&&goals[goalFocus]){
 const chip=[...document.querySelectorAll('.goals>span')].find(s=>s.title===(goals[goalFocus][2]||goals[goalFocus][0]))
 if(chip)chip.classList.add('goal-focused')}}catch{}
})();
