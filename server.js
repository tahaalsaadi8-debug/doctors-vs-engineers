// الدكاترة ضد المهندسين — Doctors vs Engineers
// سيرفر Node بدون أي مكتبات خارجية. البيانات بالذاكرة وتتصفر عند إعادة التشغيل.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { CATEGORIES, QUESTIONS, CATEGORIES_EN, QUESTIONS_EN } = require("./data");

const PORT = process.env.PORT || 3000;
const Q_COUNT = 7;
const Q_TIME = Number(process.env.DVE_Q_TIME_MS) || 12000;  // 12 ثانية للسؤال
const REVEAL = Number(process.env.DVE_REVEAL_MS) || 3000;   // عرض الإجابة والشرح
const CYCLE = Q_TIME + REVEAL;
const COUNTDOWN = Number(process.env.DVE_COUNTDOWN_MS) || 3000;
const WAIT_COMPUTER_MS = Number(process.env.DVE_WAIT_MS) || 20000;
const WIN_BONUS = 50;

const TEAMS = {
  doctors:   { id: "doctors",   name: "الدكاترة",   nameEn: "Doctors",   emoji: "🩺", color: "#0e7fb8" },
  engineers: { id: "engineers", name: "المهندسين", nameEn: "Engineers", emoji: "⚙️", color: "#e07a1f" }
};
const langOf = l => l === "en" ? "en" : "ar";
const otherTeam = t => t === "doctors" ? "engineers" : "doctors";
const validTeam = t => t === "doctors" || t === "engineers";

// ---------- الحالة بالذاكرة ----------
const teamStats = {
  doctors:   { points: 0, matches: 0, wins: 0, correct: 0, answered: 0 },
  engineers: { points: 0, matches: 0, wins: 0, correct: 0, answered: 0 }
};
const playerStats = new Map(); // id -> {id,name,team,points,matches,wins,correct,answered}
const queue = [];              // {playerId,name,team,cats,joinedAt,lastSeen}
const matches = new Map();
const waitingMatches = new Map();
const challenges = new Map();
const REACTIONS = ["👏","😂","🔥","😮","😤","🤝","🩺","⚙️"];

const siteStats = { startedAt: Date.now(), visits: 0, uniquePlayers: new Set(),
  liveMatches: 0, computerMatches: 0, lastMatchAt: null };

const presence = new Map();
function touchPresence(id){ if(id) presence.set(id, Date.now()); }
function onlineNow(){ const cut=Date.now()-30000; for(const [id,t] of presence) if(t<cut) presence.delete(id); return presence.size; }

