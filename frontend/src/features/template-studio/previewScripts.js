// Scripts the studio puts into the previewed page. They are text that runs INSIDE the page, so they are written with String.raw: in an
// ordinary template literal "\s" silently becomes "s", and a whitespace regex such as /\s+/g then turned every "s" of the clicked text into
// a space ("purpose" -> "purpo e").
// Lets the page take theme CSS from the studio while the theme panel is open (the same listener the template preview uses).
export const THEME_LISTENER = String.raw`<style id="veave-theme"></style><script>window.addEventListener('message',function(e){var d=e.data;if(d&&d.type==='veave-theme'){document.getElementById('veave-theme').textContent=d.css||'';}});</script>`;

// Click-to-edit text inside the page. A click on text selects it and tells the studio; the studio sends new text back as it is typed.
export const TEXT_EDIT_SCRIPT = String.raw`<script>(function(){
var on=false,base=false,lf=false,barLive=false,barEl=null,liftSec=null,sel=null,hov=null,map={},n=0;
var st=document.createElement('style');st.textContent='[data-studio-hover]{outline:1px dashed #5E7B5F!important;outline-offset:2px;cursor:text!important}[data-studio-live]{outline:1px dashed rgba(94,123,95,.7);outline-offset:2px;cursor:text}[data-studio-sel]{outline:2px solid #5E7B5F!important;outline-offset:2px;background-color:rgba(94,123,95,.08)}';document.head.appendChild(st);
var st2=document.createElement('style');st2.textContent='[data-studio-soft]{opacity:.2!important;filter:blur(12px) grayscale(.6) brightness(.4)!important;transition:opacity .25s ease,filter .25s ease}';document.head.appendChild(st2);
function blk(){return window.__studioBlocks||{all:function(){return document.querySelectorAll('section');},of:function(n){return n&&n.closest?n.closest('section'):null;}};}
function soft(el){clearSoft();if(!el)return;var s=blk().of(el);if(!s)return;var all=blk().all();for(var i=0;i<all.length;i++){var o=all[i];if(o!==s&&!o.contains(s)&&!s.contains(o))o.setAttribute('data-studio-soft','');}}
function clearSoft(){var d=document.querySelectorAll('[data-studio-soft]');for(var i=0;i<d.length;i++)d[i].removeAttribute('data-studio-soft');}
function own(el){var t='';for(var c=el.firstChild;c;c=c.nextSibling){if(c.nodeType===3)t+=c.nodeValue;}return t;}
function norm(t){return t.replace(/\s+/g,' ').trim();}
function skip(el){return !el||/^(SCRIPT|STYLE|SVG|PATH|INPUT|TEXTAREA|SELECT|OPTION|HTML|BODY)$/i.test(el.tagName)||el.id==='root';}
function at(x,y,target){var node=null;try{if(document.caretRangeFromPoint){var r=document.caretRangeFromPoint(x,y);node=r&&r.startContainer;}else if(document.caretPositionFromPoint){var p=document.caretPositionFromPoint(x,y);node=p&&p.offsetNode;}}catch(e){}
if(node&&node.nodeType===3&&norm(node.nodeValue)){var rg=document.createRange();rg.selectNodeContents(node);var b=rg.getBoundingClientRect();if(x>=b.left-4&&x<=b.right+4&&y>=b.top-4&&y<=b.bottom+4){var el=node.parentNode;if(!skip(el)&&norm(own(el)))return el;}}
if(target&&target.nodeType===1&&!skip(target)&&norm(own(target)))return target;return null;}
function ed(el,x,y){if(!el)return;if(el.children.length){return;}
try{el.setAttribute('contenteditable','plaintext-only');if(el.contentEditable!=='plaintext-only')el.setAttribute('contenteditable','true');}catch(q){el.setAttribute('contenteditable','true');}
el.setAttribute('spellcheck','true');try{el.focus({preventScroll:true});}catch(q){el.focus();}
try{var r=document.caretRangeFromPoint?document.caretRangeFromPoint(x,y):null;if(r&&el.contains(r.startContainer)){var s=window.getSelection();s.removeAllRanges();s.addRange(r);}}catch(q){}}
function unedit(el){if(!el||el.hasAttribute('data-studio-live'))return;if(el.hasAttribute('contenteditable')){el.removeAttribute('contenteditable');el.removeAttribute('spellcheck');if(document.activeElement===el)el.blur();}}
document.addEventListener('input',function(e){if(!on||!sel||e.target!==sel)return;window.parent.postMessage({type:'studio-text-typed',id:sel.__sid,text:norm(own(sel))},'*');},true);
document.addEventListener('keydown',function(e){if(!sel||!sel.isContentEditable||e.target!==sel)return;if(e.key==='Enter'){e.preventDefault();}if(e.key==='Escape'){var o=sel;unedit(o);o.removeAttribute('data-studio-sel');sel=null;window.parent.postMessage({type:'studio-text-deselected'},'*');}},true);
var LIVE='select,input,textarea';
var LIVE_BASE='select,input,textarea';
function isLive(node){if(!node||!node.closest)return false;var hit=node.closest(lf&&!barLive?LIVE:LIVE_BASE);if(!hit)return false;if(hit.tagName==='A'||hit.closest('a'))return false;return true;}
window.__veaveTextEditHandles=function(target){if(!on)return false;if(target&&target.closest&&target.closest('#studio-pen,#studio-chrome-pen,[data-studio-img-ui],[data-veave-audio]'))return false;return !isLive(target);};
function liveOn(sec,bar){lf=true;barLive=!!bar;on=true;var all=sec.querySelectorAll('*');for(var i=0;i<all.length;i++){var el=all[i];if(skip(el)||el.children.length||!norm(own(el))||(!bar&&isLive(el))||el.closest('#studio-pen')||el.closest('#studio-chrome-pen'))continue;try{el.setAttribute('contenteditable','plaintext-only');if(el.contentEditable!=='plaintext-only')el.setAttribute('contenteditable','true');}catch(q){el.setAttribute('contenteditable','true');}el.setAttribute('data-studio-live','');if(!el.__sid){el.__sid='s'+(++n);map[el.__sid]=el;}}}
function liveOff(){lf=false;barLive=false;barEl=null;liftSec=null;on=base;var l=document.querySelectorAll('[data-studio-live]');for(var i=0;i<l.length;i++){l[i].removeAttribute('data-studio-live');l[i].removeAttribute('contenteditable');l[i].removeAttribute('spellcheck');}if(!on&&hov){hov.removeAttribute('data-studio-hover');hov=null;}if(!base&&sel){unedit(sel);sel.removeAttribute('data-studio-sel');sel=null;clearSoft();window.parent.postMessage({type:'studio-text-deselected'},'*');}}
window.addEventListener('studio-lift',function(e){var s=e.detail&&e.detail.section;if(s){if(barLive)liveOff();liftSec=s;liveOn(s);}});
window.addEventListener('studio-unlift',liveOff);
function mark(el,attr,val){if(el)el.removeAttribute(attr);if(val)val.setAttribute(attr,'');}
function loc(el){try{var id=window.__veaveIdentity;return id&&id.locate?id.locate(el):null;}catch(x){return null;}}
document.addEventListener('pointerdown',function(e){if(e.target&&e.target.closest&&e.target.closest('#studio-pen,#studio-chrome-pen,[data-studio-img-ui],[data-veave-audio]'))return;window.parent.postMessage({type:'studio-preview-touch'},'*');},true);
document.addEventListener('mousemove',function(e){if(!on)return;var blocked=isLive(e.target)||(e.target&&e.target.closest&&e.target.closest('#studio-pen,#studio-chrome-pen,[data-studio-img-ui],[data-veave-audio]'))||(lf&&!barLive&&liftSec&&!liftSec.contains(e.target));var el=blocked?null:at(e.clientX,e.clientY,e.target);if(el===hov)return;if(hov)hov.removeAttribute('data-studio-hover');hov=el;if(el&&el!==sel)el.setAttribute('data-studio-hover','');},true);
function pick(el,x,y){if(sel){unedit(sel);sel.removeAttribute('data-studio-sel');}sel=el;el.removeAttribute('data-studio-hover');el.setAttribute('data-studio-sel','');
soft(el);if(!el.__sid){el.__sid='s'+(++n);map[el.__sid]=el;}
window.parent.postMessage({type:'studio-text-selected',id:el.__sid,text:norm(own(el)),tag:el.tagName.toLowerCase(),source:loc(el),href:(function(){var a=el.closest('a[href]');return a?a.getAttribute('href')||'':'';})(),isLink:Boolean(el.closest('a'))},'*');ed(el,x,y);}
function groupOf(el){if(el.closest('nav,[role="navigation"]'))return 'Navigation';if(el.closest('header,[role="banner"]'))return 'Header';if(el.closest('footer,[role="contentinfo"]'))return 'Footer';return 'Page';}
function listTexts(root){var out=[];var all=(root||document.body).querySelectorAll('*');for(var i=0;i<all.length&&out.length<400;i++){var el=all[i];if(skip(el)||el.closest('#studio-pen')||el.closest('[data-studio-img-ui]'))continue;var t=norm(own(el));if(!t||t.length<1)continue;var shown=!(el.offsetParent===null&&getComputedStyle(el).position!=='fixed');if(!el.__sid){el.__sid='s'+(++n);map[el.__sid]=el;}out.push({id:el.__sid,text:t.slice(0,160),tag:el.tagName.toLowerCase(),group:groupOf(el),hidden:!shown,source:loc(el),href:(function(){var a=el.closest('a[href]');return a?a.getAttribute('href')||'':'';})(),isLink:Boolean(el.closest('a'))});}return out;}
document.addEventListener('click',function(e){if(!on)return;if(e.ctrlKey||e.metaKey)return;if(e.target&&e.target.closest&&e.target.closest('#studio-pen,#studio-chrome-pen,[data-studio-img-ui],[data-veave-audio]'))return;if(lf&&!barLive&&liftSec&&!liftSec.contains(e.target)){if(e.target&&e.target.closest&&e.target.closest('a,button'))e.preventDefault();return;}if(isLive(e.target))return;var el=at(e.clientX,e.clientY,e.target);var anchor=e.target&&e.target.closest?e.target.closest('a'):null;var ctrl=anchor||(e.target&&e.target.closest?e.target.closest('button,[role="button"]'):null);if(!el&&ctrl){if(norm(own(ctrl))){el=ctrl;}else{var kids=ctrl.querySelectorAll('*'),found=[];for(var k=0;k<kids.length;k++){if(!skip(kids[k])&&norm(own(kids[k])))found.push(kids[k]);}if(found.length===1)el=found[0];}}if(!el){if(ctrl){e.preventDefault();e.stopImmediatePropagation();}if(sel){unedit(sel);sel.removeAttribute('data-studio-sel');sel=null;window.parent.postMessage({type:'studio-text-deselected'},'*');}var here=blk().of(e.target);if(here)soft(here);else clearSoft();return;}if(el===sel&&el.isContentEditable){if(ctrl){e.preventDefault();e.stopImmediatePropagation();}return;}e.preventDefault();e.stopImmediatePropagation();pick(el,e.clientX,e.clientY);},true);
document.addEventListener('click',function(e){if(e.defaultPrevented||(on&&!e.ctrlKey&&!e.metaKey))return;var a=e.target&&e.target.closest&&e.target.closest('a[href]');if(!a)return;var h=a.getAttribute('href')||'';if(!/^https?:\/\//i.test(h))return;e.preventDefault();e.stopPropagation();try{window.parent.postMessage({type:'studio-open-external',url:h},'*');}catch(x){}},true);
document.addEventListener('selectionchange',function(){if(!on||!sel)return;var s=window.getSelection();var t='';if(s&&s.rangeCount&&!s.isCollapsed&&sel.contains(s.anchorNode)&&sel.contains(s.focusNode))t=norm(s.toString());window.parent.postMessage({type:'studio-text-part',id:sel.__sid,part:t},'*');});

window.addEventListener('message',function(e){var d=e.data;if(!d)return;
if(d.type==='studio-text-mode'){base=!!d.enabled;on=base||lf;if(!on){clearSoft();unedit(sel);if(sel)sel.removeAttribute('data-studio-sel');if(hov)hov.removeAttribute('data-studio-hover');sel=hov=null;}}
if(d.type==='studio-clear-effects'){clearSoft();}
if(d.type==='studio-list-texts'){window.parent.postMessage({type:'studio-text-list',items:listTexts()},'*');}
if(d.type==='studio-pick-text'){var pe=map[d.id];if(!pe||!document.contains(pe))return;on=true;try{pe.scrollIntoView({block:'center',behavior:'smooth'});}catch(q){}pick(pe,-1,-1);}
if(d.type==='studio-text-clear'){clearSoft();unedit(sel);if(sel)sel.removeAttribute('data-studio-sel');sel=null;}
if(d.type==='studio-text-set'){var el=map[d.id];if(!el)return;var nodes=[];for(var c=el.firstChild;c;c=c.nextSibling){if(c.nodeType===3)nodes.push(c);}
if(!nodes.length&&d.text&&el.children.length===1&&el.firstElementChild&&el.firstElementChild.tagName==='BR'){el.removeChild(el.firstElementChild);}
var first=null;for(var i=0;i<nodes.length;i++){if(nodes[i].nodeValue.trim()){first=nodes[i];break;}}var hadText=Boolean(first);if(!first){first=nodes[0]||document.createTextNode('');if(!nodes.length)el.insertBefore(first,el.firstChild);}
var all=hadText?nodes.map(function(x){return x.nodeValue;}).join(''):'';var lead=(all.match(/^\s*/)||[''])[0],trail=(all.match(/\s*$/)||[''])[0];
nodes.forEach(function(x){if(x!==first)x.nodeValue='';});first.nodeValue=lead+d.text+trail;}
});
})();</script>`;

