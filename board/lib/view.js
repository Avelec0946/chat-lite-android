var KEY='board-lastseen';
var lastSeen=0;
try{lastSeen=parseInt(localStorage.getItem(KEY)||'0',10)||0;}catch(e){}
var changed=0;
document.querySelectorAll('details.item').forEach(function(el){
  var at=el.getAttribute('data-at')||'';
  var t=Date.parse(at)||0;
  if(lastSeen && t>lastSeen){ el.style.borderLeft='3px solid #B45309'; changed++; }
});
try{localStorage.setItem(KEY,String(Date.now()));}catch(e){}
var q=document.getElementById('q');
var kind='all';
var chg=document.getElementById('chg');
function apply(){
  var kw=(q&&q.value||'').trim().toLowerCase();
  var n=0;
  document.querySelectorAll('details.item').forEach(function(el){
    var okK=(kind==='all')||(el.getAttribute('data-kind')===kind);
    var okQ=!kw||(el.getAttribute('data-text')||'').indexOf(kw)>=0;
    var show=okK&&okQ;
    el.style.display=show?'':'none';
    if(show) n++;
  });
  if(chg){
    var head=lastSeen?(changed?('上次访问后有 '+changed+' 项变化'):'上次访问后无变化'):'';
    chg.textContent=(head?head+' · ':'')+'显示 '+n+' 项';
  }
}
if(q) q.addEventListener('input',apply);
var fb=document.getElementById('filter');
if(fb) fb.addEventListener('click',function(e){
  var b=e.target.closest('button'); if(!b) return;
  kind=b.getAttribute('data-k');
  this.querySelectorAll('button').forEach(function(x){x.classList.toggle('on',x===b);});
  apply();
});
apply();
