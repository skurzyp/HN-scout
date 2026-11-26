// PROTOTYPE, throwaway. Generate label.html: a blind labelling page (no model scores shown).
import { writeFileSync } from "node:fs";
import { readJson, type Story } from "./lib";

const stories = readJson<Story[]>("stories.json");
const days = [...new Set(stories.map((s) => s.day))];
const data = days.map((day) => ({
  day,
  stories: stories
    .filter((s) => s.day === day)
    .sort((a, b) => b.points - a.points)
    .map((s) => ({ id: s.id, t: s.title, d: s.domain, p: s.points, k: s.kind })),
}));

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Label HN week</title>
<style>
:root{--bg:#fafaf9;--fg:#1c1917;--muted:#78716c;--line:#e7e5e4;--hit:#fef3c7;--acc:#b45309}
@media (prefers-color-scheme:dark){:root{--bg:#1c1917;--fg:#f5f5f4;--muted:#a8a29e;--line:#292524;--hit:#422006;--acc:#f59e0b}}
body{background:var(--bg);color:var(--fg);font:15px/1.4 system-ui,sans-serif;margin:0 auto;max-width:860px;padding:0 16px 120px}
header{position:sticky;top:0;background:var(--bg);border-bottom:1px solid var(--line);padding:12px 0;z-index:1}
h1{font-size:18px;margin:0 0 4px}p{margin:4px 0;color:var(--muted)}
h2{font-size:15px;margin:28px 0 6px;color:var(--acc)}
label{display:flex;gap:10px;padding:6px 8px;border-radius:6px;cursor:pointer;align-items:baseline}
label:hover{background:var(--line)}label.on{background:var(--hit)}
.m{color:var(--muted);font-size:12px;white-space:nowrap}
button{font:inherit;padding:6px 12px;border-radius:6px;border:1px solid var(--line);background:var(--fg);color:var(--bg);cursor:pointer}
textarea{width:100%;height:80px;margin-top:8px;font:12px monospace;background:var(--bg);color:var(--fg);display:none}
</style></head><body>
<header>
<h1>PROTOTYPE · label one week of HN (#6)</h1>
<p>Tick every Story you'd be glad to see in your Digest: one you'd act on, try or learn from. Judge by your real interests, not only the public repos. Leave the rest.</p>
<p><b id="n">0</b> ticked · <button id="ex">Export labels.json</button> <span class="m">saved in this browser as you go</span></p>
<textarea id="out" readonly></textarea>
</header>
<main id="list"></main>
<script>
const DATA=${JSON.stringify(data)};
const KEY="hn-scout-labels-v1";
let on=new Set();try{on=new Set(JSON.parse(localStorage.getItem(KEY)||"[]"))}catch(e){}
const save=()=>{try{localStorage.setItem(KEY,JSON.stringify([...on]))}catch(e){};document.getElementById("n").textContent=on.size};
const list=document.getElementById("list");
for(const g of DATA){
  const h=document.createElement("h2");h.textContent=g.day+" · "+g.stories.length+" stories";list.append(h);
  for(const s of g.stories){
    const l=document.createElement("label");const c=document.createElement("input");c.type="checkbox";c.checked=on.has(s.id);
    if(c.checked)l.classList.add("on");
    c.onchange=()=>{c.checked?on.add(s.id):on.delete(s.id);l.classList.toggle("on",c.checked);save()};
    const t=document.createElement("span");t.textContent=s.t;
    const m=document.createElement("span");m.className="m";m.textContent=s.d+" · "+s.p+" pts";
    l.append(c,t,m);list.append(l);
  }
}
save();
document.getElementById("ex").onclick=()=>{
  const json=JSON.stringify({labelled:DATA.flatMap(g=>g.stories.map(s=>s.id)),wanted:[...on]});
  const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([json],{type:"application/json"}));a.download="labels.json";a.click();
  const o=document.getElementById("out");o.style.display="block";o.value=json;
};
</script></body></html>`;
writeFileSync("label.html", html);
console.log(`label.html written: ${stories.length} stories over ${days.length} days`);