// When sections are ticked in the Content column, every other section of the page is dimmed so the chosen ones stand out.
export const FOCUS_SCRIPT = String.raw`<script>(function(){
var st=document.createElement('style');st.textContent='[data-studio-dim]{opacity:.3!important;filter:brightness(.15) grayscale(.5)!important;transition:opacity .25s ease,filter .25s ease}[data-studio-focus]{transition:opacity .25s ease}[data-studio-busy]{filter:blur(7px)!important;opacity:.55!important;pointer-events:none!important;user-select:none!important;transition:opacity .25s ease,filter .25s ease}';document.head.appendChild(st);
var current=[];
var busy=[];
var lastY=0,sT=null;window.addEventListener('scroll',function(){lastY=window.scrollY;clearTimeout(sT);sT=setTimeout(function(){window.parent.postMessage({type:'studio-scroll',y:lastY},'*');},120);},{passive:true});
function norm(s){return String(s||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();}
function blk(){return window.__studioBlocks||{all:function(){return document.querySelectorAll('section');},of:function(n){return n&&n.closest?n.closest('section'):null;}};}
document.addEventListener('click',function(e){var a=e.target&&e.target.closest&&e.target.closest('a[href*="#"]');if(!a)return;var h=a.getAttribute('href')||'';var i=h.indexOf('#');var id=i>=0?decodeURIComponent(h.slice(i+1)):'';if(!id)return;var el=document.getElementById(id);window.parent.postMessage({type:'studio-nav-section',domId:id,name:a.textContent||'',label:el&&el.id?el.id:''},'*');},true);
function sectionOf(el){return blk().of(el)||el;}
function find(item){if(item&&item.chrome&&window.__studioChrome)return window.__studioChrome.find(item.chrome,item.file);var el=null;
if(item.domId)el=document.getElementById(item.domId);
if(!el&&item.name){var lbl0=norm(item.name);var c0=document.querySelectorAll('h1,h2,h3,h4,section,[id],[aria-label]');
for(var i0=0;i0<c0.length&&!el;i0++){var n0=norm(/^H[1-4]$/.test(c0[i0].tagName)?c0[i0].textContent:(c0[i0].getAttribute('aria-label')||c0[i0].id));if(n0&&n0===lbl0)el=c0[i0];}}
if(!el&&typeof item.index==='number'&&item.index>=0){var bl=blk().all();if(bl.length&&bl.length===item.total)el=bl[item.index];}
if(!el&&item.name){var lbl=norm(item.name);var c=document.querySelectorAll('h1,h2,h3,h4,section,[id],[aria-label]');
for(var pass=1;pass<2&&!el;pass++){for(var i=0;i<c.length&&!el;i++){var n=norm(/^H[1-4]$/.test(c[i].tagName)?c[i].textContent:(c[i].getAttribute('aria-label')||c[i].id));
if(n&&(pass===0?n===lbl:(n.length>2&&(n.indexOf(lbl)>-1||lbl.indexOf(n)>-1))))el=c[i];}}}
if(!el&&item.name){var lb=norm(item.name);
if(/^(page header|header|hero|page hero|navigation)$/.test(lb)){var first=blk().all()[0];if(first)el=first;}
if(!el&&lb.length>2){var all2=document.body.querySelectorAll('*');var starts=null;
for(var q=0;q<all2.length&&!el;q++){var e2=all2[q];if(/^(SCRIPT|STYLE|SVG|PATH|NOSCRIPT)$/i.test(e2.tagName)||e2.id==='studio-pen'||e2.children.length>3)continue;var tx=norm(e2.textContent);if(!tx||tx.length>90)continue;if(tx===lb)el=e2;else if(!starts&&tx.indexOf(lb)===0)starts=e2;}
if(!el)el=starts;}}
return el?sectionOf(el):null;}
function clear(){var d=document.querySelectorAll('[data-studio-dim]');for(var i=0;i<d.length;i++)d[i].removeAttribute('data-studio-dim');}
function apply(){clear();if(!current.length)return;var targets=[];
for(var i=0;i<current.length;i++){var t=find(current[i]);if(t&&targets.indexOf(t)<0)targets.push(t);}
if(!targets.length)return;
var all=blk().all();
for(var j=0;j<all.length;j++){var sec=all[j],keep=false;
for(var k=0;k<targets.length;k++){if(sec===targets[k]||sec.contains(targets[k])||targets[k].contains(sec)){keep=true;break;}}
if(!keep)sec.setAttribute('data-studio-dim','');}
var bad=document.querySelectorAll('[data-studio-dim]').length>=all.length;
for(var m=0;m<targets.length&&!bad;m++){if(targets[m].closest('[data-studio-dim]'))bad=true;}
if(bad)clear();}
function applyBusy(){var bz=document.querySelectorAll('[data-studio-busy]');for(var z=0;z<bz.length;z++)bz[z].removeAttribute('data-studio-busy');for(var y=0;y<busy.length;y++){var tb=find(busy[y]);if(tb)tb.setAttribute('data-studio-busy','');}}
window.addEventListener('message',function(e){var d=e.data;if(d&&d.type==='studio-restore-scroll'){var y=Number(d.y)||0;[300,900,1800,3200].forEach(function(ms){setTimeout(function(){if(Math.abs(window.scrollY-y)>4)window.scrollTo(0,y);},ms);});}
if(d&&d.type==='studio-scroll-to'&&d.section){var tg=find(d.section);if(tg){tg.scrollIntoView({behavior:'smooth',block:'start'});var oo=tg.style.outline,of=tg.style.outlineOffset;tg.style.outline='2px solid #5E7B5F';tg.style.outlineOffset='-2px';setTimeout(function(){tg.style.outline=oo;tg.style.outlineOffset=of;},1400);}}
if(d&&d.type==='studio-clear-effects'){current=[];busy=[];clear();applyBusy();}
if(d&&d.type==='studio-focus-sections'){current=Array.isArray(d.sections)?d.sections:[];apply();}
if(d&&d.type==='studio-busy-sections'){busy=Array.isArray(d.sections)?d.sections:[];applyBusy();}});
var spyBusy=false,spyLast=null;
function spy(){var all=blk().all();if(!all.length)return;var vh=window.innerHeight,hit=null,best=0;
/* The section that shows the most of the window (the most pixels in view) is the one the owner is looking at. */
for(var i=0;i<all.length;i++){var r=all[i].getBoundingClientRect();if(r.height<1)continue;var vis=Math.min(r.bottom,vh)-Math.max(r.top,0);if(vis>best+1){best=vis;hit=all[i];}}
if(!hit||hit===spyLast)return;spyLast=hit;
var h=hit.querySelector('h1,h2,h3,h4');
var pos=0;for(var k=0;k<all.length;k++){if(all[k]===hit){pos=k;break;}}
window.parent.postMessage({type:'studio-nav-section',domId:hit.id||'',index:pos,count:all.length,name:norm(hit.getAttribute('aria-label')||(h&&h.textContent)||hit.id).slice(0,120)},'*');}
window.addEventListener('scroll',function(){if(spyBusy)return;spyBusy=true;requestAnimationFrame(function(){spyBusy=false;spy();});},{passive:true});
setTimeout(spy,1500);
new MutationObserver(function(){if(current.length||busy.length){clearTimeout(window.__studioFocusT);window.__studioFocusT=setTimeout(function(){if(current.length)apply();if(busy.length)applyBusy();},120);}}).observe(document.documentElement,{childList:true,subtree:true});
})();</script>`;


