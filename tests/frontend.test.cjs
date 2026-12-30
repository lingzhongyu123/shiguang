const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync('static/app.js', 'utf8');

function mkEl() {
  return {value:'',innerHTML:'',textContent:'',hidden:false,dataset:{},style:{},
    addEventListener(){},querySelectorAll(){return []},querySelector(){return null},
    classList:{add(){},remove(){}},focus(){},
    setAttribute(){},select(){},setSelectionRange(){},appendChild(){},removeChild(){},remove(){}};
}
function harness(opts) {
  opts = opts || {};
  const nodes = new Map(), data = new Map(opts.data), sdata = new Map(opts.sdata);
  function element(id) {
    if (!nodes.has(id)) nodes.set(id, mkEl());
    return nodes.get(id);
  }
  const context = vm.createContext({console, Uint8Array, TextDecoder, FileReader:opts.FileReader, Array, Date, JSON, Math, String,
    crypto:require('node:crypto').webcrypto,
    navigator:opts.navigator, confirm:opts.confirm || (()=>true),
    document:{getElementById:element,querySelectorAll(){return []},querySelector(){return element('query')},
      createElement:()=>mkEl(),body:{appendChild(){},removeChild(){}},
      getSelection:()=>({rangeCount:0,getRangeAt(){return null},removeAllRanges(){},addRange(){}}),
      execCommand:()=>true},
    window:{scrollTo(){}}, location:{reload(){}},
    localStorage:{getItem:k=>data.get(k)||null,setItem:(k,v)=>data.set(k,String(v)),removeItem:k=>data.delete(k)},
    sessionStorage:opts.noSessionStorage ? undefined : {getItem:k=>sdata.get(k)||null,setItem:(k,v)=>sdata.set(k,String(v)),removeItem:k=>sdata.delete(k)},
    fetch:opts.fetch || (()=>new Promise(()=>{})), setTimeout(){},clearTimeout(){},setInterval(){return 1},clearInterval(){}});
  vm.runInContext(source, context);
  return {context,data,sdata,element};
}

test('draft preserves exact text, mode and selected historical date',()=>{
  const {context:c,data,element:e}=harness();
  e('inRaw').value='  不是放弃\n仍然在做  ';e('inMode').value='/深度复盘';e('inDate').value='2026-10-06';c.saveDraft();
  e('inRaw').value='';e('inMode').value='';e('inDate').value='';c.restoreDraft();
  assert.equal(e('inRaw').value,'  不是放弃\n仍然在做  ');
  assert.equal(e('inMode').value,'/深度复盘');assert.equal(e('inDate').value,'2026-10-06');
});
test('recovery never deletes failed raw while another draft is present',()=>{
  const {context:c,data,element:e}=harness();data.set('sg_failed_raw','旧失败原文');data.set('sg_draft','新草稿');c.recoverSession();
  assert.equal(e('inRaw').value,'新草稿');assert.equal(data.get('sg_failed_raw'),'旧失败原文');
});
test('recovered raw is saved as draft before removing recovery slot',()=>{
  const {context:c,data,element:e}=harness();data.set('sg_failed_raw','可恢复原文');c.recoverSession();
  assert.equal(e('inRaw').value,'可恢复原文');assert.equal(data.get('sg_draft'),'可恢复原文');assert.ok(!data.has('sg_failed_raw'));
});
test('first-ever submission shows progress above the empty timeline',()=>{
  const {context:c,element:e}=harness();
  c.renderLog();
  assert.match(e('logList').innerHTML,/还没有归档的日志/);
  e('pendingEntry').hidden=true;
  c.pollJob('first-job',null);
  assert.equal(e('pendingEntry').hidden,false);
  assert.match(e('pendStage').textContent,/等待整理/);
  assert.match(e('pendHint').textContent,/原文已保存/);
  assert.doesNotMatch(e('logList').innerHTML,/还没有归档的日志/);
});

test('paste title uses current body, keeps whitespace and edits, and undo is per journal',async()=>{
  const {context:c,element:e,data}=harness();
  vm.runInContext(fs.readFileSync('static/writer.js','utf8'),c);
  const f=e('inRaw');
  const text='暮色\n  今天沿着湖边慢慢地走，碰到一只白色的小猫。以前来这里跑步时，从来没有注意到它。\n\n\n';
  c.navigator={clipboard:{readText:async()=>text}};
  await c.pasteIntoWriter();
  f.value+='  刚加的一句。  ';
  const edited=f.value;
  e('btnPasteApplyTitle').onclick();
  assert.equal(data.get('sg_draft'),'# '+edited.replace('\n','\n\n'));
  c.applyWriterHistory(-1);
  assert.equal(f.value,edited);
  c.showPasteTitleBanner(c.detectPastedTitle(edited));
  f.value='修改过的'+edited;
  e('btnPasteApplyTitle').onclick();
  assert.equal(f.value,'修改过的'+edited);
  e('inDate').value='2026-01-03';
  c.clearSubmittedDraft({raw:f.value,date:'2026-01-03',mode:''});
  assert.equal(e('inDate').value,c.todayKey());
  f.value='第二篇尚未触发延迟快照';
  assert.equal(c.applyWriterHistory(-1),true);
  assert.equal(f.value,'');
  assert.equal(c.applyWriterHistory(-1),false);
  assert.equal(c.applyWriterHistory(1),true);
  assert.equal(f.value,'第二篇尚未触发延迟快照');
});

test('closing writer invalidates a pending clipboard permission request',async()=>{
  const {context:c,element:e}=harness();
  vm.runInContext(fs.readFileSync('static/writer.js','utf8'),c);
  let accept;
  c.navigator={clipboard:{readText:()=>new Promise(resolve=>{accept=resolve})}};
  const op=c.pasteIntoWriter();
  c.cancelWriterPaste();
  e('inRaw').value='新草稿';
  accept('迟到的粘贴');
  await op;
  assert.equal(e('inRaw').value,'新草稿');
  assert.equal(e('btnWriterPaste').disabled,false);
});

test('missing or unrelated job receipt preserves exact draft, retry id, and edits in flight',async()=>{
  const {context:c,data,element:e}=harness();
  const sent=[];
  let resolve;
  c.api=(_method,path,body)=>{
    if(path!=='/api/process')return Promise.resolve([]);
    sent.push(body.request_id);
    return new Promise(r=>{resolve=r});
  };
  const raw='  今天听到了新的想法。 \n';
  e('inRaw').value=raw;
  e('inDate').value='2026-06-19';
  for (const receipt of [{},{jobId:'wrong'}]) {
    e('btnProcess').onclick();
    resolve(receipt);
    await new Promise(r=>setImmediate(r));
    assert.equal(e('inRaw').value,raw);
    assert.equal(data.get('sg_draft'),raw);
    assert.equal(JSON.parse(data.get('sg_submission')).request_id,sent[0]);
    assert.equal(data.has('sg_job'),false);
  }
  e('btnProcess').onclick();
  e('inRaw').value='正在写另一篇';
  c.saveDraft();
  resolve({jobId:sent[0]});
  await new Promise(r=>setImmediate(r));
  assert.equal(new Set(sent).size,1);
  assert.equal(data.get('sg_draft'),'正在写另一篇');
  assert.equal(data.has('sg_submission'),false);
  assert.equal(JSON.parse(data.get('sg_job')).id,sent[0]);
});

test('reopening resumes progress immediately, reconnect only reads the same job',async()=>{
  const start=Date.now()-75000;
  const {context:c,data,element:e}=harness({data:[['sg_job',JSON.stringify({id:'j42',t:start})]]});
  c._authenticated=true;
  let calls=0, offline=true, wrongMethod=false;
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  c.api=async(method,url)=>{
    if (method!=='GET') wrongMethod=true;
    if (url==='/api/jobs') return [];
    assert.equal(url,'/api/jobs/j42');
    calls++;
    if (offline) throw new Error('offline');
    return {status:'running',stage:'generating',preview:'正在生成的正文'};
  };
  c.recoverSession();
  await tick();
  assert.equal(calls,1);
  for (let i=0;i<2;i++) {c._poller.check();await tick()}
  assert.equal(c._poller,null);
  assert.equal(e('btnReconnectJob').hidden,false);
  offline=false;
  e('btnReconnectJob').onclick();
  await tick();
  assert.equal(wrongMethod,false);
  assert.equal(calls,4);
  assert.equal(JSON.parse(data.get('sg_job')).t,start);
  assert.equal(e('btnReconnectJob').hidden,true);
  assert.equal(e('pendPreview').textContent,'正在生成的正文');
  e('pendDraft').open=false;
  c.renderLog();
  c._poller.check();
  await tick();
  assert.equal(e('pendDraft').open,false);
});
test('background refresh does not overwrite unsaved profile',()=>{
  const {context:c,element:e}=harness();e('profileEdit').value='我的编辑';c._profileDirty=true;c.renderProfile();
  assert.equal(e('profileEdit').value,'我的编辑');
});
test('background refresh does not destroy entry editor',()=>{
  const {context:c,element:e}=harness();e('logList').innerHTML='正在编辑';c._editingEntry=1;c.renderLog();
  assert.equal(e('logList').innerHTML,'正在编辑');
});
test('request identifiers are independent',()=>{
  const {context:c}=harness();assert.match(c.newSubmissionId(),/^[a-f0-9]{32}$/);assert.notEqual(c.newSubmissionId(),c.newSubmissionId());
});
test('mdText strips markdown and preserves newlines',()=>{
  const {context:c}=harness();
  assert.equal(c.mdText('# 标题\n**加粗** 与 *斜体* 与 `代码`\n- 项目一\n• 项目二'),
    '标题\n加粗 与 斜体 与 代码\n· 项目一\n· 项目二');
});
test('copy-body button appears only when entry has body',()=>{
  const {context:c,element:e}=harness();
  c.state.entries=[
    {id:1,date:'2026-11-11',polished:'# 标题\n正文'},
    {id:2,date:'2026-11-10',polished:'   '},
    {id:3,date:'2026-11-09'}
  ];
  c.renderLog();
  assert.match(e('logList').innerHTML,/data-copy="1"/);
  assert.doesNotMatch(e('logList').innerHTML,/data-copy="2"/);
  assert.doesNotMatch(e('logList').innerHTML,/data-copy="3"/);
});
test('copies title separately from complete narrative and AI guidance',()=>{
  const {context:c,element:e}=harness();
  const entry={id:7,date:'2026-11-28',polished:'# 做了两件事\r\n\r\n正文第一段。\r\n\r\n第二段。\r\n注：人名有同音字。',
    understanding:'理解第一段。\n\n理解第二段。',advice:['观察: 第一件事;建议: 做一步;目的: 减轻负担','建议：先歇一会\n再决定']};
  assert.equal(c.splitJournalTitle(entry.polished).title,'做了两件事');
  assert.equal(c.journalCopyText(entry),
    '正文第一段。\r\n\r\n第二段。\n\n理解与回应\n理解第一段。\n\n理解第二段。\n\nAI 建议\n观察: 第一件事\n建议: 做一步\n目的: 减轻负担\n\n建议：先歇一会\n再决定');
  c.state.entries=[entry];c.renderLog();
  const html=e('logList').innerHTML;
  assert.match(html,/data-copy-title="7"/);
  assert.doesNotMatch(html,/人名有同音字/);
  assert.match(html,/data-eb="整理"[\s\S]*第二段。[\s\S]*理解与回应[\s\S]*AI 建议[\s\S]*再决定[\s\S]*data-eb="复盘"/);
  assert.equal(c.journalCopyText({polished:'我今天走了很久。\n后来回家了。'}),'我今天走了很久。\n后来回家了。');
});
test('old reflection questions stay out of journal copy and leave advice intact',()=>{
  const {context:c}=harness();
  const text=c.journalCopyText({polished:'正文。',understanding:'你已经尝试过了。',
    advice:['观察: 事情很多;建议: 留一件明天做;思考: 今天做了多少？;目的: 留点余力',
      '**值得思考的问题：**\n还能再做一件吗？', '建议：和同伴约时间。']});
  assert.equal(text,'正文。\n\n理解与回应\n你已经尝试过了。\n\nAI 建议\n观察: 事情很多\n建议: 留一件明天做\n目的: 留点余力\n\n建议：和同伴约时间。');
});
test('copyText uses Clipboard API when available',async()=>{
  let copied=null;
  const {context:c}=harness({navigator:{clipboard:{writeText:(t)=>{copied=t;return Promise.resolve();}}}});
  const ok=await c.copyText('# 标题\n正文');
  assert.equal(ok,true);assert.equal(copied,'# 标题\n正文');
});
test('copyText falls back to legacy copy when Clipboard API unavailable',async()=>{
  const {context:c}=harness({});
  const ok=await c.copyText('hello');
  assert.equal(ok,true);
});

 test('copy body excludes AI notes and preserves narrative',()=>{
 const {context:c}=harness();
 assert.equal(c.bodyForCopy('# 今天\n\n正文说到同音字。\n\n注：人名可能存在同音字混淆。\n请核对。'),'今天\n\n正文说到同音字。');
 assert.equal(c.bodyForCopy('正文\n第二段'),'正文\n第二段');
 });