const shuffle = a => { a=[...a]; for(let i=a.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]]; } return a; };
const cleanName = n => String(n||"").replace(/[<>&"']/g,"").trim().slice(0,20);

function pickQuestions(catsA, catsB){
  const cats = [...new Set([...(catsA||[]),...(catsB||[])])].filter(c=>CATEGORIES.includes(c));
  let pool = QUESTIONS.map((q,i)=>i).filter(i=>cats.length?cats.includes(QUESTIONS[i][0]):true);
  if(pool.length < Q_COUNT) pool = QUESTIONS.map((q,i)=>i);
  // توزيع متوازن قدر الإمكان بين الأنواع المختارة
  const byCat = {};
  shuffle(pool).forEach(i=>{ const c=QUESTIONS[i][0]; (byCat[c] = byCat[c]||[]).push(i); });
  const picked = [];
  let round = 0;
  while(picked.length < Q_COUNT){
    let added = false;
    for(const c of Object.keys(byCat)){
      if(byCat[c][round] && picked.length < Q_COUNT){ picked.push(byCat[c][round]); added = true; }
    }
    if(!added) break;
    round++;
  }
  return shuffle(picked).map(i=>{
    const q = QUESTIONS[i], qe = QUESTIONS_EN[i];
    const order = shuffle([2,3,4,5]); // نفس ترتيب الخيارات باللغتين
    return { cat:q[0], catEn:qe[0], text:q[1], textEn:qe[1],
      options:order.map(k=>q[k]), optionsEn:order.map(k=>qe[k]),
      correct:order.indexOf(2), explain:q[6]||"", explainEn:qe[6]||"" };
  });
}

const BOT_NAMES = {
  doctors: ["د. روبوت","السماعة الذكية","دكتور بلا إجازة"],
  engineers: ["م. روبوت","الترس الذكي","مهندس بلا نوم"]
};
const BOT_NAMES_EN = {
  doctors: ["Dr. Robot","Smart Stethoscope","Doctor No-Days-Off"],
  engineers: ["Eng. Robot","Smart Gear","Engineer No-Sleep"]
};

function createMatch(a, b, vsComputer){
  const m = {
    id: crypto.randomUUID(), vsComputer: !!vsComputer,
    startAt: Date.now() + COUNTDOWN,
    questions: pickQuestions(a.cats, b.cats),
    players: [
      { id:a.playerId, name:a.name||(langOf(a.lang)==="en"?"Player":"لاعب"), team:a.team, lang:langOf(a.lang), answers:{}, lastSeen:Date.now(), bot:false },
      { id:b.playerId, name:b.name||(langOf(b.lang)==="en"?"Player":"لاعب"), team:b.team, lang:langOf(b.lang), answers:{}, lastSeen:Date.now(), bot:!!vsComputer }
    ],
    finished:false, cancelled:false, result:null, counted:false, reactions:[], reactSeq:0
  };
  if(vsComputer){
    m.questions.forEach((q,i)=>{
      const correct = Math.random() < 0.6;
      m.players[1].answers[i] = {
        choice: correct ? q.correct : (q.correct + 1 + Math.floor(Math.random()*3)) % 4,
        at: m.startAt + i*CYCLE + 2500 + Math.random()*Math.max(1000, Q_TIME-4500)
      };
    });
  }
  matches.set(m.id, m);
  if(vsComputer) siteStats.computerMatches++; else siteStats.liveMatches++;
  siteStats.lastMatchAt = Date.now();
  return m;
}

function scoreOf(m, pi, upToQ){
  let s = 0;
  for(let i=0;i<upToQ && i<Q_COUNT;i++){
    const ans = m.players[pi].answers[i]; if(!ans) continue;
    const qStart = m.startAt + i*CYCLE;
    if(ans.at > qStart + Q_TIME) continue;
    if(ans.choice === m.questions[i].correct){
      const remain = Math.max(0, Q_TIME - (ans.at - qStart));
      s += 50 + Math.round(50 * remain / Q_TIME); // 50-100 حسب السرعة
    }
  }
  return s;
}

function finishMatch(m, reason, winnerIdx, reasonEn){
  if(m.finished) return;
  m.finished = true; m.finishedAt = Date.now();
  const scores = [scoreOf(m,0,Q_COUNT), scoreOf(m,1,Q_COUNT)];
  let winner = winnerIdx;
  if(winner === undefined) winner = scores[0]===scores[1] ? -1 : (scores[0]>scores[1]?0:1);
  if(winner >= 0) scores[winner] += WIN_BONUS;
  m.result = { scores, winner, reason: reason || "انتهت المباراة", reasonEn: reasonEn || "The match is over" };
  if(m.counted) return;
  m.counted = true;
  m.players.forEach((pl,i)=>{
    if(pl.bot) return; // الكمبيوتر ما يحرّك شد الحبل
    const ts = teamStats[pl.team];
    ts.points += scores[i]; ts.matches++;
    if(winner === i) ts.wins++;
    let correct=0, answered=0;
    for(let qi=0;qi<Q_COUNT;qi++){
      const ans = pl.answers[qi]; if(!ans) continue;
      const dt = ans.at - (m.startAt + qi*CYCLE);
      if(dt<0 || dt>Q_TIME) continue;
      answered++; ts.answered++;
      if(ans.choice === m.questions[qi].correct){ correct++; ts.correct++; }
    }
    let ps = playerStats.get(pl.id);
    if(!ps){ ps = { id:pl.id, name:pl.name, team:pl.team, points:0, matches:0, wins:0, correct:0, answered:0 }; playerStats.set(pl.id, ps); }
    if(pl.name) ps.name = pl.name;
    ps.team = pl.team;
    ps.points += scores[i]; ps.matches++;
    if(winner === i) ps.wins++;
    ps.correct += correct; ps.answered += answered;
  });
}

function matchState(m, playerId, reqLang){
  const me = m.players.findIndex(p=>p.id===playerId);
  if(me < 0) return null;
  const now = Date.now();
  m.players[me].lastSeen = now;
  const elapsed = now - m.startAt;
  const qIndex = elapsed < 0 ? -1 : Math.min(Q_COUNT-1, Math.floor(elapsed/CYCLE));
  const inReveal = elapsed >= 0 && (elapsed % CYCLE) >= Q_TIME;
  const done = elapsed >= Q_COUNT * CYCLE;

  if(!m.finished && !m.vsComputer && elapsed > 0){
    const opp = m.players[1-me];
    if(now - opp.lastSeen > 15000){
      if(qIndex === 0 && !inReveal){
        m.cancelled = true; m.finished = true; m.finishedAt = Date.now();
        m.result = { scores:[0,0], winner:-1, reason:"طلع خصمك من أول سؤال، انلغت المباراة بلا نقاط", reasonEn:"Your opponent left at the first question, match cancelled with no points" };
      } else finishMatch(m, "انسحب خصمك، فزت بالمباراة 🎉", me, "Your opponent quit, you win the match 🎉");
    }
  }
  if(!m.finished && done) finishMatch(m);

  const revealedUpTo = m.finished ? Q_COUNT : (inReveal ? qIndex+1 : Math.max(0,qIndex));
  const view = pi => ({
    name: m.players[pi].name, team: m.players[pi].team, bot: m.players[pi].bot,
    score: scoreOf(m, pi, revealedUpTo),
    progress: Array.from({length:Q_COUNT}, (_,i)=>{
      const ans = m.players[pi].answers[i];
      const answered = ans && ans.at <= now;
      if(i < revealedUpTo) return answered ? (ans.choice===m.questions[i].correct ? "صح" : "خطأ") : "فاضي";
      return answered ? "جاوب" : "ينتظر";
    })
  });
  const cur = qIndex >= 0 ? m.questions[qIndex] : null;
  const en = langOf(reqLang || m.players[me].lang) === "en";
  const qView = q => en
    ? { cat:q.catEn, text:q.textEn, options:q.optionsEn, explain:q.explainEn }
    : { cat:q.cat, text:q.text, options:q.options, explain:q.explain };
  return {
    id:m.id, vsComputer:m.vsComputer, cancelled:m.cancelled, finished:m.finished,
    startInMs: Math.max(0, m.startAt - now),
    qIndex, qCount: Q_COUNT, inReveal,
    qEndsInMs: qIndex>=0 ? Math.max(0, m.startAt + qIndex*CYCLE + Q_TIME - now) : 0,
    qTimeMs: Q_TIME,
    question: cur ? { ...qView(cur),
      correct:(inReveal||m.finished)?cur.correct:null,
      explain:(inReveal||m.finished)?qView(cur).explain:null } : null,
    myChoice: qIndex>=0 && m.players[me].answers[qIndex] ? m.players[me].answers[qIndex].choice : null,
    me: view(me), opp: view(1-me),
    teams: teamsView(en ? "en" : "ar"),
    reactions: m.reactions.slice(-8).map(r=>({ seq:r.seq, emoji:r.emoji, mine:r.from===playerId })),
    result: m.finished ? { ...m.result, reason: en ? (m.result.reasonEn||m.result.reason) : m.result.reason,
      myScore:m.result.scores[me], oppScore:m.result.scores[1-me],
      iWon:m.result.winner===me, draw:m.result.winner===-1,
      myStats: (()=>{ let c=0,a=0,ms=0;
        for(let qi=0;qi<Q_COUNT;qi++){ const ans=m.players[me].answers[qi]; if(!ans)continue;
          const dt=ans.at-(m.startAt+qi*CYCLE); if(dt<0||dt>Q_TIME)continue;
          a++; ms+=dt; if(ans.choice===m.questions[qi].correct)c++; }
        return { correct:c, answered:a, avgSec:a?Math.round(ms/a/100)/10:null }; })(),
      review: m.questions.map((q,i)=>({ ...qView(q), correct:q.correct,
        myChoice:m.players[me].answers[i]?m.players[me].answers[i].choice:null }))
    } : null
  };
}

function teamsView(lang){
  const d = teamStats.doctors, e = teamStats.engineers;
  const total = d.points + e.points;
  const nm = t => langOf(lang)==="en" ? TEAMS[t].nameEn : TEAMS[t].name;
  return {
    doctors:   { ...TEAMS.doctors,   name:nm("doctors"),   ...d, correctPct: d.answered?Math.round(d.correct/d.answered*100):null },
    engineers: { ...TEAMS.engineers, name:nm("engineers"), ...e, correctPct: e.answered?Math.round(e.correct/e.answered*100):null },
    // نسبة شد الحبل لصالح الدكاترة 0..100
    rope: total ? Math.round(d.points/total*100) : 50
  };
}
function leaderboard(){
  return [...playerStats.values()]
    .sort((a,b)=>b.points-a.points || b.wins-a.wins)
    .slice(0,20)
    .map(p=>({ name:p.name, team:p.team, points:p.points, matches:p.matches, wins:p.wins, correctPct: p.answered?Math.round(p.correct/p.answered*100):null }));
}

function tryPair(){
  const now = Date.now();
  for(const [id,m] of matches) if(m.finished && m.finishedAt && now-m.finishedAt > 10*60000) matches.delete(id);
  for(const [code,ch] of challenges) if(now-ch.createdAt > 30*60000) challenges.delete(code);
  for(let i=queue.length-1;i>=0;i--) if(now - queue[i].lastSeen > 15000) queue.splice(i,1);
  let changed = true;
  while(changed && queue.length >= 2){
    changed = false;
    outer:
    for(let i=0;i<queue.length;i++){
      for(let j=i+1;j<queue.length;j++){
        if(queue[i].team !== queue[j].team){
          const a = queue.splice(j,1)[0], b = queue.splice(i,1)[0];
          const m = createMatch(b, a, false);
          waitingMatches.set(b.playerId, m.id); waitingMatches.set(a.playerId, m.id);
          changed = true; break outer;
        }
      }
    }
  }
}

// ---------- الأدمن ----------
function adminOk(url){
  const expected = process.env.ADMIN_KEY || "";
  const given = url.searchParams.get("key") || "";
  if(!expected || !given) return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a,b);
}
function adminStats(){
  tryPair();
  const now = Date.now();
  let running = 0;
  matches.forEach(m=>{ if(!m.finished && now < m.startAt + Q_COUNT*CYCLE + 60000) running++; });
  return {
    visits: siteStats.visits,
    uniquePlayers: siteStats.uniquePlayers.size,
    totalMatches: siteStats.liveMatches + siteStats.computerMatches,
    liveMatches: siteStats.liveMatches,
    computerMatches: siteStats.computerMatches,
    runningMatches: running,
    waitingInQueue: queue.length,
    onlineNow: onlineNow(),
    teams: teamsView(),
    topPlayers: leaderboard().slice(0,5),
    lastMatchAt: siteStats.lastMatchAt ? new Date(siteStats.lastMatchAt).toISOString() : null,
    serverStartedAt: new Date(siteStats.startedAt).toISOString(),
    note: "العدّادات بالذاكرة وتبدأ من صفر عند إعادة تشغيل السيرفر"
  };
}
function adminPage(s){
  const fmt = iso => iso ? new Date(iso).toLocaleString("ar-OM",{timeZone:"Asia/Muscat"}) : "لسا ما فيه";
  const card = (label,value,sub)=>`<div class="card"><div class="num">${value}</div><div class="label">${label}</div>${sub?`<div class="sub">${sub}</div>`:""}</div>`;
  const top = s.topPlayers.map((g,i)=>`<tr><td>${i+1}</td><td>${g.name}</td><td>${TEAMS[g.team].emoji} ${TEAMS[g.team].name}</td><td>${g.points}</td><td>${g.matches}</td><td>${g.wins}</td></tr>`).join("");
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="15">
<title>إحصائيات الدكاترة ضد المهندسين</title>
<link href="https://fonts.googleapis.com/css2?family=Rubik:wght@400;700;900&display=swap" rel="stylesheet">
<style>
body{font-family:Rubik,system-ui,sans-serif;background:#22303c;color:#fff;margin:0;padding:20px}
h1{text-align:center;margin:8px 0 4px}.note{text-align:center;opacity:.85;margin:0 0 20px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;max-width:900px;margin:0 auto}
.card{background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.15);border-radius:16px;padding:18px;text-align:center}
.num{font-size:38px;font-weight:900;line-height:1.1}.label{font-size:16px}.sub{font-size:13px;opacity:.75;margin-top:4px}
table{width:100%;max-width:900px;margin:24px auto 0;border-collapse:collapse;background:rgba(255,255,255,.08);border-radius:16px;overflow:hidden}
th,td{padding:10px;text-align:center}th{background:rgba(255,255,255,.12)}
.foot{text-align:center;opacity:.7;margin-top:18px;font-size:14px}
</style></head><body>
<h1>📊 الدكاترة 🩺 ضد المهندسين ⚙️</h1>
<p class="note">العدّادات تبدأ من صفر عند إعادة تشغيل السيرفر · تتحدث كل 15 ثانية</p>
<div class="grid">
${card("زيارات الموقع", s.visits)}
${card("لاعبين فريدين", s.uniquePlayers)}
${card("كل المباريات", s.totalMatches, `مباشرة ${s.liveMatches} · ضد الكمبيوتر ${s.computerMatches}`)}
${card("نقاط الدكاترة 🩺", s.teams.doctors.points, `فوز ${s.teams.doctors.wins}`)}
${card("نقاط المهندسين ⚙️", s.teams.engineers.points, `فوز ${s.teams.engineers.wins}`)}
${card("المتصلين حالياً", s.onlineNow)}
${card("منتظرين بالطابور", s.waitingInQueue)}
${card("آخر مباراة", fmt(s.lastMatchAt))}
</div>
<table><tr><th>#</th><th>اللاعب</th><th>الفريق</th><th>النقاط</th><th>مباريات</th><th>فوز</th></tr>${top}</table>
<p class="foot">السيرفر شغال من: ${fmt(s.serverStartedAt)} (توقيت مسقط)</p>
</body></html>`;
}

// ---------- HTTP ----------
function send(res, code, obj){
  res.writeHead(code, { "Content-Type":"application/json; charset=utf-8", "Cache-Control":"no-store" });
  res.end(JSON.stringify(obj));
}
function readBody(req){
  return new Promise(resolve=>{
    let d="", done=false; const finish=v=>{ if(!done){ done=true; resolve(v); } };
    req.on("data",c=>{ d+=c; if(d.length>1e5){ finish({}); req.destroy(); } });
    req.on("close",()=>finish({}));
    req.on("end",()=>{ try{ finish(JSON.parse(d||"{}")); }catch{ finish({}); } });
  });
}

const indexHtml = fs.readFileSync(path.join(__dirname,"public","index.html"),"utf8");
const ogImage = fs.readFileSync(path.join(__dirname,"public","og.jpg"));

const server = http.createServer(async (req,res)=>{
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try{
    if(p==="/" || p==="/index.html"){
      siteStats.visits++;
      res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});
      return res.end(indexHtml);
    }
    if(p==="/og.jpg"){
      res.writeHead(200,{"Content-Type":"image/jpeg","Cache-Control":"public, max-age=86400"});
      return res.end(ogImage);
    }
    if(p==="/admin"){
      if(!adminOk(url)){ res.writeHead(404,{"Content-Type":"text/plain; charset=utf-8"}); return res.end("مو موجود"); }
      res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"});
      return res.end(adminPage(adminStats()));
    }
    if(p==="/api/admin/stats"){
      if(!adminOk(url)) return send(res,404,{error:"مو موجود"});
      return send(res,200,adminStats());
    }
    if(p==="/api/presence" && req.method==="POST"){
      const b = await readBody(req);
      touchPresence(b.playerId);
      if(b.playerId) siteStats.uniquePlayers.add(b.playerId);
      return send(res,200,{ online: onlineNow() });
    }
    if(p==="/api/state"){
      return send(res,200,{
        categories: CATEGORIES,
        categoriesEn: CATEGORIES_EN,
        teams: teamsView(url.searchParams.get("lang")),
        leaderboard: leaderboard(),
        waiting: queue.length,
        online: onlineNow(),
        questionCount: QUESTIONS.length
      });
    }
    if(p==="/api/join" && req.method==="POST"){
      const b = await readBody(req);
      if(!b.playerId || !validTeam(b.team)) return send(res,400,{error:"اختر فريقك أول"});
      siteStats.uniquePlayers.add(b.playerId);
      touchPresence(b.playerId);
      waitingMatches.delete(b.playerId); // مباراة قديمة لا ترجع
      const entry = queue.find(q=>q.playerId===b.playerId);
      if(entry){ entry.lastSeen = Date.now(); entry.team = b.team; entry.name = cleanName(b.name); entry.cats = b.cats||[]; entry.lang = langOf(b.lang); }
      else queue.push({ playerId:b.playerId, name:cleanName(b.name), team:b.team, cats:b.cats||[], lang:langOf(b.lang), joinedAt:Date.now(), lastSeen:Date.now() });
      tryPair();
      return send(res,200,{ ok:true, matchId: waitingMatches.get(b.playerId)||null, waiting: queue.length });
    }
    if(p==="/api/queue"){
      const pid = url.searchParams.get("playerId")||"";
      const entry = queue.find(q=>q.playerId===pid);
      if(entry) entry.lastSeen = Date.now();
      tryPair();
      let qMatch = waitingMatches.get(pid)||null;
      if(qMatch){ const mm = matches.get(qMatch); if(!mm || mm.finished){ waitingMatches.delete(pid); qMatch = null; } }
      return send(res,200,{
        matchId: qMatch,
        inQueue: !!entry,
        waiting: queue.length,
        waitedSec: entry ? Math.floor((Date.now()-entry.joinedAt)/1000) : 0,
        canComputer: entry ? Date.now()-entry.joinedAt >= WAIT_COMPUTER_MS : false
      });
    }
    if(p==="/api/cancel" && req.method==="POST"){
      const b = await readBody(req);
      const i = queue.findIndex(q=>q.playerId===b.playerId);
      if(i>=0) queue.splice(i,1);
      return send(res,200,{ok:true});
    }
    if(p==="/api/computer" && req.method==="POST"){
      const b = await readBody(req);
      if(!b.playerId || !validTeam(b.team)) return send(res,400,{error:"اختر فريقك أول"});
      siteStats.uniquePlayers.add(b.playerId);
      const i = queue.findIndex(q=>q.playerId===b.playerId);
      if(i>=0) queue.splice(i,1);
      const botTeam = otherTeam(b.team);
      const names = langOf(b.lang)==="en" ? BOT_NAMES_EN[botTeam] : BOT_NAMES[botTeam];
      const botName = names[Math.floor(Math.random()*names.length)];
      const m = createMatch(
        { playerId:b.playerId, name:cleanName(b.name), team:b.team, cats:b.cats||[], lang:langOf(b.lang) },
        { playerId:"bot-"+crypto.randomUUID(), name:botName, team:botTeam, cats:[], lang:langOf(b.lang) }, true);
      waitingMatches.set(b.playerId, m.id);
      return send(res,200,{ ok:true, matchId:m.id });
    }
    if(p==="/api/challenge" && req.method==="POST"){
      const b = await readBody(req);
      if(!b.playerId || !validTeam(b.team)) return send(res,400,{error:"اختر فريقك أول"});
      siteStats.uniquePlayers.add(b.playerId);
      let code; do{ code = crypto.randomBytes(3).toString("hex").toUpperCase(); }while(challenges.has(code));
      challenges.set(code,{ code,
        host:{ playerId:b.playerId, name:cleanName(b.name), team:b.team, cats:b.cats||[], lang:langOf(b.lang) },
        createdAt:Date.now(), lastSeen:Date.now(), matchId:null });
      return send(res,200,{ ok:true, code, path:"/?challenge="+code });
    }
    if(p==="/api/challenge" && req.method==="GET"){
      const code = (url.searchParams.get("code")||"").toUpperCase();
      const pid = url.searchParams.get("playerId")||"";
      const ch = challenges.get(code);
      if(!ch || Date.now()-ch.createdAt > 30*60000) return send(res,404,{error:"رابط التحدي انتهى أو مو موجود"});
      if(pid === ch.host.playerId) ch.lastSeen = Date.now();
      return send(res,200,{ code, hostTeam:ch.host.team, hostName:ch.host.name, matchId:ch.matchId,
        hostOnline: Date.now()-ch.lastSeen < 20000, mine: pid===ch.host.playerId });
    }
    if(p==="/api/challenge/join" && req.method==="POST"){
      const b = await readBody(req);
      const ch = challenges.get((b.code||"").toUpperCase());
      if(!ch || Date.now()-ch.createdAt > 30*60000) return send(res,404,{error:"رابط التحدي انتهى أو مو موجود"});
      if(ch.matchId) return send(res,409,{error:"التحدي بدأ خلاص"});
      if(!b.playerId || !validTeam(b.team)) return send(res,400,{error:"اختر فريقك أول"});
      if(b.playerId === ch.host.playerId) return send(res,400,{error:"هذا تحديك أنت، ارسله لصديقك"});
      if(b.team === ch.host.team) return send(res,400,{error:"صديقك من نفس فريقك! لازم تلعب ضده بالفريق الثاني"});
      if(Date.now()-ch.lastSeen > 5*60000) return send(res,410,{error:"صاحب التحدي طلع، اطلب منه رابط جديد"});
      const m = createMatch(ch.host, { playerId:b.playerId, name:cleanName(b.name), team:b.team, cats:b.cats||[], lang:langOf(b.lang) }, false);
      ch.matchId = m.id;
      waitingMatches.set(ch.host.playerId, m.id); waitingMatches.set(b.playerId, m.id);
      return send(res,200,{ ok:true, matchId:m.id });
    }
    if(p==="/api/challenge/cancel" && req.method==="POST"){
      const b = await readBody(req);
      const ch = challenges.get((b.code||"").toUpperCase());
      if(ch && ch.host.playerId===b.playerId && !ch.matchId) challenges.delete(ch.code);
      return send(res,200,{ok:true});
    }
    if(p==="/api/react" && req.method==="POST"){
      const b = await readBody(req);
      const m = matches.get(b.matchId);
      if(!m) return send(res,404,{error:"ما لقينا المباراة"});
      if(!m.players.find(x=>x.id===b.playerId)) return send(res,403,{error:"مو لاعب بهالمباراة"});
      if(!REACTIONS.includes(b.emoji)) return send(res,400,{error:"تفاعل غير معروف"});
      m.reactions.push({ seq:++m.reactSeq, from:b.playerId, emoji:b.emoji, at:Date.now() });
      if(m.reactions.length>30) m.reactions.splice(0,m.reactions.length-30);
      return send(res,200,{ ok:true, seq:m.reactSeq });
    }
    if(p==="/api/answer" && req.method==="POST"){
      const b = await readBody(req);
      const m = matches.get(b.matchId);
      if(!m || m.finished) return send(res,400,{error:"المباراة خلصت"});
      const me = m.players.find(x=>x.id===b.playerId);
      if(!me) return send(res,403,{error:"مو لاعب بهالمباراة"});
      const now = Date.now();
      const qIndex = Math.floor((now - m.startAt)/CYCLE);
      if(qIndex<0 || qIndex>=Q_COUNT || (now-m.startAt)%CYCLE >= Q_TIME)
        return send(res,400,{error:"انتهى وقت السؤال"});
      if(me.answers[qIndex]) return send(res,200,{ok:true, already:true});
      const choice = Number(b.choice);
      if(!(choice>=0 && choice<4)) return send(res,400,{error:"اختيار غير صحيح"});
      me.answers[qIndex] = { choice, at: now };
      me.lastSeen = now;
      return send(res,200,{ok:true});
    }
    if(p.startsWith("/api/match/")){
      const m = matches.get(p.slice("/api/match/".length));
      if(!m) return send(res,404,{error:"ما لقينا المباراة"});
      const st = matchState(m, url.searchParams.get("playerId")||"", url.searchParams.get("lang"));
      if(!st) return send(res,403,{error:"مو لاعب بهالمباراة"});
      return send(res,200,st);
    }
    res.writeHead(404); res.end("مو موجود");
  }catch(e){
    console.error(e);
    send(res,500,{error:"صار خطأ بالسيرفر"});
  }
});

server.listen(PORT, ()=>console.log("الدكاترة ضد المهندسين شغال على المنفذ " + PORT));