// A small image button at the top right of the picture under the pointer. Clicking it tells the studio which picture to change.
export const IMAGE_BUTTON_SCRIPT = String.raw`<script>(function(){
var btn=document.createElement('button');btn.id='studio-img-btn';btn.type='button';btn.title='Change this image';btn.setAttribute('aria-label','Change this image');
btn.style.cssText='position:fixed;z-index:2147483001;display:none;width:36px;height:36px;border-radius:999px;border:2px solid #fff;background:#2B2823;color:#fff;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.35);align-items:center;justify-content:center;padding:0;margin:0';
btn.innerHTML='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg>';
document.body.appendChild(btn);
var del=document.createElement('button');del.id='studio-img-del';del.type='button';del.title='Delete this image';del.setAttribute('aria-label','Delete this image');
del.style.cssText=btn.style.cssText.replace('#2B2823','#A4493A');
del.innerHTML='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>';
document.body.appendChild(del);
var cur=null,over=false;
function urlOf(el){if(el.tagName==='IMG')return el.currentSrc||el.src||'';var m=/url\(["']?([^"')]+)["']?\)/.exec(window.getComputedStyle(el).backgroundImage||'');return m?m[1]:'';}
function isPh(el){if(el.tagName!=='IMG')return el.hasAttribute&&el.hasAttribute('data-placeholder');var a=(el.getAttribute('src')||'').trim();return !a||a==='about:blank'||(el.complete&&el.naturalWidth===0);}
function pick(x,y){var st=document.elementsFromPoint(x,y);for(var i=0;i<st.length;i++){var el=st[i];if(el===btn||el.id==='studio-pen'||el===document.body||el===document.documentElement)continue;var r=el.getBoundingClientRect();var u=urlOf(el);if(!isPh(el)&&(!u||/^data:/.test(u)||/gradient/.test(u)))continue;if(el.tagName==='IMG'?(r.width>=48&&r.height>=48):(r.width>=80&&r.height>=80))return el;}return behind(x,y);}
// A picture that cannot be hit (pointer-events:none, as background layers often are) is found by where it is on the page.
function behind(x,y){var list=document.querySelectorAll('img,[data-placeholder],[style*="background"],[class*="bg-["]');var best=null,area=0;for(var i=0;i<list.length;i++){var el=list[i];if(el===btn||el===del)continue;var r=el.getBoundingClientRect();if(x<r.left||x>r.right||y<r.top||y>r.bottom)continue;var big=el.tagName==='IMG'?(r.width>=48&&r.height>=48):(r.width>=80&&r.height>=80);if(!big)continue;var u=urlOf(el);if(!isPh(el)&&(!u||/^data:/.test(u)||/gradient/.test(u)))continue;var a=r.width*r.height;if(!best||a<area){best=el;area=a;}}return best;}
function place(){if(!cur||!document.body.contains(cur)){btn.style.display='none';del.style.display='none';return;}var r=cur.getBoundingClientRect();var top=Math.max(r.top,0),right=Math.min(r.right,window.innerWidth);if(r.bottom<60||r.top>window.innerHeight-50||right<60){btn.style.display='none';del.style.display='none';return;}
var left=right-46,t=top+10;var pen=document.getElementById('studio-pen');if(pen&&pen.style.display!=='none'){var pr=pen.getBoundingClientRect();if(!(left+36<pr.left||left>pr.right||t+36<pr.top||t>pr.bottom))left=pr.left-44;}
btn.style.display='flex';btn.style.left=Math.max(left,8)+'px';btn.style.top=t+'px';
del.style.display='flex';del.style.left=Math.max(left,8)+'px';del.style.top=(t+44)+'px';}
var hideT=null;function later(){clearTimeout(hideT);hideT=setTimeout(function(){if(!over){cur=null;place();}},600);}
document.addEventListener('mousemove',function(e){if(over)return;var el=pick(e.clientX,e.clientY);if(el){clearTimeout(hideT);if(el!==cur){cur=el;place();}}else if(cur)later();},true);
document.addEventListener('mouseleave',later);
window.addEventListener('scroll',place,{passive:true});window.addEventListener('resize',place);
[btn,del].forEach(function(b){b.addEventListener('mouseenter',function(){over=true;clearTimeout(hideT);});b.addEventListener('mouseleave',function(){over=false;later();});});
del.addEventListener('click',function(e){e.preventDefault();e.stopPropagation();if(!cur)return;if(isPh(cur))return;window.parent.postMessage({type:'studio-image-remove',src:urlOf(cur),alt:cur.getAttribute('alt')||''},'*');},true);
btn.addEventListener('click',function(e){e.preventDefault();e.stopPropagation();if(!cur)return;var r=cur.getBoundingClientRect();var sec=null;try{var bl=window.__studioBlocks;var s=bl&&bl.of(cur);if(s){var h=s.querySelector('h1,h2,h3,h4');sec={name:String(s.getAttribute('aria-label')||(h&&h.textContent)||s.id||'').replace(/\s+/g,' ').trim().slice(0,120),domId:s.id||'',index:Array.prototype.indexOf.call(bl.all(),s),texts:Array.prototype.slice.call(s.querySelectorAll('h1,h2,h3,h4,p,a,button,li')).filter(function(n){return !n.querySelector('h1,h2,h3,h4,p,a,button,li');}).map(function(n){return String(n.textContent||'').replace(/\s+/g,' ').trim();}).filter(function(t){return t.length>=4;}).sort(function(x,y){return y.length-x.length;}).slice(0,12)};}}catch(x){}
window.parent.postMessage({type:'studio-image-edit',placeholder:isPh(cur),src:isPh(cur)?'':urlOf(cur),alt:cur.getAttribute('alt')||'',width:Math.round(r.width),height:Math.round(r.height),section:sec,ref:loc(cur),kind:cur.tagName==='IMG'?'img':'background'},'*');},true);
})();</script>`;