test('memo import preserves existing draft and reads selected TXT',()=>{
  let reader;
  const {context:c,element:e,data}=harness({FileReader:class {
    constructor(){reader=this;}
    readAsArrayBuffer(){this.result=new TextEncoder().encode('备忘录原文\n第二段').buffer;}
  }});
  e('inRaw').value='已有草稿';
  c.$('fileNoteImport').onchange({target:{files:[{name:'录音.TXT',size:50}],value:'x'}});
  e('inRaw').value+='继续输入';
  reader.onload();
  assert.equal(e('inRaw').value,'已有草稿继续输入\n\n备忘录原文\n第二段');
  assert.equal(data.get('sg_draft'),e('inRaw').value);
});
test('memo decoding handles UTF16 and GB encoded Chinese',()=>{
  const {context:c}=harness();
  assert.equal(c.decodeNote(Uint8Array.from([255,254,45,78]).buffer),'中');
  assert.equal(c.decodeNote(Uint8Array.from([214,208,206,196]).buffer),'中文');
});

test('obsolete add-to-todo button removed and verified adviceRefs render clickable',()=>{
  const {context:c,element:e}=harness();
  c.state.entries=[{
    id:9,date:'2026-11-30',polished:'# 今天\n正文',
    advice:['观察: 之前试过。\n建议: 继续。\n目的: 稳步推进'],
    adviceRefs:[{id:2,date:'2026-10-05',title:'十月记录'}]
  }];
  c.renderLog();
  const html=e('logList').innerHTML;
  assert.doesNotMatch(html,/data-todo=/);
  assert.doesNotMatch(html,/转为待办/);
  assert.match(html,/data-source="2"/);
  assert.match(html,/2026-10-05 日志 #2/);
});

test('highlightEscaped escapes HTML/XSS and highlights literal words',()=>{
  const {context:c}=harness();
  const out=c.highlightEscaped('<img src=x onerror=alert(1)> 完成100%测试',['100%','<img']);
  assert.doesNotMatch(out,/<img/);
  assert.match(out,/<mark>&lt;img<\/mark>/);
  assert.match(out,/<mark>100%<\/mark>/);
});

test('calendar is Monday-first, marks entries independently, and leaves unrated blank',()=>{
  const {context:c,element:e}=harness();
  assert.equal(c.buildCalendarCells('2026-11').leadingBlanks,6); // 2026-11-01 is Sunday
  assert.equal(c.buildCalendarCells('2026-12').leadingBlanks,1); // 2026-12-01 is Tuesday
  assert.equal(c.shiftMonth('2026-01',-1),'2025-12');
  assert.equal(c.shiftMonth('2026-12',1),'2027-01');
  c.state.calMonth='2026-11';
  c.state.calEntryCounts={'2026-11-02':2};
  c.state.moods={'2026-11-03':'愉快'};
  c.renderCalendar();
  const gridHtml=e('calGrid').innerHTML;
  assert.match(gridHtml,/data-cal-date="2026-11-02"[^>]*>.*?<span class="cal-dot"/);
  assert.match(gridHtml,/data-cal-date="2026-11-03"[^>]*>.*?🙂/);
  assert.doesNotMatch(gridHtml,/data-cal-date="2026-11-04"[^>]*>.*?(?:😞|😣|😐|🙂|😄|cal-dot)/);
});

test('ask range supports past month and renderAskResult escapes DOM safely',()=>{
  const {context:c,element:e}=harness();
  assert.deepEqual(JSON.parse(JSON.stringify(c.computeAskRange('30d','','','2026-12-02'))),
    {start:'2026-11-03',end:'2026-12-02'});
  c.renderAskResult({
    answered:true,
    answer:'测试回答 <script>alert(1)</script>',
    facts:[{text:'事实 <b>粗体</b>',entryIds:[15]}],
    interpretations:[{text:'试探推断 <img src=x>',entryIds:[15]}],
    limitations:'仅覆盖近一月',
    sources:[{id:15,date:'2026-11-20',title:'标题'}],
    coverage:{start:'2026-11-03',end:'2026-12-02',examinedCount:3,totalInRange:3,mode:'full'}
  });
  const html=e('askResult').innerHTML;
  assert.doesNotMatch(html,/<script>|<b>粗体|<img/);
  assert.match(html,/已核对 3 \/ 3 篇日志（完整覆盖）/);
  assert.match(html,/data-source="15"/);
});

test('index.html removes goals/todos cards and keeps 那年今日 before composer with voice button',()=>{
  const html=fs.readFileSync('static/index.html','utf8');
  assert.doesNotMatch(html,/活跃目标|行动事项|id="goalNew"|id="todoNew"|id="btnGoalAdd"|id="btnTodoAdd"/);
  assert.ok(html.indexOf('id="revisitCard"') < html.indexOf('class="card composer"'));
  assert.match(html,/id="btnVoice"/);
});

test('all scenery entries have matching webp files',()=>{
  const files=[...source.matchAll(/\{\s*file:\s*"([^"]+)"/g)].map(m=>m[1]);
  assert.equal(files.length, 54);
  for (const f of files) {
    assert.ok(fs.existsSync('static/scenery/' + f + '.webp'), 'Missing scenery webp: ' + f);
  }
});

test('derivedStale entry renders reprocess button and profile shows capacity and review flags',()=>{
  const {context:c,element:e}=harness();
  c.state.entries=[{id:42,date:'2026-12-01',polished:'# 修订\n我不想退组',derivedStale:true}];
  c.renderLog();
  assert.match(e('logList').innerHTML,/data-reprocess="42"/);
  assert.match(e('logList').innerHTML,/按修订正文重新分析/);

  c.state.profile={
    updated:'2026-12-04',
    sectionStats:{'长期背景':{active:18,inPrompt:15,cap:15}},
    sections:{'长期背景':['背景1']},
    items:[
      {id:1,section:'长期背景',text:'旧事实',status:'active',inPrompt:false,reviewNeeded:true,sources:[42]},
    ]
  };
  c.renderProfile();
  const ph=e('profileView').innerHTML;
  assert.match(ph,/共 18 条，15 条供 AI 参考/);
  assert.doesNotMatch(ph,/暂未注入（超出本节容量）/);
  assert.match(ph,/待核实期间不供 AI 参考/);
  assert.match(ph,/来源正文已修改，请复核/);
  assert.match(ph,/data-averify="1"/);
});

test('profile history keeps quoted evidence separate from the current confirmed version',()=>{
  const {context:c,element:e}=harness();
  c.state.profile = {items:[{id:1,section:'长期偏好',text:'现在的看法',status:'active',
    sources:[20,21],evidence:[{id:20,date:'2026-09-06',title:'旧记录'}],
    revisions:[{section:'长期偏好',text:'以前的看法 <b>',status:'active',sources:[20]}]
  }]};
  c.renderProfile();
  const history=e('profileView').innerHTML;
  assert.match(history,/画像变化/);
  assert.match(history,/以前的看法 &lt;b&gt;/);
  assert.match(history,/data-source="20"/);
  assert.match(history,/data-profile-revise="1"/);
});

test('pending memory renders similarArchive side-by-side merge option and ask renders mood citations',()=>{
  const {context:c,element:e}=harness();
  c.state.pending=[{
    id:5,text:'最近不想独处',cat:'近期变化',src:10,evi:'中',
    similarArchive:[{id:2,section:'长期偏好',text:'喜欢独处'}]
  }];
  c.renderPending();
  const pendHtml=e('pendList').innerHTML;
  assert.match(pendHtml,/已有相近档案/);
  assert.match(pendHtml,/data-merge="5:2"/);
  assert.match(pendHtml,/data-ok="5"/);

  c.state.moods={'2026-12-02':'烦躁'};
  c.renderAskResult({
    answered:true,
    answer:'12月2日标记了烦躁，当天没有日记。',
    facts:[{text:'12月2日标记了 😣 烦躁，当天没有日记',entryIds:[],moodDates:['2026-12-02']}],
    interpretations:[],
    sources:[],
    moodSources:[{date:'2026-12-02',mood:'烦躁'}],
    coverage:{start:'2026-12-01',end:'2026-12-04',examinedCount:0,totalInRange:0,moodCount:1,mode:'moods_only'}
  });
  const askHtml=e('askResult').innerHTML;
  assert.match(askHtml,/并检索 1 条每日心情/);
  assert.match(askHtml,/data-mood-date="2026-12-02"/);
  assert.match(askHtml,/引用每日心情/);
});

test('ask advisor renders advice cards safely, cross-month mood emoji, and copy text',()=>{
  const {context:c,element:e}=harness();
  // Cross-month mood is NOT in state.moods, only in res.moodSources
  const res={
    answered:true,
    answer:'建议先把大任务拆成15分钟起步。',
    advice:[{
      title:'拆小第一步 <script>x</script>',
      basis:'结合你档案中「偏好短时聚焦」和旧日志经验',
      steps:'今晚只列3行提纲。',
      entryIds:[8]
    }],
    facts:[{text:'十月有过类似经验',entryIds:[8],moodDates:['2026-10-05']}],
    interpretations:[],
    sources:[{id:8,date:'2026-10-05',title:'十月日记'}],
    moodSources:[{date:'2026-10-05',mood:'低落'}],
    coverage:{start:'2026-10-01',end:'2026-12-04',examinedCount:1,totalInRange:1,moodCount:1,usedProfile:true,mode:'full'}
  };
  c.renderAskResult(res);
  const html=e('askResult').innerHTML;
  assert.doesNotMatch(html,/<script>/);
  assert.match(html,/建议与可试方案/);
  assert.match(html,/已参考个人档案/);
  assert.match(html,/😞 2026-10-05/);
  assert.match(html,/data-source="8"/);
  const copied=c.askCopyText(res);
  assert.match(copied,/建议与可试方案/);
  assert.match(copied,/今晚只列3行提纲/);
  const indexHtml=fs.readFileSync('static/index.html','utf8');
  assert.match(indexHtml,/id="askChips"/);
  assert.match(indexHtml,/id="btnAskCancel"/);
  assert.match(indexHtml,/id="askFollowupBar"/);
});

test('load-more entries button renders only when hasMoreEntries and no selectedDate',()=>{
  const {context:c,element:e}=harness();
  c.state.entries=[{id:1,date:'2026-12-01',polished:'# 标题\n正文'}];
  c.state.hasMoreEntries=true;
  c.renderLog();
  assert.match(e('logList').innerHTML,/id="btnLoadMoreEntries"/);
  assert.match(e('logList').innerHTML,/加载更早日志/);

  c.state.selectedDate='2026-12-01';
  c.renderLog();
  assert.doesNotMatch(e('logList').innerHTML,/id="btnLoadMoreEntries"/);

  c.state.selectedDate='';
  c.state.hasMoreEntries=false;
  c.renderLog();
  assert.doesNotMatch(e('logList').innerHTML,/id="btnLoadMoreEntries"/);
});

test('ask result renders followup/clear buttons and persists/restores via sessionStorage',()=>{
  const {context:c,sdata,element:e}=harness();
  const sampleRes={
    answered:true,
    answer:'建议先拆分任务。',
    advice:[{title:'第一步',basis:'依据档案',steps:'列提纲',entryIds:[12]}],
    facts:[],
    interpretations:[],
    sources:[{id:12,date:'2026-12-01',title:'十二月'}],
    moodSources:[],
    coverage:{start:'2026-11-05',end:'2026-12-04',examinedCount:1,totalInRange:1,usedProfile:true,mode:'full'}
  };
  c.saveLastAsk({question:'我最近卡住了怎么办？',range:'30d',start:'',end:'',result:sampleRes,
    turns:[{question:'我最近卡住了怎么办？',result:sampleRes}]});
  assert.ok(sdata.has('sg_ask_last'));
  e('askQuestion').value='';
  e('askResult').innerHTML='';
  c.restoreLastAsk();
  assert.equal(e('askQuestion').value,'');
  assert.match(e('askResult').innerHTML,/我最近卡住了怎么办？/);
  e('askQuestion').value='还没写完的下一条';
  c.restoreLastAsk();
  assert.match(e('askResult').innerHTML,/id="btnAskFollowup"/);
  assert.match(e('askResult').innerHTML,/id="btnAskClear"/);
  assert.equal(e('askCard').open,true);

  // Clicking followup sets followup state and unhides followup bar
  e('btnAskFollowup').onclick();
  assert.equal(e('askFollowupBar').hidden,false);
  assert.match(e('askFollowupLabel').textContent,/我最近卡住了怎么办/);
  assert.equal(e('askQuestion').value,'还没写完的下一条');

  // Clicking clear removes sessionStorage entry and hides result
  e('btnAskClear').onclick();
  assert.equal(e('askResult').hidden,true);
  assert.equal(e('askFollowupBar').hidden,true);
  assert.ok(!sdata.has('sg_ask_last'));
});

test('reprocess retry routes to pollReprocess instead of pollJob and keeps composer raw untouched',async()=>{
  const calls=[];
  const fakeJobs=[{id:'rep-1',status:'failed',raw:'原口述',mode:'',date:'2026-12-01',created_at:'2026-12-01 10:00:00',target_entry_id:77,error:'失败'}];
  const {context:c,element:e}=harness({
    fetch:(url)=>{
      calls.push(url);
      if (url==='/api/jobs') return Promise.resolve({ok:true,status:200,json:()=>Promise.resolve(fakeJobs)});
      if (url==='/api/jobs/rep-1/retry') return Promise.resolve({ok:true,status:200,json:()=>Promise.resolve({jobId:'rep-1'})});
      return new Promise(()=>{});
    }
  });
  let reprocessPolled=null, normalPolled=null;
  c.pollReprocess=(jid,eid)=>{ reprocessPolled={jid,eid}; };
  c.pollJob=(jid)=>{ normalPolled=jid; };
  e('inRaw').value='原口述';
  const retryBtn={disabled:false,dataset:{retryJob:'rep-1',status:'failed'}};
  e('unfinishedBox').querySelectorAll=(sel)=> sel==='[data-retry-job]' ? [retryBtn] : [];
  c.refreshJobs();
  await new Promise(r=>setTimeout(r,20));
  retryBtn.onclick();
  await new Promise(r=>setTimeout(r,20));
  assert.deepEqual(reprocessPolled,{jid:'rep-1',eid:77});
  assert.equal(normalPolled,null);
  assert.equal(e('inRaw').value,'原口述');
});

test('daily speculative perspective renders badge and inline clickable date links while hiding when empty',()=>{
  const {context:c,element:e}=harness();
  c.state.entries=[
    {
      id:2,date:'2026-12-15',polished:'# 散会后想明白了\n散会后才想明白那个问题。',
      understanding:'散会后思路清了些。',
      perspective:'结合 2026-12-01 [日志 #1] 和 <script>x</script>，也许你需要一点时间形成想法。',
      advice:[],
      adviceRefs:[{id:1,date:'2026-12-01',title:'月初开会'}]
    },
    {
      id:1,date:'2026-12-01',polished:'# 流水账\n今天去买了菜。',
      understanding:'平实的一天。',perspective:'',advice:[],adviceRefs:[]
    }
  ];
  c.renderLog();
  const html=e('logList').innerHTML;
  assert.doesNotMatch(html,/<script>/);
  assert.match(html,/另一个值得考虑的角度 <span class="chip">推测<\/span>/);
  assert.match(html,/class="btn ghost small inline-ref source-link" data-source="1">2026-12-01 原文<\/button>/);
  // Routine entry without perspective does not render perspective box
  assert.equal((html.match(/perspective-box/g)||[]).length, 1);

  // Copy text includes speculative perspective cleanly and strips internal [日志 #1]
  const copied=c.journalCopyText(c.state.entries[0]);
  assert.match(copied,/另一个值得考虑的角度（推测）/);
  assert.match(copied,/2026-12-01/);
  assert.doesNotMatch(copied,/\[日志 #1\]/);
});

test('monthly summary renders quoted excerpts distinctly with clickable date refs and survives shifted IDs',()=>{
  const {context:c,element:e}=harness();
  c.state.entries=[{
    id:120,date:'2026-12-28',mode:'/月总结',
    polished:'# 十二月总结\n\n## 这个月，我有哪些变化\n### 我开始分得清，想知道结果和害怕来不及\n> 「最近做实验一直想看结果，我是不是太急功近利了」 2026-12-01 [日志 #1]\n> 「那阵子反复刷实验结果，主要是担心赶不上答辩」 2026-12-28 [日志 #3]\n\n月初你用“急功近利”评价自己，月底你能指出那次焦虑和答辩期限有关。',
    understanding:'',perspective:'',advice:[],
    // Simulate post-restore shifted IDs (#1 -> #101, #3 -> #103)
    adviceRefs:[{id:101,date:'2026-12-01',title:'月初'},{id:103,date:'2026-12-28',title:'月底'}]
  }];
  c.renderLog();
  const html=e('logList').innerHTML;
  assert.match(html,/这个月，我有哪些变化/);
  assert.match(html,/class="quote-line"/);
  assert.match(html,/data-source="101">2026-12-01 原文<\/button>/);
  assert.match(html,/data-source="103">2026-12-28 原文<\/button>/);
  // Wrapper journal-response opens cleanly even when only adviceRefs is present
  assert.match(html,/class="journal-response"[\s\S]*参考历史日志/);
  // Copy text strips > quote prefix and [日志 #id] cleanly
  const copied=c.journalCopyText(c.state.entries[0]);
  assert.doesNotMatch(copied,/^> /m);
  assert.doesNotMatch(copied,/\[日志 #\d+\]/);
});

test('timeline renders one card per entry sorted by date desc, avoids duplicating plain first sentence, and shows rated mood only',()=>{
  const {context:c,element:e}=harness();
  c.state.moods={'2026-12-06':'愉快'};
  c.state.entries=[
    {id:10,date:'2026-12-06',polished:'# 独立标题\n这是带标题的正文第一句。'},
    {id:11,date:'2026-12-06',polished:'没有独立标题的一篇日志，直接记录今天的想法。'},
    {id:99,date:'2026-11-05',polished:'# 补写上个月\n跨月补写应排到上个月位置。'}
  ];
  c.renderLog();
  const html=e('logList').innerHTML;
  // Chronological order: 12-06 (#11, #10) come BEFORE backdated 11-05 (#99)
  assert.ok(html.indexOf('data-tl-select="11"') < html.indexOf('data-tl-select="10"'));
  assert.ok(html.indexOf('data-tl-select="10"') < html.indexOf('data-tl-select="99"'));
  // Three separate cards (two on the same day, not collapsed into date accordion)
  assert.equal((html.match(/class="tl-card"/g)||[]).length, 3);
  // Plain entry #11 has no separate title, so its first sentence appears only once inside card
  const prev11=c.timelineCardPreview(c.state.entries[1]);
  assert.equal(prev11.title,'');
  assert.match(prev11.excerpt,/没有独立标题/);
  assert.match(html,/class="tl-excerpt tl-excerpt-only"/);
  // Mood emoji shown for rated day (2026-12-06), omitted for unrated day (2026-11-05)
  const trackHtml=html.split('id="tlReaderWrap"')[0];
  assert.match(trackHtml,/data-date="2026-12-06"[\s\S]*?tl-mood[^>]*>🙂/);
  assert.doesNotMatch(trackHtml,/data-date="2026-11-05"[\s\S]*?tl-mood/);
  // Default reader displays newest entry (#11)
  assert.match(html,/id="tlReader" data-eid="11"/);
});

test('timeline handles empty, single-entry, and calendar day filter with show-all control',()=>{
  const {context:c,element:e}=harness();
  c.state.entries=[];
  c.renderLog();
  assert.match(e('logList').innerHTML,/还没有归档的日志/);

  c.state.entries=[{id:5,date:'2026-12-01',polished:'# 唯一一篇\n正文内容'}];
  c.renderLog();
  assert.equal((e('logList').innerHTML.match(/data-tl-select=/g)||[]).length, 1);
  assert.match(e('logList').innerHTML,/第 1 \/ 1 篇/);

  c.state.selectedDate='2026-12-01';
  c.renderLog();
  assert.match(e('logList').innerHTML,/id="btnTimelineShowAll"/);
  assert.match(e('logList').innerHTML,/显示全部/);
});

test('timeline renders desktop prev/next buttons and loadMore shows retry text on failure',async()=>{
  let failOnce=true;
  const {context:c,element:e}=harness({
    fetch:(url)=>{
      if (url.startsWith('/api/entries?limit=')) {
        if (failOnce) { failOnce=false; return Promise.resolve({ok:false,status:500,json:()=>Promise.resolve({detail:'网络波动'})}); }
        return Promise.resolve({ok:true,status:200,json:()=>Promise.resolve([{id:1,date:'2026-11-01',polished:'# 更早\n内容'}])});
      }
      return new Promise(()=>{});
    }
  });
  c.state.entries=[
    {id:3,date:'2026-12-06',polished:'# 最新\n一'},
    {id:2,date:'2026-12-05',polished:'# 昨天\n二'}
  ];
  c.state.entriesLoadedCount=2;
  c.state.hasMoreEntries=true;
  c.renderLog();
  assert.match(e('logList').innerHTML,/id="btnTlPrev"/);
  assert.match(e('logList').innerHTML,/id="btnTlNext"/);

  await c.loadMoreEntries();
  assert.equal(e('btnLoadMoreEntries').textContent,'加载失败，点此重试');
  assert.equal(e('btnLoadMoreEntries').disabled,false);

  await c.loadMoreEntries();
  assert.equal(c.state.entries.length,3);
});

test('abstinence streak card renders count, milestone, discreet toggle, and escapes history notes',()=>{
  const {context:c,data,element:e}=harness();
  c.state.abstinence={
    active:{id:2,startDate:'2026-11-28',days:10,active:true},
    currentDays:10,bestDays:15,totalRelapses:1,today:'2026-12-08',
    history:[{id:1,startDate:'2026-11-10',endDate:'2026-11-25',days:15,note:'熬夜 <script>x</script>',active:false}]
  };
  c.renderAbstinence();
  const html=e('streakCard').innerHTML;
  assert.match(html,/戒色天数/);
  assert.match(html,/>10<\/span>/);
  assert.match(html,/已满 7 天/);
  assert.match(html,/历史最长 15 天/);
  assert.doesNotMatch(html,/<script>/);
  assert.match(html,/熬夜 &lt;script&gt;/);

  // Toggle discreet display switches heading to 自律天数 and persists in localStorage
  e('btnStreakDiscreet').onclick();
  assert.equal(data.get('sg_streak_discreet'),'1');
  assert.match(e('streakCard').innerHTML,/自律天数/);
  assert.doesNotMatch(e('streakCard').innerHTML,/记录破戒/);
});

test('guessNoteDate extracts dates from filename and text and falls back to today',()=>{
  const {context:c}=harness();
  const today=c.todayKey();
  assert.equal(c.guessNoteDate('2026-12-23_日记.txt','今天很开心'),'2026-12-23');
  assert.equal(c.guessNoteDate('20261205.txt','正文'),'2026-12-05');
  assert.equal(c.guessNoteDate('备忘录.txt','2026年11月9日 整理笔记'),'2026-11-09');
  assert.equal(c.guessNoteDate('随记.txt','无日期内容'),today);
});

test('fileNoteImport supports multiple txt files and populates batch import card',async ()=>{
  const htmlSrc=fs.readFileSync('static/index.html','utf8');
  assert.match(htmlSrc,/id="fileNoteImport"[^>]*multiple/);
  const {context:c,element:e}=harness({FileReader:class {
    readAsArrayBuffer(f){
      this.result=new TextEncoder().encode(f._content).buffer;
      this.onload();
    }
  }});
  c.$('fileNoteImport').onchange({target:{files:[
    {name:'2026-12-22.txt',size:20,_content:'第一篇内容'},
    {name:'2026-12-21.txt',size:20,_content:'第二篇内容'}
  ],value:'x'}});
  await new Promise(r=>setImmediate(r));
  assert.equal(e('batchImportCard').hidden,false);
  assert.match(e('batchImportCount').textContent,/2 篇/);
  const listHtml=e('batchImportList').innerHTML;
  assert.match(listHtml,/2026-12-21\.txt/);
  assert.match(listHtml,/2026-12-22\.txt/);
  assert.ok(listHtml.indexOf('2026-12-21.txt') < listHtml.indexOf('2026-12-22.txt'));
  assert.match(listHtml,/value="2026-12-21"/);
  assert.match(listHtml,/value="2026-12-22"/);
  assert.equal(e('btnBatchSubmit').textContent,'一键导入 (2)');
});

test('multi-turn memory chat sends history, renders chat thread safely, and resets on clear',async ()=>{
  const sent=[];
  const {context:c,element:e}=harness({
    fetch:async (url,opts)=>{
      if (url.startsWith('/api/bootstrap')) return new Promise(()=>{});
      sent.push({url,body:JSON.parse(opts.body)});
      return {
        ok:true,status:200,
        json:async ()=>({
          answered:true,
          answer:'结合你的记忆，第 ' + sent.length + ' 轮回复 <script>bad()</script>',
          facts:[],interpretations:[],advice:[],sources:[{id:5,date:'2026-12-01',title:'旧日记'}],moodSources:[],
          coverage:{start:'',end:'',examinedCount:0,totalInRange:0,moodCount:0,eventCount:2,usedProfile:true,usedEvents:true,mode:'memory_chat'}
        })
      };
    }
  });
  e('askRange').value='all';
  e('askQuestion').value='今天想随便聊聊电影';
  e('btnAsk').onclick();
  await new Promise(r=>setTimeout(r,10));
  assert.equal(sent.length,1);
  assert.equal(sent[0].body.history,undefined);
  assert.equal(e('askQuestion').value,'');
  assert.match(e('askResult').innerHTML,/结合记忆自由对话/);
  assert.match(e('askResult').innerHTML,/2 条重要事件/);
  assert.doesNotMatch(e('askResult').innerHTML,/<script>/);

  // Second turn automatically carries history & renders chat thread bubbles
  e('askQuestion').value='那你结合我性格推荐一部吧';
  e('btnAsk').onclick();
  await new Promise(r=>setTimeout(r,10));
  assert.equal(sent.length,2);
  assert.equal(sent[1].body.history.length,2);
  assert.equal(sent[1].body.history[0].role,'user');
  assert.equal(sent[1].body.history[1].role,'assistant');
  assert.deepEqual(sent[1].body.history[1].sourceIds,[5]);
  assert.match(e('askResult').innerHTML,/class="ask-chat-thread"/);
  assert.match(e('askResult').innerHTML,/今天想随便聊聊电影/);
  assert.match(e('askResult').innerHTML,/那你结合我性格推荐一部吧/);

  // Clear resets turns so a fresh conversation starts without history
  e('btnAskClear').onclick();
  assert.equal(e('askResult').hidden,true);
  e('askQuestion').value='换个全新话题';
  e('btnAsk').onclick();
  await new Promise(r=>setTimeout(r,10));
  assert.equal(sent[2].body.history,undefined);
});

test('apk hooks handle incoming share text and smart back button',()=>{
  const {context:c,element:e}=harness();
  c.showApp();
  e('inRaw').value='已有草稿';
  const ok=c.window.__sgIncomingShare('从备忘录分享的一段话');
  assert.equal(ok,true);
  assert.match(e('inRaw').value,/已有草稿\n\n从备忘录分享的一段话/);
  assert.equal(c.window.__sgHandleBack(),false);
});

test('applyBootstrap hydrates entries, calendar, chats, abstinence, and revisit in one pass',()=>{
  const {context:c,element:e}=harness();
  c.applyBootstrap({
    entries:[{id:7,date:'2026-12-20',polished:'# 单次加载\n首屏聚合数据。'}],
    hasMoreEntries:false,
    pending:[],
    profile:{sections:{},items:[]},
    events:[],
    moods:{byDate:{'2026-12-20':'愉快'}},
    calendar:{month:'2026-12',entryCounts:{'2026-12-20':1},moods:{'2026-12-20':'愉快'}},
    abstinence:{active:null,currentDays:0,bestDays:0,totalRelapses:0,history:[]},
    jobs:[],
    chats:[{id:3,title:'聊山川',updatedAt:'2026-12-20 12:00:00',messageCount:4}],
    revisit:{id:2,date:'2026-11-20',excerpt:'# 过去\n那年今日。',summary:'那年今日摘要'}
  },60);
  assert.equal(c.state.entries.length,1);
  assert.equal(c.state.moods['2026-12-20'],'愉快');
  assert.match(e('logList').innerHTML,/单次加载/);
  assert.match(e('askThreadSelect').innerHTML,/聊山川/);
  assert.equal(e('revisitCard').hidden,false);
  assert.equal(e('revisitDate').textContent,'2026-11-20');
});

test('optimistic mood update renders immediately and rolls back on failure',async ()=>{
  let rejectReq;
  const {context:c}=harness({
    fetch:()=>new Promise((_,rej)=>{ rejectReq=rej; })
  });
  c.state.moods={'2026-12-25':'平静'};
  const p=c.saveMood('2026-12-25','愉快');
  // Updated synchronously BEFORE server responds
  assert.equal(c.state.moods['2026-12-25'],'愉快');
  rejectReq(new Error('网络断开'));
  await p;
  // Rolled back cleanly on failure
  assert.equal(c.state.moods['2026-12-25'],'平静');
});

test('streamAsk parses SSE preview and done events incrementally',async ()=>{
  const chunks=[
    ': ok\n\nevent: preview\ndata: {"text":"先说第一句"}\n\n',
    'event: preview\ndata: {"text":"先说第一句，再补第二句"}\n\n',
    'event: done\ndata: {"answered":true,"answer":"先说第一句，再补第二句","facts":[],"interpretations":[],"advice":[],"sources":[],"moodSources":[],"coverage":{"mode":"memory_chat"}}\n\n'
  ];
  let idx=0;
  const previews=[];
  const {context:c}=harness({
    fetch:async url=>url==='/api/ask/stream' ? ({
      ok:true,status:200,
      headers:{get:(k)=>k.toLowerCase()==='content-type'?'text/event-stream; charset=utf-8':''},
      body:{
        getReader:()=>({
          read:async ()=>{
            if (idx >= chunks.length) return {done:true,value:undefined};
            return {done:false,value:new TextEncoder().encode(chunks[idx++])};
          },
          cancel:()=>{}
        })
      }
    }) : new Promise(()=>{})
  });
  const res=await c.streamAsk({question:'你好'},null,(txt)=>previews.push(txt));
  assert.deepEqual(previews,['先说第一句','先说第一句，再补第二句']);
  assert.equal(res.answer,'先说第一句，再补第二句');
});

test('reflection preview arrives before final evidence even across split UTF-8 bytes', async () => {
  const events=[];
  const bytes = new TextEncoder().encode('event: preview\ndata: {"records":[{"text":"心情"}]}\n\n: waiting\n\nevent: done\ndata: {"threads":[]}\n\n');
  let pos=0;
  const {context:c}=harness();
  c.fetch=async()=>({
    ok:true,status:200,headers:{get:()=>'text/event-stream'},
    body:{getReader:()=>({read:async()=>{
      if(pos>=bytes.length) return {done:true};
      if(pos===bytes.length-5) assert.equal(events[0], '心情');
      return {done:false,value:bytes.slice(pos,++pos)};
    }})}
  });
  const result=await c.postEventStream('/api/reflections',{stream:true},null,p=>events.push(p.records[0].text));
  assert.deepEqual(events,['心情']);
  assert.equal(result.threads.length,0);
});

test('switching sessions stops a pending reflection without displaying private content', async()=>{
  const {context:c}=harness();
  let canceled=false;
  c.fetch=async()=>({
    ok:true,headers:{get:()=>'text/event-stream'},
    body:{getReader:()=>({
      read:async()=>{ c._sessionGeneration++; return {done:true}; },
      cancel:()=>{canceled=true;}
    })}
  });
  await assert.rejects(c.postEventStream('/api/reflections',{},null,()=>assert.fail()),/会话已更换/);
  assert.ok(canceled);
});

test('batch import uses lastModified fallback, dedups, fills descending dates, submits queue cleanly, and renders import analyze actions',async ()=>{
  const calls=[];
  const {context:c,element:e}=harness({
    FileReader:class {
      readAsArrayBuffer(f){
        this.result=new TextEncoder().encode(f._content).buffer;
        this.onload();
      }
    },
    fetch:async (url,opts)=>{
      calls.push({url,method:(opts&&opts.method)||'GET',body:opts&&opts.body?JSON.parse(opts.body):null});
      if (url==='/api/batch-import') return {ok:true,status:200,json:async ()=>({ok:true,created:2,skipped:0,jobIds:['j1','j2']})};
      if (url==='/api/jobs') return {ok:true,status:200,json:async ()=>[]};
      return {ok:true,status:200,json:async ()=>({})};
    }
  });
  const ts=new Date(2026,11,15,10,30,0).getTime();
  const info=c.guessNoteDateInfo('现在是北京时间的1030.txt','现在是北京时间的10:30，今天很平静',ts);
  assert.equal(info.date,'2026-12-15');
  assert.equal(info.source,'文件时间');

  // Supports .md + dedups identical content + preserves order
  c.$('fileNoteImport').onchange({target:{files:[
    {name:'b.md',size:20,lastModified:ts,_content:'第二篇内容'},
    {name:'a.txt',size:20,lastModified:ts,_content:'第一篇内容'},
    {name:'a_copy.txt',size:20,lastModified:ts,_content:'第一篇内容'}
  ],value:'x'}});
  await new Promise(r=>setImmediate(r));
  assert.match(e('batchImportCount').textContent,/2 篇/);
  assert.match(e('batchImportList').innerHTML,/文件时间/);

  // Descending sequential date fill
  e('batchSeqStart').value='2026-12-25';
  e('btnBatchSeqFill').onclick();
  assert.match(e('batchImportList').innerHTML,/value="2026-12-25"/);
  assert.match(e('batchImportList').innerHTML,/value="2026-12-24"/);

  // Queue mode submit calls /api/batch-import + /api/jobs (no loadUnfinished ReferenceError!)
  e('query').value='queue';
  e('batchAiMode').value='/快速';
  e('btnBatchSubmit').onclick();
  await new Promise(r=>setTimeout(r,15));
  const batchReq=calls.find(x=>x.url==='/api/batch-import');
  assert.ok(batchReq);
  assert.equal(batchReq.body.analyze,true);
  assert.equal(batchReq.body.mode,'/快速');
  assert.ok(calls.some(x=>x.url==='/api/jobs'));

  // Imported entry shows AI analyze button & log bar; failed jobs >=2 shows retry-all button
  c.state.entries=[{id:55,date:'2026-12-25',model:'import',polished:'原样导入正文',raw:'原样导入正文',understanding:'',summary:'',advice:[]}];
  c.renderLog();
  assert.match(e('logList').innerHTML,/id="btnAnalyzeImported"/);
  assert.match(e('logList').innerHTML,/生成 AI 理解与复盘/);
  c.renderJobs([
    {id:'f1',status:'failed',date:'2026-12-24',raw:'a',created_at:'2026-12-24 10:00:00'},
    {id:'f2',status:'failed',date:'2026-12-25',raw:'b',created_at:'2026-12-25 10:00:00'}
  ]);
  assert.match(e('unfinishedBox').innerHTML,/id="btnRetryAllJobs"/);
});

test('batch import sorts by date extracted from filename or content, breaks ties by time, and switches sort mode',async ()=>{
  const {context:c,element:e}=harness({
    FileReader:class {
      readAsArrayBuffer(f){
        this.result=new TextEncoder().encode(f._content).buffer;
        this.onload();
      }
    }
  });
  // Filename has no date for z.txt, date is inside content (12-18); a.txt has date 12-24 in filename;
  // two files share 12-20 with different times inside text (21:15 vs 08:30)
  c.$('fileNoteImport').onchange({target:{files:[
    {name:'a_2026-12-24.txt',size:20,_content:'最新的一篇'},
    {name:'m_night.txt',size:20,_content:'2026年12月20日 现在是北京时间的21:15，晚上复盘'},
    {name:'z_old.txt',size:20,_content:'2026-12-18 最早的一篇在正文里'},
    {name:'b_morning.txt',size:20,_content:'2026-12-20 现在是北京时间的8:30，早上记录'}
  ],value:'x'}});
  await new Promise(r=>setImmediate(r));
  const ascHtml=e('batchImportList').innerHTML;
  // Default date-asc: z_old (12-18) < b_morning (12-20 08:30) < m_night (12-20 21:15) < a_2026-12-24 (12-24)
  assert.ok(ascHtml.indexOf('z_old.txt') < ascHtml.indexOf('b_morning.txt'));
  assert.ok(ascHtml.indexOf('b_morning.txt') < ascHtml.indexOf('m_night.txt'));
  assert.ok(ascHtml.indexOf('m_night.txt') < ascHtml.indexOf('a_2026-12-24.txt'));

  // Switch to date-desc reverses order
  c.sortBatchItems('date-desc');
  c.renderBatchImport();
  const descHtml=e('batchImportList').innerHTML;
  assert.ok(descHtml.indexOf('a_2026-12-24.txt') < descHtml.indexOf('m_night.txt'));
  assert.ok(descHtml.indexOf('m_night.txt') < descHtml.indexOf('b_morning.txt'));
  assert.ok(descHtml.indexOf('b_morning.txt') < descHtml.indexOf('z_old.txt'));

  // Switch to name-asc sorts by natural filename
  c.sortBatchItems('name-asc');
  c.renderBatchImport();
  const nameHtml=e('batchImportList').innerHTML;
  assert.ok(nameHtml.indexOf('a_2026-12-24.txt') < nameHtml.indexOf('b_morning.txt'));
  assert.ok(nameHtml.indexOf('b_morning.txt') < nameHtml.indexOf('m_night.txt'));
  assert.ok(nameHtml.indexOf('m_night.txt') < nameHtml.indexOf('z_old.txt'));
});

test('a cancelled chat request preserves a newly typed question and lets the user recover both',async()=>{
  const {context:c,element:e}=harness();
  let fail, recover;
  c.streamAsk=()=>new Promise((_,reject)=>{fail=reject;});
  e('askError').appendChild=el=>{recover=el;};
  e('askQuestion').value='看看上周的日记';
  e('btnAsk').onclick();
  e('askQuestion').value='还有今天';
  fail({name:'AbortError'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(e('askQuestion').value,'还有今天');
  assert.equal(e('btnAsk').disabled,false);
  recover.onclick();
  assert.equal(e('askQuestion').value,'看看上周的日记\n\n还有今天');
});

test('a late answer cannot replace another conversation or stop its progress',async()=>{
  const {context:c,element:e}=harness();
  const requests=[];
  c.streamAsk=()=>new Promise(resolve=>{requests.push(resolve);});
  e('askQuestion').value='第一段';
  e('btnAsk').onclick();
  c.startNewChat();
  e('askQuestion').value='新话题';
  e('btnAsk').onclick();
  requests[0]({answered:true,answer:'旧回答',threadId:1});
  await new Promise(resolve=>setImmediate(resolve));
  assert.doesNotMatch(e('askResult').innerHTML,/旧回答/);
  assert.equal(e('btnAsk').disabled,true);
  assert.equal(c._activeThreadId,null);
  requests[1]({answered:true,answer:'新回答',threadId:2});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(c._activeThreadId,2);
  assert.equal(e('btnAsk').disabled,false);
  assert.match(e('askResult').innerHTML,/新回答/);
});

test('finishing a journal in the background leaves the next draft and reading position in place',async()=>{
  const {context:c,element:e}=harness();
  let tick;
  c.document.body.dataset={pane:'record'};
  c.document.querySelector=()=>null;
  c.setInterval=f=>{tick=f;return 1;};
  c.api=async(method,path)=>path==='/api/jobs/abc'?{status:'done',entryId:3}:[];
  c._tlVisibleEntries=[{id:8}];
  c._selectedEntryId=8;
  e('inRaw').value='下一篇内容';
  c.switchPane=()=>assert.fail('must not switch panes');
  c._pendingNew={follow:true,selected:8};
  e('btnProcess').disabled=true;
  c.pollJob('abc',e('btnProcess'));
  const running=c._poller;
  c.pollJob('abc',null);
  assert.ok(c._poller === running);
  tick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(e('inRaw').value,'下一篇内容');
  assert.equal(c._selectedEntryId,8);
  assert.equal(e('archiveNotice').dataset.entry,'3');
  assert.equal(e('btnProcess').disabled,false);
  assert.equal(c._poller,null);
});

test('dedicated chat pane is separated from log pane, switches via nav tab, and toggles welcome state',()=>{
  const html=fs.readFileSync('static/index.html','utf8');
  assert.match(html,/id="pane-chat"/);
  assert.match(html,/data-pane="chat">对话<\/button>/);
  const logPart=html.split('id="pane-chat"')[0];
  assert.doesNotMatch(logPart,/id="askQuestion"/);

  const {context:c,element:e}=harness();
  c.switchPane('chat');
  assert.equal(e('pane-chat').hidden,false);
  assert.equal(e('pane-log').hidden,true);
  assert.equal(e('pane-record').hidden,true);

  c.renderAskResult({answered:true,answer:'你之前爬过山 [日志 #15]，状态很好。',facts:[],interpretations:[],advice:[],sources:[{id:15,date:'2026-12-10',title:'爬山'}],moodSources:[],coverage:{mode:'memory_chat',model:'deepseek-flash',deep:true}});
  assert.equal(e('askWelcome').hidden,true);
  const bubblePart=e('askResult').innerHTML.split('引用日志')[0];
  assert.doesNotMatch(bubblePart,/日志 #15|data-source="15"/);
  assert.match(e('askResult').innerHTML,/引用日志[\s\S]*data-source="15"/);
  assert.match(e('askResult').innerHTML,/ask-answer-bubble/);
  assert.match(e('askResult').innerHTML,/deepseek-flash 深度思考/);
  // Deep thinking toggle updates label and persists
  assert.equal(e('btnAskDeep').textContent,'深度思考：开');
  e('btnAskDeep').onclick();
  assert.equal(e('btnAskDeep').textContent,'深度思考：关');
  c.resetAskChat();
  assert.equal(e('askWelcome').hidden,false);

  // Chat sidebar renders threads, updates current title, and closes via Android back button
  assert.match(html,/id="chatSidebar"/);
  assert.match(html,/id="chatThreadList"/);
  assert.match(html,/id="btnChatSidebar"/);
  c.applyBootstrap({
    chats:[
      {id:11,title:'周末爬山计划',updatedAt:'2026-12-26 10:00:00',messageCount:6},
      {id:12,title:'科研复盘',updatedAt:'2026-12-20 09:00:00',messageCount:2}
    ]
  },60);
  const sideHtml=e('chatThreadList').innerHTML;
  assert.match(sideHtml,/data-chat-open="11"/);
  assert.match(sideHtml,/data-chat-del="12"/);
  assert.match(sideHtml,/周末爬山计划/);
  assert.match(sideHtml,/3 轮/);
  e('btnChatSidebar').onclick();
  assert.equal(e('chatSidebarBackdrop').hidden,false);
  assert.equal(c.window.__sgHandleBack(),true);
  assert.equal(e('chatSidebarBackdrop').hidden,true);
});

test('startup holds all private content until a live authenticated bootstrap succeeds',async()=>{
  const seed = JSON.stringify({
    ts: Date.now(),
    entries: [{id: 501, date: '2026-12-26', polished: '# 早安\n先看到缓存日志。'}],
    hasMoreEntries: false,
    profile: {sections: {}, updated: ''},
    events: [],
    moods: {byDate: {'2026-12-26': '平静'}},
    calendar: {month: '2026-12', entryCounts: {'2026-12-26': 1}, moods: {'2026-12-26': '平静'}},
    chats: [],
    jobs: []
  });

  for (const fetch of [
    async()=>{throw new Error('offline')},
    async()=>({status:401,ok:false}),
    async()=>({status:200,ok:true,json:async()=>({error:'not ready'})})
  ]) {
    const {context:c,data,element:e}=harness({
      data:[['sg_boot_cache',seed],['sg_draft','原文草稿']],
      sdata:[['sg_ask_last',JSON.stringify({question:'私密问题',result:{answer:'私密回答'}})]],
      fetch
    });
    assert.equal(e('app').hidden,true);
    assert.equal(e('navTabs').hidden,true);
    assert.equal(e('inRaw').value,'');
    assert.equal(e('askQuestion').value,'');
    assert.equal(c.state.entries.length,0);
    assert.ok(!data.has('sg_boot_cache'));
    await new Promise(r=>setImmediate(r));
    assert.equal(e('app').hidden,true);
    assert.equal(e('loginPane').hidden,false);
    assert.equal(e('inRaw').value,'');
    assert.equal(e('askQuestion').value,'');
    assert.equal(c.state.entries.length,0);
    assert.equal(data.get('sg_draft'),'原文草稿');
  }

  const requests=[];
  let respond;
  const {context:c,data,element:e}=harness({
    data:[['sg_boot_cache',seed],['sg_draft','原文草稿']],
    fetch:(url,opt)=>{
      requests.push([url,opt.cache]);
      return new Promise(resolve=>{ respond=resolve; });
    }
  });
  c.window.__sgIncomingShare('新分享');
  assert.equal(e('inRaw').value,'');
  assert.equal(e('app').hidden,true);
  assert.equal(requests.length,1);
  assert.match(requests[0][0],/^\/api\/bootstrap\?/);
  assert.equal(requests[0][1],'no-store');
  respond({ok:true,status:200,json:async()=>({entries:[{id:1,date:'2026-12-01',polished:'最新正文'}]})});
  await new Promise(r=>setImmediate(r));
  assert.equal(e('app').hidden,false);
  assert.equal(c.state.entries[0].id,1);
  assert.equal(e('inRaw').value,'原文草稿\n\n新分享');
  assert.ok(!data.has('sg_boot_cache'));
});

test('archive edits restore exact text by entry, protect changed originals and clean up on cancel or save',async()=>{
  const entry={id:7,date:'2026-11-01',polished:'原稿',contentVersion:2,understanding:'旧理解'};
  const {context:c,data}=harness({data:[['sg_draft','独立口述草稿']]});
  c.state.entries=[entry];
  const controls={};
  const body=mkEl();
  body.querySelector=sel=>controls[sel] ||= mkEl();
  const input=body.querySelector('textarea');
  input.addEventListener=(name,fn)=>{input[name]=fn};
  c.editArchiveEntry(entry,body);
  input.value='  新正文\n\n';
  input.input();
  assert.equal(data.get('sg_draft'),'独立口述草稿');
  assert.equal(c.readEditDraft(7).text,'  新正文\n\n');
  assert.equal(c.readEditDraft(8),null);
  c.window.__sgHandleBack();
  assert.equal(c._editingEntry,null);
  assert.match(c.buildReaderHtml(entry),/恢复编辑草稿/);
  c.editArchiveEntry(entry,body);
  assert.equal(input.value,'  新正文\n\n');
  assert.equal(input.readOnly,false);
  c.window.__sgHandleBack();
  entry.contentVersion=3;
  entry.polished='新版本';
  c.editArchiveEntry(entry,body);
  assert.match(body.innerHTML,/当前归档正文/);
  assert.equal(input.readOnly,true);
  assert.equal(controls['[data-esave]'].disabled,true);
  controls['[data-rebase]'].onclick();
  assert.equal(input.readOnly,false);
  assert.equal(c.readEditDraft(7).version,3);
  c.api=async()=>{throw new Error('正文已在别处修改')};
  controls['[data-esave]'].onclick();
  await new Promise(r=>setImmediate(r));
  assert.equal(input.readOnly,false);
  assert.equal(c.readEditDraft(7).text,'  新正文\n\n');
  controls['[data-ecancel]'].onclick();
  assert.equal(c.readEditDraft(7),null);

  c.editArchiveEntry(entry,body);
  input.value=' 第四版 ';
  input.input();
  let patch;
  c.api=async(method,url,payload)=>{patch=payload; return {ok:true};};
  c.refreshAll=()=>{};
  controls['[data-esave]'].onclick();
  await new Promise(r=>setImmediate(r));
  assert.equal(patch.contentVersion,3);
  assert.equal(patch.polished,'第四版');
  assert.equal(c.readEditDraft(7),null);
  assert.equal(entry.derivedStale,true);
  assert.equal(c.journalCopyText(entry),'第四版');
});

test('stale reviews stay out of all reader tabs, copy text and previews',()=>{
  const {context:c}=harness();
  const entry={id:7,date:'2026-11-01',polished:'新正文',raw:'原始口述',derivedStale:true,
    summary:'旧提炼',understanding:'旧理解',perspective:'旧角度',growth:'旧成长',takeaway:'旧摘录',
    warning:'旧提示',advice:['旧建议'],adviceRefs:[{id:3}],mempack:['旧记忆'],profileDelta:'旧画像',
    events:[{title:'旧事件'}]};
  c._activeTab[7]='复盘';
  const html=c.buildReaderHtml(entry);
  assert.doesNotMatch(html,/旧(?:提炼|理解|角度|成长|摘录|提示|建议|记忆|画像|事件)|data-source|data-et="复盘"/);
  assert.match(html,/新正文/);
  assert.match(html,/原始口述/);
  assert.equal(c.journalCopyText(entry),'新正文');
  assert.equal(c.timelineCardPreview({...entry,polished:''}).excerpt,'原始口述');
  assert.match(html,/data-follow-story="7">后来呢/);
  for (const mode of ['/月总结','/周总结','/查看画像']) {
    assert.doesNotMatch(c.buildReaderHtml({...entry,mode}),/data-follow-story/);
  }
});

test('month jumps have separate results, cancel stale requests and preserve page offsets and deep links',async()=>{
  const {context:c,element:e}=harness();
  const initial={id:10,date:'2026-12-01',polished:'最近一篇'};
  const older={id:7,date:'2026-10-05',polished:'以前的一篇'};
  c.state.entries=[initial];
  c.state.entriesLoadedCount=1;
  c.state.hasMoreEntries=true;
  c.state.calMonth='2026-12';
  c.renderLog();
  let resolveOld;
  const calls=[];
  c.api=async(method,url)=>{
    calls.push(url);
    if(url==='/api/entries?month=2026-09') return new Promise(resolve=>{resolveOld=resolve;});
    if(url==='/api/entries?month=2026-10') return [older];
    if(url==='/api/entries?month=2026-11') throw new Error('离线');
    if(url==='/api/entries?date=2026-10-05') return [older];
    if(url==='/api/entries/7') return older;
    if(url.startsWith('/api/calendar')) return {month:'2026-10'};
    if(url.startsWith('/api/entries?limit=')) return [{id:9,date:'2026-11-20',polished:'中间的一篇'}];
    throw new Error('Unexpected '+url);
  };
  const oldRequest=c.selectTimelineMonth('2026-09');
  await c.selectTimelineMonth('2026-10');
  resolveOld([]);
  await oldRequest;
  assert.equal(c.state.selectedMonth,'2026-10');
  assert.equal(c._selectedEntryId,7);
  assert.equal(c.entryForReader(7),older);
  assert.equal(c.state.entries.length,1);
  assert.doesNotMatch(e('logList').innerHTML,/btnLoadMoreEntries/);
  await c.selectTimelineMonth('2026-11');
  assert.equal(c.state.selectedMonth,'2026-10');
  assert.equal(c._selectedEntryId,7);
  assert.match(e('tlMonthStatus').textContent,/加载失败/);
  await c.selectCalendarDate('2026-10-05');
  assert.equal(c.state.selectedDate,'2026-10-05');
  assert.equal(c.state.selectedMonth,'');
  c.selectCalendarDate('');
  assert.equal(c._selectedEntryId,10);
  assert.match(e('logList').innerHTML,/btnLoadMoreEntries/);
  await c.loadMoreEntries();
  assert.ok(calls.includes('/api/entries?limit=60&offset=1'));
  await c.selectTimelineMonth('2026-10');
  c.setReadingMode(true);
  await c.openEntryById(7);
  assert.equal(c._readingMode,false);
  assert.equal(c.state.selectedMonth,'');
  assert.equal(c.state.entriesLoadedCount,2);
  assert.equal(c._selectedEntryId,7);
});

test('immersive reading preserves navigation, reader actions and Android back behavior',()=>{
  const {context:c,element:e}=harness();
  c.state.entries=[{id:2,date:'2026-12-02',polished:'第二篇'},{id:1,date:'2026-12-01',polished:'第一篇',raw:'原始口述'}];
  c.renderLog();
  e('btnReading').onclick();
  assert.equal(c._readingMode,true);
  assert.equal(e('btnReading').textContent,'退出阅读');
  e('btnTlNext').onclick();
  assert.equal(c._selectedEntryId,1);
  assert.match(e('tlReaderWrap').innerHTML,/原始口述/);
  assert.match(e('tlReaderWrap').innerHTML,/data-copy="1"/);
  assert.match(e('tlReaderWrap').innerHTML,/data-edit="1"/);
  assert.equal(c.window.__sgHandleBack(),true);
  assert.equal(c._readingMode,false);
  assert.equal(c._selectedEntryId,1);
});

test('revisit back and forward reuse viewed summaries and ignore superseded replies',async()=>{
  const {context:c,element:e}=harness();
  const item=id=>({id,date:'2026-01-02',summary:'第'+id+'条',excerpt:'原文'});
  let calls=0,reply;
  c.api=()=>{calls++;return new Promise(resolve=>{reply=resolve;});};
  c.renderRevisitCard(item(1));
  const next=c.loadRevisit(true);
  assert.equal(e('btnRevisitNext').disabled,true);
  assert.equal(e('revisitExcerpt').textContent,'第1条');
  reply(item(2));
  await next;
  c.loadRevisit(true,-1);
  assert.equal(e('revisitExcerpt').textContent,'第1条');
  c.loadRevisit(true,1);
  assert.equal(e('revisitExcerpt').textContent,'第2条');
  assert.equal(calls,1);
  const late=c.loadRevisit(true);
  c.renderRevisitCard(item(3));
  reply(item(4));
  await late;
  assert.equal(e('revisitExcerpt').textContent,'第3条');
  assert.equal(e('btnRevisitPrev').disabled,true);
  c.showLogin();
  assert.equal(c._revisitPages.length,0);
  assert.equal(e('revisitExcerpt').textContent,'');
});

test('reader directory lists only current sections and includes neighboring dates',()=>{
  const {context:c}=harness();
  const entry={id:5,date:'2026-02-09',polished:'# 新想法\n正文',raw:'口述',understanding:'理解',advice:['建议']};
  c._tlVisibleEntries=[{id:6,date:'2026-02-11',polished:'# 后来\n正文'},entry,
    {id:4,date:'2026-01-06',polished:'# 起初\n正文'}];
  const html=c.buildReaderHtml(entry);
  assert.match(html,/data-reader-jump="response"/);
  assert.match(html,/data-reader-jump="advice"/);
  assert.match(html,/id="btnReaderPrev".*较新.*后来/);
  assert.match(html,/id="btnReaderNext".*更早.*起初/);
  const stale=c.buildReaderHtml({...entry,derivedStale:true});
  assert.doesNotMatch(stale,/data-reader-jump="(?:response|advice)"/);
  assert.match(stale,/data-reader-jump="raw"/);
});

test('phase 1: scenery metadata, revisit days-ago, Huawei-Notes writer tools, and warm motion helpers',()=>{
  const scenerySrc = fs.readFileSync('static/scenery.js', 'utf8');
  const writerSrc = fs.readFileSync('static/writer.js', 'utf8');
  const motionSrc = fs.readFileSync('static/motion.js', 'utf8');
  const {context:c, data, element:e} = harness();
  // Provide minimal body/classList/dataset/event support for companion modules
  const cls = new Set();
  c.document.body.dataset = { pane: 'record' };
  c.document.body.style = { setProperty(){} };
  c.document.body.classList = {
    add(k){ cls.add(k); },
    remove(k){ cls.delete(k); },
    contains(k){ return cls.has(k); },
    toggle(k, force){ if (force === undefined) { if (cls.has(k)) cls.delete(k); else cls.add(k); } else if (force) cls.add(k); else cls.delete(k); }
  };
  c.document.addEventListener = ()=>{};
  vm.runInContext(scenerySrc, c);
  vm.runInContext(writerSrc, c);
  vm.runInContext(motionSrc, c);

  // 1) All 54 sceneries carry precomputed brightness & category metadata
  assert.equal(c.SCENERY_LIST.length, 54);
  for (const sc of c.SCENERY_LIST) {
    assert.ok(['bright', 'mid', 'dark'].includes(sc.topTone), 'topTone ' + sc.file);
    assert.ok(['light', 'dark'].includes(sc.tone), 'tone ' + sc.file);
    assert.ok(['mountain', 'snow', 'lake', 'forest'].includes(sc.cat), 'cat ' + sc.file);
  }
  c.applySceneryTone({ topTone: 'bright', tone: 'light' });
  assert.equal(c.document.body.dataset.sceneryTop, 'bright');
  assert.equal(c.document.body.dataset.sceneryTone, 'light');

  // 2) Pure-scenery mode toggles cleanly and exits via Android back button
  e('app').hidden = false;
  assert.equal(c.setPureScenery(true), true);
  assert.equal(cls.has('pure-scenery'), true);
  assert.equal(c.window.__sgHandleBack(), true);
  assert.equal(cls.has('pure-scenery'), false);

  // 3) Revisit card keeps revisitDate exact and adds relative days in revisitAgo
  c.renderRevisitCard({ id: 9, date: '2026-05-04', excerpt: '旧日记内容', summary: '旧日记内容' }, false, 0);
  assert.equal(e('revisitDate').textContent, '2026-05-04');
  assert.match(e('revisitAgo').textContent, /天前/);

  // 4) Writer undo/redo stack, paste title detection, draft trigger preview, and mode persistence
  e('inRaw').value = '第一版文字';
  c.pushWriterSnapshot(true);
  e('inRaw').value = '第一版文字，加上第二句';
  c.pushWriterSnapshot(true);
  assert.equal(c.applyWriterHistory(-1), true);
  assert.equal(e('inRaw').value, '第一版文字');
  assert.equal(c.applyWriterHistory(1), true);
  assert.equal(e('inRaw').value, '第一版文字，加上第二句');

  c.syncWriterChrome();
  assert.match(e('writerPromptTitle').textContent, /继续未完成的记录/);
  assert.equal(e('writerPromptPreview').hidden, false);

  const cand = c.detectPastedTitle('周末山间散步\n今天下午沿着山路走了很远，心情慢慢平静下来，也重新整理了接下来的计划。');
  assert.ok(cand);
  assert.equal(cand.title, '周末山间散步');
  assert.match(cand.formatted, /^# 周末山间散步\n\n/);
  assert.equal(c.detectPastedTitle('这是一句带句号的正文。\n后面继续写很多很多字凑够长度用来测试不会被当成标题。'), null);

  c.rememberLastMode('/深度复盘');
  assert.equal(data.get('sg_last_mode'), '/深度复盘');

  // 5) Warm contextual save toast returns non-empty human copy
  assert.ok(c.pickWarmSaveToast('').length >= 6);
  assert.match(c.pickWarmSaveToast('/周总结'), /总结/);
});

test('phase 2: standalone reader prefs, time distance, summary outline card, and horizontal month-mood rail',()=>{
  const readerSrc = fs.readFileSync('static/reader.js', 'utf8');
  const {context:c, data, element:e} = harness();
  vm.runInContext(readerSrc, c);

  // 1) Reader typography preferences persist and apply to #logList
  c.saveReaderPrefs({ size: 20, lh: 2.25, font: 'sans', theme: 'warm' });
  assert.equal(JSON.parse(data.get('sg_reader_prefs')).theme, 'warm');
  assert.equal(e('logList').dataset.readerTheme, 'warm');
  assert.equal(e('logList').dataset.readerFont, 'sans');

  // 2) Time distance text
  assert.match(c.entryTimeDistanceText('2026-05-04'), /这是 \d+ 天前的你写下的文字/);
  assert.equal(c.entryTimeDistanceText(c.todayKey()), '这是今天写下的文字');

  // 3) Horizontal month rail aggregates representative moods per month
  c.state.moods = { '2026-05-01': '愉快', '2026-05-04': '愉快', '2026-05-09': '平静', '2026-06-15': '兴奋' };
  c.state.entries = [
    { id: 10, date: '2026-06-15', polished: '# 夏日傍晚\n沿着湖边慢跑。', summary: '傍晚湖边跑步放空。', understanding: '你享受当下。' },
    { id: 9, date: '2026-05-04', polished: '# 五月初\n第一次慢跑三公里。' }
  ];
  const railHtml = c.buildMonthRailHtml('2026-06');
  assert.match(railHtml, /data-mrail-ym="2026-05"[\s\S]*🙂/);
  assert.match(railHtml, /data-mrail-ym="2026-06"[\s\S]*😄/);

  // 4) buildReaderHtml renders summary outline card + standalone ebook reader chrome
  c._tlVisibleEntries = c.state.entries;
  const html = c.buildReaderHtml(c.state.entries[0]);
  assert.match(html, /class="tl-outline-card"/);
  assert.match(html, /傍晚湖边跑步放空。/);
  assert.match(html, /data-open-reader="10"/);
  assert.match(html, /id="readerProgressFill"/);
  assert.match(html, /id="btnReaderPrefs"/);
  assert.match(html, /id="btnReaderMore"/);
  assert.match(html, /id="btnReaderNext"/);
});

test('living scenery pauses in writer/reader, quick notes preserve originals on merge, and sentence highlights split safely',()=>{
  const scenerySrc = fs.readFileSync('static/scenery.js', 'utf8');
  const jotsSrc = fs.readFileSync('static/jots.js', 'utf8');
  const {context:c, element:e} = harness();
  const cls = new Set();
  c.document.body.dataset = { pane: 'record' };
  c.document.body.style = { setProperty(){} };
  c.document.body.classList = {
    add(k){ cls.add(k); },
    remove(k){ cls.delete(k); },
    contains(k){ return cls.has(k); },
    toggle(k, force){ if (force === undefined) { if (cls.has(k)) cls.delete(k); else cls.add(k); } else if (force) cls.add(k); else cls.delete(k); }
  };
  c.document.addEventListener = ()=>{};
  vm.runInContext(scenerySrc, c);
  vm.runInContext(jotsSrc, c);

  // 1) Living ambient background pauses automatically during writing & reading
  c.configureAmbientForScene({ cat: 'snow' });
  assert.equal(c.isAmbientPaused(), false);
  cls.add('writing-open');
  c.syncAmbientMotionState();
  assert.equal(c.isAmbientPaused(), true);
  assert.equal(cls.has('motion-paused'), true);
  cls.delete('writing-open');
  cls.add('reading-open');
  c.syncAmbientMotionState();
  assert.equal(c.isAmbientPaused(), true);
  cls.delete('reading-open');
  c.syncAmbientMotionState();
  assert.equal(c.isAmbientPaused(), false);

  // 2) Quick notes render & merge into writer while preserving original state.quickNotes
  const today = c.todayKey();
  c.state.quickNotes = [{ id: 8, date: today, content: '刚才突然意识到，我可能一直在追求别人认可的优秀。', mergedEntryId: null, createdAt: today + ' 14:20:00' }];
  c.renderQuickNotes();
  assert.match(e('quickNotesBrief').textContent, /今天 1 条/);
  assert.equal(e('writerJotsBar').hidden, false);
  c.mergeQuickNotesIntoWriter(c.state.quickNotes);
  assert.match(e('inRaw').value, /\[14:20 随手记\] 刚才突然意识到/);
  assert.equal(c.state.quickNotes.length, 1);

  // 3) Sentence splitter wraps sentences without breaking inline HTML tags
  const wrapped = c.splitHtmlIntoSentences('第一句话。<b>加粗的第二句！</b>第三句？');
  assert.match(wrapped, /class="reader-sent"[^>]*>第一句话。<\/span>/);
  assert.match(wrapped, /<b><span class="reader-sent"[^>]*>加粗的第二句！<\/span><\/b>/);

  // 4) Highlights render quote, note, and source jump cleanly
  c.state.highlights = [{ id: 3, entryId: 12, entryDate: '2026-12-20', quote: '慢慢走比较快。', note: '提醒自己别急', createdAt: '2026-12-20 20:00:00' }];
  c.renderHighlights();
  assert.match(e('highlightsList').innerHTML, /慢慢走比较快。/);
  assert.match(e('highlightsList').innerHTML, /提醒自己别急/);
  assert.match(e('highlightsList').innerHTML, /data-source="12"/);
});

test('explore & growth modules: covers, filmstrip, 4-scale zoom, parallel time, future letters, chapters, and mind map',()=>{
  const exploreSrc = fs.readFileSync('static/explore.js', 'utf8');
  const growthSrc = fs.readFileSync('static/growth.js', 'utf8');
  const {context:c, element:e} = harness();
  const created = [];
  c.document.createElement = () => { const el = mkEl(); created.push(el); return el; };
  vm.runInContext(exploreSrc, c);
  vm.runInContext(growthSrc, c);

  // 1) Per-entry cover slug routing & explicit override
  const researchSlug = c.entryCoverSlug({ id: 5, polished: '# 组会\n今天和导师讨论论文实验' });
  assert.ok(c.COVER_THEME_POOLS.research.includes(researchSlug));
  assert.equal(c.entryCoverSlug({ id: 5, coverScenery: 'west-lake', polished: '科研论文' }), 'west-lake');

  // 2) Filmstrip & 4-scale zoom (month/year) + Android back reset
  c.state.entries = [
    { id: 12, date: '2026-12-10', polished: '# 十二月\n湖边散步', coverScenery: 'west-lake' },
    { id: 11, date: '2026-10-08', polished: '# 十月\n第一次科研讨论', coverScenery: 'everest' }
  ];
  c.state.moods = { '2026-12-10': '愉快' };
  c.renderFilmstrip();
  assert.match(e('filmstripPanel').innerHTML, /film-frame/);
  assert.match(e('filmstripPanel').innerHTML, /west-lake\.webp/);

  c.setTimelineZoom(2, '2026-12-10');
  assert.equal(c._timelineZoom, 2);
  assert.match(e('tlZoomView').innerHTML, /2026 年 12 月/);
  assert.match(e('tlZoomView').innerHTML, /data-zoom-month="2026-10"/);
  c.setTimelineZoom(3, '2026-12-10');
  assert.equal(c._timelineZoom, 3);
  assert.match(e('tlZoomView').innerHTML, /2026 年/);
  assert.equal(c.window.__sgHandleBack(), true);
  assert.equal(c._timelineZoom, 1);

  // 3) Parallel moments switcher
  c.state.parallelMoments = {
    label: '过去那些同样的深夜',
    items: [{ id: 11, date: '2026-10-08', time: '23:16', daysAgo: 63, excerpt: '刚结束一次实验。' }]
  };
  c._revisitTab = 'parallel';
  c.renderParallelMoments();
  assert.equal(e('parallelBody').hidden, false);
  assert.match(e('parallelBody').innerHTML, /63 天前的 23:16/);

  // 4) Future letters presets & due banner
  assert.match(c.futurePresetDate('1m'), /^\d{4}-\d{2}-\d{2}$/);
  assert.match(c.futurePresetDate('grad'), /^\d{4}-06-20$/);
  c.state.futureLetters = [{ id: 1, title: '给今天的自己', openDate: '2026-01-01', canOpen: true, openedAt: '', content: '你好' }];
  c.renderFutureLettersUI();
  assert.equal(e('dueLetterBanner').hidden, false);
  assert.match(e('dueLetterText').textContent, /给今天的自己/);

  // 5) Growth renderers: chapters, mind-map SVG, predictions, value-shifts, loops, milestones
  const panel = mkEl();
  const children = [];
  panel.appendChild = ch => children.push(ch);
  const statusEl = mkEl();
  c.state.chapters = [{
    id: 1, title: '初入大学的迷茫', startDate: '2026-09-01', endDate: '2026-09-28',
    summary: '探索期', keyEvents: ['开学'], recurringConfusions: ['方向'], keyPeople: ['导师'],
    representativeIds: [11], shifts: '逐渐明晰', openQuestions: ['时间分配']
  }];
  c.renderChaptersView(panel, statusEl);
  assert.ok(children.some(el => /初入大学的迷茫/.test(el.innerHTML)));

  const mmBox = mkEl();
  const mmDet = mkEl();
  c.renderMindMapSVG(mmBox, {
    root: '自我认知',
    branches: [{ name: '科研发展', topics: [{ name: '研究方向', firstThoughtDate: '2026-10-08', journey: 'a', turningExperience: 'b', tensions: 'c', latestUnderstanding: 'd', refs: [{ id: 11, date: '2026-10-08', quote: '原文' }] }] }]
  }, mmDet);
  assert.match(mmBox.innerHTML, /<svg[\s\S]*研究方向/);

  c.renderPredictionsView(panel, { patternNote: '观察', items: [{ sourceId: 11, sourceDate: '2026-10-08', predictionQuote: '老师不会回', outcomeSummary: '回复了', outcomeRefs: [], review: '保持未知', category: 'unknown' }] });
  c.renderValueShiftsView(panel, [{ topic: '绩点', shiftType: '观点变化', earlier: { id: 11, date: '2026-10-08', quote: 'A' }, later: { id: 12, date: '2026-12-10', quote: 'B' }, contextAnalysis: 'C', alternativeExplanation: 'D' }]);
  c.renderLoopsView(panel, [{ title: '焦虑循环', steps: ['焦虑', '列计划', '透支'], matchedRefs: [{ id: 11, date: '2026-10-08', quote: 'X' }], counterRefs: [], breakoutNote: '最小任务', leveragePoint: '减计划' }]);
  c.renderMilestonesView(panel, [{ id: 12, date: '2026-12-10', title: '第一次主动联系导师', note: '值得看见', quote: '原文' }]);
  assert.ok(children.some(el => /保持未知/.test(el.innerHTML)));
  assert.ok(children.some(el => /另一种可能/.test(el.innerHTML)));
  assert.ok(children.some(el => /焦虑循环/.test(el.innerHTML)));
  assert.ok(children.some(el => /第一次主动联系导师/.test(el.innerHTML)));
});

test('offline storage commits, interrupted sync and logout preserve unsynced originals',async()=>{
  const offlineSrc = fs.readFileSync('static/offline.js', 'utf8');
  const stores = { vault: new Map(), outbox: new Map() };
  function fakeReq(result) {
    const r = { result };
    setImmediate(() => { if (r.onsuccess) r.onsuccess({ target: r }); });
    return r;
  }
  const fakeIDB = {
    open() {
      const dbObj = {
        objectStoreNames: { contains: () => true },
        transaction(name) {
          const map = stores[name];
          const tx = {
            objectStore() {
              return {
                put(val, key) { const k = key !== undefined ? key : val.request_id; map.set(k, val); return fakeReq(k); },
                get(key) { return fakeReq(map.get(key)); },
                getAll() { return fakeReq(Array.from(map.values())); },
                delete(key) { map.delete(key); return fakeReq(true); },
                clear() { map.clear(); return fakeReq(true); }
              };
            }
          };
          setImmediate(() => tx.oncomplete && tx.oncomplete());
          return tx;
        }
      };
      return fakeReq(dbObj);
    }
  };

  const {context:c, element:e} = harness();
  c.indexedDB = fakeIDB;
  vm.runInContext(offlineSrc, c);

  // 1) Save authenticated bootstrap snapshot & boot offline into historical journals
  await c.saveOfflineVault({ entries: [{ id: 101, date: '2026-12-01', polished: '# 离线可读\n历史正文' }] });
  assert.equal(stores.vault.get('bootstrap').entries.length, 1);
  c.state.entries = [];
  c._authenticated = false;
  const booted = await c.tryBootFromOfflineVault();
  assert.equal(booted, true);
  assert.equal(c._offlineMode, true);
  assert.equal(c.state.entries[0].id, 101);
  assert.equal(e('offlineBanner').hidden, false);

  // 2) Queue 2 offline entries with dedup request_id -> render badges -> flush on reconnect
  await c.enqueueOfflineSubmission({ request_id: 'req-1', raw: '离线第一篇', mode: '', date: '2026-12-27' });
  await c.enqueueOfflineSubmission({ request_id: 'req-1', raw: '离线第一篇', mode: '', date: '2026-12-27' }); // dedup
  await c.enqueueOfflineSubmission({ request_id: 'req-2', raw: '离线第二篇', mode: '/快速', date: '2026-12-27' });
  assert.equal(c._offlineOutbox.length, 2);
  assert.match(e('offlineOutboxRecord').innerHTML, /☁ 等待同步/);

  const sentIds = [];
  c.api = async (method, path, body) => {
    if (path === '/api/process') {
      sentIds.push(body.request_id);
      if (body.request_id === 'req-2') throw new Error('暂时超时');
      return { jobId: 'job-ok-1' };
    }
    return [];
  };
  c.pollJob = () => {};
  c.refreshJobs = () => {};
  c.refreshAll = () => {};
  const synced = await c.flushOfflineOutbox(true);
  assert.equal(synced, 1);
  assert.deepEqual(sentIds.sort(), ['req-1', 'req-2']);
  // req-1 removed after sync; req-2 retained as failed with retry badge & intact raw
  assert.equal(c._offlineOutbox.length, 1);
  assert.equal(c._offlineOutbox[0].request_id, 'req-2');
  assert.equal(c._offlineOutbox[0].status, 'failed');
  assert.equal(c._offlineOutbox[0].raw, '离线第二篇');
  assert.match(e('offlineOutboxRecord').innerHTML, /↻ 重新尝试/);

  // 3) Logout purges history only. A previously interrupted POST reuses its original ID.
  await c.updateOfflineOutboxItem('req-2', {status:'processing'});
  await c.showLogin();
  assert.equal(stores.vault.size, 0);
  assert.equal(stores.outbox.size, 1);
  await c.loadOfflineOutbox();
  assert.equal(c._offlineOutbox[0].status,'queued');
  c.api = async (_, path, body) => {
    assert.equal(body.request_id,'req-2');
    assert.equal(body.raw,'离线第二篇');
    return {jobId:'req-2'};
  };
  assert.equal(await c.flushOfflineOutbox(false),1);
  assert.equal(stores.outbox.size,0);
});

test('a failed offline commit keeps text, draft and retry id',async()=>{
  const {context:c,element:e,data}=harness({navigator:{onLine:false}});
  vm.runInContext(fs.readFileSync('static/offline.js','utf8'),c);
  for(const fail of ['unavailable','abort']){
    if(fail==='abort') c.openOfflineDB=async()=>({
      transaction(){
        const tx={objectStore:()=>({put:item=>({result:item.request_id})})};
        setImmediate(()=>tx.onabort());
        return tx;
      }
    });
    e('inRaw').value='断网原文';
    e('btnProcess').onclick();
    await new Promise(resolve=>setTimeout(resolve,15));
    assert.equal(e('inRaw').value,'断网原文');
    assert.equal(data.get('sg_draft'),'断网原文');
    assert.equal(JSON.parse(data.get('sg_submission')).raw,'断网原文');
    assert.match(e('procHint').textContent,/离线保存失败/);
    assert.equal(c._offlineOutbox.length,0);
    assert.equal(e('btnProcess').disabled,false);
  }
});

test('phase 4: appearance settings, scenery favorites, solid mode, motion tiers, scroll retention & card action sheet',()=>{
  const appearanceSrc = fs.readFileSync('static/appearance.js', 'utf8');
  const nativeSrc = fs.readFileSync('static/native.js', 'utf8');
  const {context:c, data, element:e} = harness();
  const rootProps = {};
  const cls = new Set();
  c.document.documentElement = { dataset: {}, style: { setProperty(k, v) { rootProps[k] = v; } } };
  c.document.body.dataset = { pane: 'record' };
  c.document.body.classList = {
    add(k){ cls.add(k); }, remove(k){ cls.delete(k); }, contains(k){ return cls.has(k); },
    toggle(k, f){ if (f === undefined) { if (cls.has(k)) cls.delete(k); else cls.add(k); } else if (f) cls.add(k); else cls.delete(k); }
  };
  c.document.addEventListener = () => {};
  let scrolledTo = null;
  c.window.scrollY = 340;
  c.window.scrollTo = (x, y) => { scrolledTo = [x, y]; };
  vm.runInContext(appearanceSrc, c);
  vm.runInContext(nativeSrc, c);

  // 1) Theme, opacity, blur, font, size, solid color, motion tier persist & apply
  c.saveAppearance({ theme: 'dark', bgMode: 'solid', solidColor: '#141D24', cardOpacity: 72, bgBlur: 6, font: 'sans', fontSize: 18, motion: 'off', privacyBlur: true });
  assert.equal(c.document.documentElement.dataset.theme, 'dark');
  assert.equal(c.document.documentElement.dataset.motion, 'off');
  assert.equal(rootProps['--user-card-alpha'], '0.72');
  assert.equal(rootProps['--user-bg-blur'], '6px');
  assert.equal(cls.has('bg-solid'), true);
  assert.equal(c.prefersReducedMotion(), true);
  assert.equal(JSON.parse(data.get('sg_appearance_v1')).bgBlur, 6);

  // 2) Favorite scenes & filtered pool + daily cadence
  assert.equal(c.toggleFavoriteScene('kanas-lake'), true);
  assert.equal(c.isSceneFavorited('kanas-lake'), true);
  c.saveAppearance({ bgMode: 'favorites', bgCadence: 'daily' });
  const favPool = c.getFilteredSceneryPool(c.SCENERY_LIST);
  assert.deepEqual(Array.from(favPool.map(s => s.file)), ['kanas-lake']);
  assert.equal(c.pickInitialSceneByCadence(favPool).file, 'kanas-lake');

  // 3) Per-tab scroll retention & card action sheet back button dismissal
  c.rememberPaneScroll('log');
  c.window.scrollY = 0;
  c.restorePaneScroll('log');
  assert.deepEqual(scrolledTo, [0, 340]);

  c.state.entries = [{ id: 21, date: '2026-12-20', polished: '# 测试\n内容' }];
  c.openCardActionSheet(21);
  assert.equal(e('cardActionSheet').hidden, false);
  assert.equal(e('cardActionScrim').hidden, false);
  e('cardActionScrim').onclick();
  assert.equal(e('cardActionSheet').hidden, true);
  assert.equal(e('cardActionScrim').hidden, true);
  c.openCardActionSheet(21);
  assert.equal(c.window.__sgHandleBack(), true);
  assert.equal(e('cardActionSheet').hidden, true);

  // 4) Due letter opens straight to letter body (compose collapsed); sealing entry opens compose
  const exploreSrc = fs.readFileSync('static/explore.js', 'utf8');
  vm.runInContext(exploreSrc, c);
  c.state.futureLetters = [{ id: 9, title: '给今天', openDate: '2026-01-01', canOpen: true, openedAt: '2026-12-30', content: '你好' }];
  c.openFutureLettersDialog(9, null);
  assert.equal(e('flComposeFold').open, false);
  c.openFutureLettersDialog(null, c.state.entries[0]);
  assert.equal(e('flComposeFold').open, true);
});

test('growth almanac deck renders instant cached cards, stale badge, and back-button dismissal', async () => {
  const almanacSrc = fs.readFileSync('static/almanac.js', 'utf8');
  const { context: c, element: e } = harness();
  const cls = new Set();
  c.document.body.dataset = { pane: 'profile' };
  c.document.body.classList = {
    add(k) { cls.add(k); }, remove(k) { cls.delete(k); }, contains(k) { return cls.has(k); },
    toggle(k, f) { if (f === undefined) { if (cls.has(k)) cls.delete(k); else cls.add(k); } else if (f) cls.add(k); else cls.delete(k); }
  };
  c.document.addEventListener = () => {};
  c.prefersReducedMotion = () => true;
  vm.runInContext(almanacSrc, c);

  // Pre-generation starter slides include chapters & highlights instantly
  const starter = {
    generated: false, generatedAt: '', headline: '', cards: [], stale: false, newEntriesSince: 2,
    stats: { totalEntries: 2, firstDate: '2026-05-04', latestDate: '2026-07-24', spanDays: 82, topMood: '愉快', moodCounts: { '愉快': 2 } },
    chapterBriefs: [{ id: 1, title: '第一章 找到节奏', startDate: '2026-05-04', endDate: '2026-07-24', summary: '开始坚持慢跑' }],
    recentHighlights: [{ id: 1, entryId: 1, entryDate: '2026-05-04', quote: '沿着河岸慢慢跑了三公里。' }]
  };
  c.state.almanac = starter;
  const starterSlides = c.buildAlmanacSlidesModel(starter);
  assert.deepEqual(Array.from(starterSlides.map(s => s.type)), ['cover', 'chapters', 'highlights', 'closing']);
  c.renderAlmanacEntryPoints();
  assert.match(e('almanacHeroMeta').textContent, /共 2 篇日记/);

  // Persisted generated cards + stale indicator
  const persisted = {
    generated: true, generatedAt: '2026-12-30 10:00:00', headline: '慢慢找到自己的节奏',
    stale: true, newEntriesSince: 3,
    stats: { totalEntries: 12, firstDate: '2026-05-04', latestDate: '2026-12-30', spanDays: 241, topMood: '愉快', moodCounts: { '愉快': 6, '平静': 4 } },
    cards: [
      { kind: 'loop', kicker: '反复出现的循环', title: '先准备再出发', body: '常想买齐装备再开始。', steps: ['想开始', '等准备齐', '拖延'], accent: 'snow', refs: [{ id: 1, date: '2026-05-04', quote: '先买齐装备' }] },
      { kind: 'prediction', kicker: '没发生的担忧', title: '十分钟也能坚持', body: '出门后反而跑得很轻松。', before: '担心坚持不下去', after: '连续出门形成节奏', accent: 'lake', refs: [{ id: 2, date: '2026-06-15', quote: '风很舒服' }] }
    ]
  };
  c.state.almanac = persisted;
  c.renderAlmanacEntryPoints();
  assert.equal(e('almanacHeroTitle').textContent, '慢慢找到自己的节奏');
  assert.match(e('almanacHeroBadge').textContent, /新添 3 篇/);

  c.openAlmanacDeck(0);
  assert.equal(e('almanacDeck').hidden, false);
  assert.equal(cls.has('almanac-open'), true);
  assert.equal(e('almanacCounter').textContent, '1 / 4');
  assert.match(e('almanacTrack').innerHTML, /先准备再出发/);
  assert.match(e('almanacTrack').innerHTML, /当时担忧/);

  c.goAlmanacSlide(1, true);
  assert.equal(e('almanacCounter').textContent, '2 / 4');
  assert.equal(e('almanacDeck').dataset.accent, 'snow');

  // Back button closes Almanac cleanly
  assert.equal(c.window.__sgHandleBack(), true);
  assert.equal(e('almanacDeck').hidden, true);
  assert.equal(cls.has('almanac-open'), false);
});

test('native physics gesture math: rubber band, axis lock, dismiss scale, nav indicator interpolation & guards', () => {
  const gestureSrc = fs.readFileSync('static/gestures.js', 'utf8');
  const { context: c } = harness();
  const cls = new Set();
  c._authenticated = true;
  c.document.body.dataset = { pane: 'record' };
  c.document.body.classList = {
    add(k) { cls.add(k); }, remove(k) { cls.delete(k); }, contains(k) { return cls.has(k); }
  };
  c.document.querySelector = () => null;
  vm.runInContext(gestureSrc, c);

  // Rubber band preserves sign and applies sublinear damping
  const rb1 = c.gestureRubberBand(100, 200);
  const rb2 = c.gestureRubberBand(200, 200);
  assert.ok(rb1 > 0 && rb1 < 40);
  assert.ok(rb2 > rb1 && rb2 < 60);
  assert.ok(c.gestureRubberBand(-100, 200) < 0);

  // Axis lock distinguishes horizontal, vertical, and sub-threshold jitter
  assert.equal(c.gestureLockAxis(5, 3, 10, 1.25), '');
  assert.equal(c.gestureLockAxis(32, 10, 10, 1.25), 'x');
  assert.equal(c.gestureLockAxis(10, 32, 10, 1.25), 'y');

  // Scale-to-dismiss transform clamps scale and computes rounded corners smoothly
  const edgeMid = c.gestureDismissTransform(100, 12, 'edge', 390, 844);
  assert.ok(edgeMid.progress > 0.4 && edgeMid.progress < 0.6);
  assert.ok(edgeMid.scale < 0.95 && edgeMid.scale > 0.84);
  assert.ok(edgeMid.radius > 10);
  const pullMax = c.gestureDismissTransform(0, 500, 'pull', 390, 844);
  assert.equal(pullMax.progress, 1);
  assert.equal(pullMax.scale, 0.84);

  // Nav indicator interpolates smoothly between adjacent buttons
  const mid = c.gestureInterpolateIndicator({ x: 10, w: 60 }, { x: 90, w: 68 }, 0.5);
  assert.equal(mid.x, 50);
  assert.equal(mid.w, 64);

  // Tab swipe guard blocks inside horizontal scrollers, inputs, and overlay modes
  assert.equal(c.gestureTabSwipeAllowed({ closest: () => null }), true);
  assert.equal(c.gestureTabSwipeAllowed({ closest: (sel) => sel.includes('.tl-track') ? {} : null }), false);
  assert.equal(c.gestureTabSwipeAllowed({ closest: (sel) => sel.includes('.mm-viewport') ? {} : null }), false);
  assert.equal(c.gestureTabSwipeAllowed({ closest: (sel) => sel.includes('#calendarCard') ? {} : null }), false);

  // Ask card soft keyboard-up blocks tab swipe
  const askCls = new Set(['keyboard-up']);
  c.$('askCard').classList = { contains: (k) => askCls.has(k) };
  assert.equal(c.gestureTabSwipeAllowed({ closest: () => null }), false);
  askCls.delete('keyboard-up');
  assert.equal(c.gestureTabSwipeAllowed({ closest: () => null }), true);

  // Chat sidebar flag only blocks while actually on chat pane
  c._chatSidebarOpen = true;
  c.document.body.dataset.pane = 'chat';
  assert.equal(c.gestureTabSwipeAllowed({ closest: () => null }), false);
  c.document.body.dataset.pane = 'record';
  assert.equal(c.gestureTabSwipeAllowed({ closest: () => null }), true);
  c._chatSidebarOpen = false;

  cls.add('reading-open');
  assert.equal(c.gestureTabSwipeAllowed({ closest: () => null }), false);
  cls.delete('reading-open');
  cls.add('almanac-open');
  assert.equal(c.gestureTabSwipeAllowed({ closest: () => null }), false);
});

test('gestureClassifyReader handles edge, pull-down, thumb-arc, page turn, and vertical scroll with zero dead zones', () => {
  const gestureSrc = fs.readFileSync('static/gestures.js', 'utf8');
  const { context: c } = harness();
  vm.runInContext(gestureSrc, c);

  // Below 10px hypotenuse stays undecided
  assert.equal(c.gestureClassifyReader(6, 6, 12, 0), '');
  assert.equal(c.gestureClassifyReader(0, 9, 195, 0), '');

  // Left-edge dismiss works right at dx=10 without falling into page turn
  assert.equal(c.gestureClassifyReader(10, 0, 12, 0), 'dismiss-edge');
  assert.equal(c.gestureClassifyReader(15, 10, 28, 120), 'dismiss-edge');

  // Top pull-down works at dy=10, dy=11, and natural thumb-arc diagonals
  assert.equal(c.gestureClassifyReader(0, 10, 195, 0), 'dismiss-pull');
  assert.equal(c.gestureClassifyReader(0, 11, 195, 0), 'dismiss-pull');
  assert.equal(c.gestureClassifyReader(13, 16, 195, 0), 'dismiss-pull');

  // Upward scroll at top or downward scroll away from top yields to native scrolling
  assert.equal(c.gestureClassifyReader(0, -24, 195, 0), 'ignore');
  assert.equal(c.gestureClassifyReader(0, 24, 195, 150), 'ignore');

  // Horizontal page turns outside left edge, or leftward from left edge
  assert.equal(c.gestureClassifyReader(28, 4, 120, 0), 'page');
  assert.equal(c.gestureClassifyReader(-28, 4, 12, 0), 'page');
});

test('almanac preserves ref.kind, clears state on logout during in-flight generate, and persists in offline vault', async () => {
  const almanacSrc = fs.readFileSync('static/almanac.js', 'utf8');
  const offlineSrc = fs.readFileSync('static/offline.js', 'utf8');
  const stores = { vault: new Map(), outbox: new Map() };
  function fakeReq(result) {
    const r = { result };
    setImmediate(() => { if (r.onsuccess) r.onsuccess({ target: r }); });
    return r;
  }
  const fakeIDB = {
    open() {
      return fakeReq({
        objectStoreNames: { contains: () => true },
        transaction(name) {
          const map = stores[name];
          const tx = {
            objectStore() {
              return {
                put(val, key) { const k = key !== undefined ? key : val.request_id; map.set(k, val); return fakeReq(k); },
                get(key) { return fakeReq(map.get(key)); },
                getAll() { return fakeReq(Array.from(map.values())); },
                delete(key) { map.delete(key); return fakeReq(true); },
                clear() { map.clear(); return fakeReq(true); }
              };
            }
          };
          setImmediate(() => tx.oncomplete && tx.oncomplete());
          return tx;
        }
      });
    }
  };

  const { context: c, element: e } = harness();
  c.indexedDB = fakeIDB;
  const bodyCls = new Set();
  c.document.body.dataset = { pane: 'log' };
  c.document.body.classList = {
    add(k) { bodyCls.add(k); }, remove(k) { bodyCls.delete(k); }, contains(k) { return bodyCls.has(k); },
    toggle(k, f) { if (f === undefined) { if (bodyCls.has(k)) bodyCls.delete(k); else bodyCls.add(k); } else if (f) bodyCls.add(k); else bodyCls.delete(k); }
  };
  const toastCls = new Set();
  e('toast').classList = { add(k) { toastCls.add(k); }, remove(k) { toastCls.delete(k); }, contains(k) { return toastCls.has(k); } };
  c.document.addEventListener = () => {};
  c.prefersReducedMotion = () => true;
  vm.runInContext(offlineSrc, c);
  vm.runInContext(almanacSrc, c);

  // 1) ref.kind is rendered into DOM and forwarded to previewJournalSource
  const quoteBtn = { dataset: { almanacRefId: '7', almanacRefDate: '2026-05-04', almanacRefQuote: '原话片段', almanacRefKind: 'raw' } };
  e('almanacTrack').querySelectorAll = (sel) => (sel === '[data-almanac-ref-id]' ? [quoteBtn] : []);
  let previewed = null;
  c.window.previewJournalSource = (eid, pt) => { previewed = { eid, pt }; };
  const almanacData = {
    generated: true, generatedAt: '2026-12-30 10:00:00', headline: '私人标题',
    stale: false, newEntriesSince: 0,
    stats: { totalEntries: 1, firstDate: '2026-05-04', latestDate: '2026-05-04', spanDays: 1, topMood: '平静', moodCounts: { '平静': 1 } },
    cards: [{ kind: 'loop', kicker: '循环', title: '卡标题', body: '正文', accent: 'snow', refs: [{ id: 7, date: '2026-05-04', quote: '原话片段', kind: 'raw' }] }]
  };
  c.state.entries = [{ id: 7, date: '2026-05-04', polished: '# 标题\n正文' }];
  c.state.almanac = almanacData;
  c.openAlmanacDeck(0);
  assert.match(e('almanacTrack').innerHTML, /data-almanac-ref-kind="raw"/);
  quoteBtn.onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(previewed)), {
    eid: 7,
    pt: { date: '2026-05-04', quote: '原话片段', kind: 'raw' }
  });

  // 2) Offline vault saves & patches almanac and restores it on offline boot
  await c.saveOfflineVault({ entries: c.state.entries, almanac: almanacData });
  assert.equal(stores.vault.get('bootstrap').almanac.headline, '私人标题');
  await c.patchOfflineVault({ almanac: Object.assign({}, almanacData, { headline: '更新后的标题' }) });
  c.state.almanac = null;
  c._authenticated = false;
  await c.tryBootFromOfflineVault();
  assert.equal(c.state.almanac.headline, '更新后的标题');

  // 3) Logout during in-flight generate clears state/DOM and suppresses stale settle side effects
  let settleGen;
  c.api = () => new Promise((_, rej) => { settleGen = () => rej(new Error('会话已更换')); });
  const pending = c.triggerAlmanacGenerate();
  assert.equal(c._almanacBusy, true);
  await c.showLogin();
  assert.equal(c._almanacBusy, false);
  assert.equal(c.state.almanac, null);
  assert.equal(e('almanacTrack').innerHTML, '');
  assert.equal(e('almanacBars').innerHTML, '');
  assert.notEqual(e('almanacHeroTitle').textContent, '更新后的标题');
  toastCls.clear();
  settleGen();
  await pending;
  assert.equal(c._almanacBusy, false);
  assert.equal(toastCls.has('show'), false);
});