// A YouTube video cannot play inside the sandboxed studio preview (YouTube needs storage the sandbox withholds, so it stays a black box).
// Here the video layer shows the video's own cover picture instead; on the published website it plays as the section background.
export const YOUTUBE_STILL_SCRIPT = String.raw`<script>(function(){
function still(el,id){var box=el.parentNode;if(!box||!box.insertBefore)return;
var pic=document.createElement('img');pic.alt='';pic.setAttribute('aria-hidden','true');
pic.onerror=function(){pic.onerror=null;pic.src='https://i.ytimg.com/vi/'+id+'/hqdefault.jpg';};
pic.onload=function(){if(pic.naturalWidth&&pic.naturalWidth<200){pic.onload=null;pic.src='https://i.ytimg.com/vi/'+id+'/hqdefault.jpg';}};
pic.src='https://i.ytimg.com/vi/'+id+'/maxresdefault.jpg';
pic.style.cssText='position:absolute;inset:0;width:100%;height:100%;object-fit:cover';box.insertBefore(pic,box.firstChild);
el.removeAttribute('src');el.style.display='none';
var tag=document.createElement('div');tag.textContent='\u25B6 Cover picture. The video plays on the published website';tag.style.cssText='position:absolute;right:8px;bottom:8px;padding:3px 8px;border-radius:999px;background:rgba(0,0,0,.6);color:#fff;font:600 11px/1.4 system-ui,sans-serif';box.appendChild(tag);}
function fix(){var f=document.querySelectorAll('iframe[src*="youtube-nocookie.com/embed/"],iframe[src*="youtube.com/embed/"]');
for(var i=0;i<f.length;i++){var el=f[i];if(el.getAttribute('data-studio-still'))continue;var m=/\/embed\/([A-Za-z0-9_-]{11})/.exec(el.getAttribute('src')||'');if(!m)continue;el.setAttribute('data-studio-still','1');still(el,m[1]);}}
fix();new MutationObserver(fix).observe(document.documentElement,{childList:true,subtree:true});
})();</script>`;


// The studio preview runs the website in a sandbox where YouTube cannot start. So the video is played by the studio itself, BEHIND the
// preview frame, and the website is made see-through where the video belongs: this script hides the sandboxed player, clears the
// backgrounds that would cover the video (the section's own, the page's) and tells the studio where each video section is, every frame it moves.
export const YOUTUBE_LIVE_SCRIPT = String.raw`<script>(function(){
var st=document.createElement('style');st.textContent='[data-studio-clear]{background:transparent!important;background-image:none!important}';document.head.appendChild(st);
var last='',bodyBg='';
function paintOf(el){var c=getComputedStyle(el).backgroundColor;return c&&c!=='rgba(0, 0, 0, 0)'&&c!=='transparent'?c:'';}
function scan(){var els=document.querySelectorAll('iframe[src*="youtube-nocookie.com/embed/"],iframe[src*="youtube.com/embed/"],iframe[data-studio-yt]');var list=[];
for(var i=0;i<els.length;i++){var el=els[i];var id=el.getAttribute('data-studio-yt');
if(!id){var m=/\/embed\/([A-Za-z0-9_-]{11})/.exec(el.getAttribute('src')||'');if(!m)continue;id=m[1];
if(!bodyBg)bodyBg=paintOf(document.body)||paintOf(document.documentElement)||'#fff';
el.setAttribute('data-studio-yt',id);el.removeAttribute('src');el.style.display='none';
for(var n=el.parentNode;n&&n.nodeType===1;n=n.parentNode)n.setAttribute('data-studio-clear','');}
list.push({el:el,id:id});}
return list;}
function tick(){var list=scan(),out=[];
for(var i=0;i<list.length;i++){var box=list[i].el.parentNode;if(!box)continue;var r=box.getBoundingClientRect();out.push({id:list[i].id,x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height)});}
var key=JSON.stringify(out)+bodyBg;if(key!==last){last=key;try{window.parent.postMessage({type:'studio-yt-layers',items:out,bg:bodyBg},'*');}catch(e){}}
requestAnimationFrame(tick);}
tick();
})();</script>`;

// Inside the section window every picture of the section shows its own "change" and "delete" buttons all the time (no hovering needed).
export const IMAGE_BUTTONS_ALWAYS_SCRIPT = String.raw`<script>(function(){
var ICON={chg:'<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg>',del:'<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>'};
var pairs=[];var base=!window.__studioImgNeedsMode,lifted=null,active=base;
window.addEventListener('message',function(e){var d=e.data;if(d&&d.type==='studio-text-mode'){base=!!d.enabled;active=base||!!lifted;layout();}});
window.addEventListener('studio-lift',function(e){var s=e.detail&&e.detail.section;if(s){lifted=s;active=true;layout();}});
window.addEventListener('studio-unlift',function(){lifted=null;active=base;layout();});
function sectionOf(el){try{var bl=window.__studioBlocks;var s=bl&&bl.of(el);if(!s)return null;var h=s.querySelector('h1,h2,h3,h4');return {name:String(s.getAttribute('aria-label')||(h&&h.textContent)||s.id||'').replace(/\\s+/g,' ').trim().slice(0,120),domId:s.id||'',index:Array.prototype.indexOf.call(bl.all(),s),texts:Array.prototype.slice.call(s.querySelectorAll('h1,h2,h3,h4,p,a,button,li')).filter(function(n){return !n.querySelector('h1,h2,h3,h4,p,a,button,li');}).map(function(n){return String(n.textContent||'').replace(/\\s+/g,' ').trim();}).filter(function(t){return t.length>=4;}).sort(function(x,y){return y.length-x.length;}).slice(0,12)};}catch(x){return null;}}
function urlOf(el){if(el.tagName==='IMG')return el.currentSrc||el.src||'';var m=/url\(["']?([^"')]+)["']?\)/.exec(window.getComputedStyle(el).backgroundImage||'');return m?m[1]:'';}
function isPh(el){if(el.tagName!=='IMG')return el.hasAttribute&&el.hasAttribute('data-placeholder');var a=(el.getAttribute('src')||'').trim();return !a||a==='about:blank'||(el.complete&&el.naturalWidth===0);}
function ok(el){var r=el.getBoundingClientRect();var big=el.tagName==='IMG'?(r.width>=48&&r.height>=48):(r.width>=80&&r.height>=80);if(!big)return false;if(isPh(el))return true;var u=urlOf(el);return Boolean(u)&&!/^data:/.test(u)&&!/gradient/.test(u);}
function button(kind,label,wrap){var b=document.createElement('button');b.type='button';b.title=label;b.setAttribute('aria-label',label);b.setAttribute('data-studio-img-ui','');b.style.cssText='display:flex;width:28px;height:28px;border:0;color:#fff;cursor:pointer;align-items:center;justify-content:center;padding:0;margin:0;background:transparent;border-radius:0';b.innerHTML=ICON[kind].replace('width="16" height="16"','width="14" height="14"');if(kind==='del'){b.style.borderLeft='1px solid rgba(255,255,255,.35)';b.addEventListener('mouseenter',function(){b.style.background='#A4493A';});b.addEventListener('mouseleave',function(){b.style.background='transparent';});}wrap.appendChild(b);return b;}
function pairFor(el){var found=pairs.filter(function(p){return p.el===el;})[0];if(found)return found;var w=document.createElement('div');w.setAttribute('data-studio-img-ui','');w.style.cssText='position:absolute;z-index:2147483001;display:none;border-radius:8px;overflow:hidden;border:1px solid rgba(255,255,255,.85);background:rgba(43,40,35,.92);box-shadow:0 1px 6px rgba(0,0,0,.25)';document.body.appendChild(w);var p={el:el,wrap:w,chg:button('chg','Change this image',w),del:button('del','Delete this image',w)};
p.chg.addEventListener('click',function(e){e.preventDefault();e.stopPropagation();var r=el.getBoundingClientRect();window.parent.postMessage({type:'studio-image-edit',placeholder:isPh(el),src:isPh(el)?'':urlOf(el),alt:el.getAttribute('alt')||'',width:Math.round(r.width),height:Math.round(r.height),section:sectionOf(el)},'*');},true);
p.del.addEventListener('click',function(e){e.preventDefault();e.stopPropagation();if(isPh(el))return;window.parent.postMessage({type:'studio-image-remove',src:urlOf(el),alt:el.getAttribute('alt')||''},'*');},true);
pairs.push(p);return p;}
function layout(){if(!active){pairs.forEach(function(p){p.wrap.style.display='none';});return;}var list=document.querySelectorAll('img,[data-placeholder],[style*="background"],[class*="bg-["]');var all=[];for(var i=0;i<list.length;i++){var el=list[i];if(el.hasAttribute('data-studio-img-ui')||!ok(el))continue;if(lifted&&!base&&!lifted.contains(el))continue;all.push(el);}
var live=window.__studioImgNeedsMode?all.filter(function(el){return el===hov;}):all;
pairs.forEach(function(p){if(live.indexOf(p.el)<0||!document.body.contains(p.el)){p.wrap.style.display='none';}});
live.forEach(function(el){var p=pairFor(el);var r=el.getBoundingClientRect();var w=30;var left=Math.max(Math.min(r.right,document.documentElement.clientWidth)-w-8,8);var top=Math.max(r.top,0)+8;var pen=document.getElementById('studio-pen');if(pen&&pen.style.display!=='none'){var pr=pen.getBoundingClientRect();if(!(left+w<pr.left||left>pr.right||top+30<pr.top||top>pr.bottom))left=pr.left-w-6;}
p.wrap.style.display='flex';p.wrap.style.left=(left+window.pageXOffset)+'px';p.wrap.style.top=(top+window.pageYOffset)+'px';p.del.style.display='none';});}
// The studio's Sections list can hide a section in the preview, or change / delete the picture of one section.
var hideStyle=document.createElement('style');hideStyle.textContent='[data-studio-hidden]{display:none!important}';document.head.appendChild(hideStyle);
function findSection(d){if(d&&d.chrome&&window.__studioChrome)return window.__studioChrome.find(d.chrome,d.file);var bl=window.__studioBlocks;var list=(bl?Array.prototype.slice.call(bl.all()):[]).concat(Array.prototype.slice.call(document.querySelectorAll('section')));var f=d.domId?document.getElementById(d.domId):null;if(f&&bl&&bl.of(f))return bl.of(f);var want=String(d.name||'').replace(/\\s+/g,' ').trim().toLowerCase();if(!want)return null;for(var i=0;i<list.length;i++){var sec=list[i];var h=sec.querySelector('h1,h2,h3,h4');if(String(sec.getAttribute('aria-label')||'').replace(/\\s+/g,' ').trim().toLowerCase()===want||(h&&String(h.textContent||'').replace(/\\s+/g,' ').trim().toLowerCase()===want))return sec;}return null;}
window.addEventListener('message',function(e){var d=e.data;if(!d)return;
if(d.type==='studio-section-hide'){var sec=findSection(d);if(!sec)return;if(d.hidden)sec.setAttribute('data-studio-hidden','');else sec.removeAttribute('data-studio-hidden');layout();}
});
var hov=null,hovT=null;
document.addEventListener('mousemove',function(e){if(!window.__studioImgNeedsMode||!active)return;if(e.target&&e.target.closest&&e.target.closest('[data-studio-img-ui]')){clearTimeout(hovT);return;}var best=null,area=0,list=document.querySelectorAll('img,[data-placeholder],[style*="background"],[class*="bg-["]');for(var i=0;i<list.length;i++){var el=list[i];if(el.hasAttribute('data-studio-img-ui')||!ok(el))continue;if(lifted&&!base&&!lifted.contains(el))continue;var r=el.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)continue;var a=r.width*r.height;if(!best||a<area){best=el;area=a;}}
clearTimeout(hovT);if(best){if(best!==hov){hov=best;layout();}}else if(hov){hovT=setTimeout(function(){hov=null;layout();},400);}},true);
document.addEventListener('mouseleave',function(){clearTimeout(hovT);hovT=setTimeout(function(){hov=null;layout();},400);});
var t=null;function soon(){clearTimeout(t);t=setTimeout(layout,60);}
window.addEventListener('scroll',soon,{passive:true});window.addEventListener('resize',soon);window.addEventListener('load',soon);
new MutationObserver(soon).observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['src','style','class']});
setInterval(layout,1000);layout();
})();</script>`;
