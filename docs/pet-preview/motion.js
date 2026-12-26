'use strict';
const $ = (s) => document.querySelector(s);
const fps = 24;
// Compact cell ranges mirror motion.json so the preview can run directly from file://.
const sequence = (start, end) => [0, ...Array.from({length:end-start+1}, (_,i)=>start+i)];
const typing = [...sequence(1,33), ...sequence(34,77), ...sequence(78,110)];
const waiting = sequence(175,258), reading = sequence(259,336);
const model = [
  {id:'idle',name:'待机眨眼',group:'待机',frames:sequence(488,540),loop:true,trigger:'没有任务时轻轻眨眼、呼吸。鼠标移远，就恢复待机。'},
  {id:'waving',name:'挥手招呼',group:'启动',frames:sequence(111,174),next:0,trigger:'桌宠在空闲时启动，会先挥一次手，然后回到待机。'},
  {id:'jumping',name:'后仰伸懒腰',group:'会话',frames:sequence(337,416),next:6,trigger:'会话完成时，她靠后坐，一手拉住另一只胳膊肘伸展。放松后接着播放「检查屏幕」。'},
  {id:'failed',name:'失落扶额',group:'会话',frames:sequence(417,487),hold:41,trigger:'会话出错时停下工作，闭眼扶额，等状态改变后放下手。'},
  {id:'waiting',name:'等待 · 托腮',group:'会话',frames:waiting,loop:[39,53],trigger:'会话排队、等待下一步或被中断时，她暂时离开键盘，托腮等待。'},
  {id:'running',name:'输出 · 敲键盘',group:'会话',frames:typing,loop:true,trigger:'生成输出或执行工具时，她低头看屏幕，双手交替按键，直到会话状态改变。'},
  {id:'review',name:'检查屏幕',group:'会话',frames:reading,next:0,trigger:'后仰伸懒腰之后，她凑近笔记本检查结果，然后回到待机眨眼。'},
  {id:'look',name:'靠近 · 托腮',group:'待机互动',frames:waiting,hold:39,next:0,trigger:'待机时靠近或拖动，她会抬手托腮。移远后放下手，忙时不打断。'},
  {id:'thinking',name:'思考 · 看屏幕',group:'会话',frames:reading,loop:[29,53],trigger:'模型准备回复时，保持读屏姿势，不打字。'}
];
const order = [8,5,4,2,6,0,7,1,3], two = n => String(n).padStart(2,'0');
const image = new Image(), stage = $('#stage'), art = $('#art'), sprite = $('#sprite'), ghost = $('#ghost');
const motion = matchMedia('(prefers-reduced-motion: reduce)');
let selected=5, frame=0, playing=!motion.matches, compare=false, deadline=0, request=0, loaded=false;
const state=()=>model[selected];
function paint(canvas, action, i) {
  const cell=action.frames[i], row=Math.floor(cell/8), col=cell%8, ctx=canvas.getContext('2d');
  ctx.clearRect(0,0,canvas.width,canvas.height);
  ctx.drawImage(image,col*192,row*208,192,208,0,0,canvas.width,canvas.height);
}
function makeThumb(){
  const c=document.createElement('canvas'); c.width=96;c.height=104;c.setAttribute('aria-hidden','true');return c;
}
function titleFrame(i){return '第 '+(i+1)+' 帧'}
function draw(){
  if(!loaded)return;
  const a=state(), n=a.frames.length;
  paint(sprite,a,frame); sprite.setAttribute('aria-label',a.name+'，'+titleFrame(frame));
  ghost.hidden=!compare; if(compare)paint(ghost,model[0],0);
  $('#stageCount').textContent=two(frame+1)+' / '+two(n);
  $('#counter').textContent=fps+' fps · '+two(frame+1)+' / '+two(n);
  const film=$('#film'), current=film.children[frame];
  film.querySelector('[aria-current=true]')?.removeAttribute('aria-current');
  current.setAttribute('aria-current','true');
  if(playing || !film.matches(':hover')){
    const x=current.offsetLeft-film.offsetLeft;
    if(x<film.scrollLeft || x+current.offsetWidth>film.scrollLeft+film.clientWidth) film.scrollLeft=x;
  }
  $('#play').textContent=playing?'暂停':(frame===a.hold || frame===n-1?'重播':'播放');
}
function schedule(){
  cancelAnimationFrame(request); if(!loaded || !playing || document.hidden) return;
  const period=1000/fps/Number($('#speed').value);
  deadline=performance.now()+period;
  function tick(now){
    if(now>=deadline){
      const a=state();
      if(retreat){
        if(frame<=1){choose(0,true);return;}
        frame--;
      } else if(frame===a.hold){playing=false;draw();return;}
      else if(Array.isArray(a.loop) && frame===a.loop[1]) frame=a.loop[0];
      else if(frame<a.frames.length-1) frame++;
      else if(a.next!=null){choose(a.next,true);return;}
      else frame=0;
      draw();
      deadline+=period;
      if(deadline<=now) deadline=now+period;
    }
    request=requestAnimationFrame(tick);
  }
  request=requestAnimationFrame(tick);
}
function stopAt(i){nearIdle=retreat=false;playing=false;frame=(i+state().frames.length)%state().frames.length;draw();schedule();}
function togglePlay(){playing=!playing;if(playing&&(frame===state().hold||frame===state().frames.length-1)) frame=0;draw();schedule();}
function choose(idx,autoplay=!motion.matches){
  nearIdle=retreat=false; selected=idx; frame=0; playing=autoplay;
  const a=state();$('#name').textContent=a.name;$('#groupName').textContent=a.group+'  /  '+a.id.toUpperCase();
  $('#trigger').textContent=a.trigger;$('#stageCode').textContent=a.id.replaceAll('-',' ').toUpperCase();
  $('#framesTitle').textContent='动作分帧';
  $('#tip').textContent='点任意小图冻结该帧；用左右方向键逐帧查看。';
  for (const b of $('#library').children)b.setAttribute('aria-pressed',String(Number(b.dataset.idx)===idx));
  const strip=$('#film');strip.replaceChildren();
  a.frames.forEach((_,i)=>{
    const b=document.createElement('button');b.className='frame';b.title=titleFrame(i);b.setAttribute('aria-label',b.title);
    const c=makeThumb(),s=document.createElement('span');s.textContent=two(i+1);
    paint(c,a,i);b.append(c,s);b.onclick=()=>stopAt(i);strip.append(b);
  });
  draw();schedule();
}
const guide=document.getElementById('guide');
guide.onclick=()=>{compare=!compare;stage.classList.toggle('compare',compare);guide.setAttribute('aria-pressed',String(compare));draw()};
let nearIdle=false, retreat=false;
function leaveIdle(){
  if(!nearIdle)return;
  nearIdle=false;
  if(!frame){choose(0,true);return;}
  if(frame===state().hold) frame=model[4].loop[1]+1;
  else retreat=true;
  playing=true;draw();schedule();
}
stage.addEventListener('pointermove',e=>{
  if(!loaded || (!nearIdle && (selected!==0 || !playing)) || e.target.closest('button'))return;
  const b=art.getBoundingClientRect(), close=Math.hypot(e.clientX-b.left-b.width/2,e.clientY-b.top-b.height/2)<b.width*125/144;
  if(close&&!nearIdle){choose(7,true);nearIdle=true;}
  else if(!close) leaveIdle();
});
stage.addEventListener('pointerleave',leaveIdle);
$('#prev').onclick=()=>stopAt(frame-1);$('#next').onclick=()=>stopAt(frame+1);$('#play').onclick=togglePlay;
$('#speed').onchange=schedule;$('#zoom').onchange=e=>stage.style.setProperty('--display',(144*Number(e.target.value))+'px');
for(const b of document.querySelectorAll('[data-bg]'))b.onclick=()=>{
  stage.classList.toggle('dark',b.dataset.bg==='dark');
  for(const s of document.querySelectorAll('[data-bg]'))s.setAttribute('aria-pressed',String(s===b));
};
document.addEventListener('keydown',e=>{
  if(!loaded||e.altKey||e.ctrlKey||e.metaKey||e.target.matches('select,input,textarea'))return;
  if(e.key==='ArrowRight'||e.key==='ArrowLeft'){e.preventDefault();stopAt(frame+(e.key==='ArrowRight'?1:-1));}
  else if(e.code==='Space'&&!e.target.closest('button')){e.preventDefault();togglePlay();}
});
document.addEventListener('visibilitychange',schedule);
motion.addEventListener('change',e=>{if(e.matches&&loaded){playing=false;draw();schedule();}});
image.onload=()=>{
  if(image.naturalWidth!==1536||image.naturalHeight!==68*208){$('#loadMsg').textContent='图集尺寸与动作目录不符';return}
  loaded=true;$('#loadMsg').hidden=true;
  for(const i of order){
    const a=model[i],b=document.createElement('button');b.className='row';b.dataset.idx=i;b.setAttribute('aria-label',a.name);
    const c=makeThumb(),label=document.createElement('span'),en=document.createElement('span'),meta=document.createElement('span');
    label.className='row-label';en.className='row-en';meta.className='row-meta';label.textContent=a.name;en.textContent=a.id;
    label.append(en);meta.textContent=a.frames.length+' 帧';paint(c,a,a.hold ?? Math.floor(a.frames.length/2));
    b.append(c,label,meta);b.onclick=()=>choose(i);$('#library').append(b);
  }
  const linked = model.findIndex(a => a.id === location.hash.slice(1));
  choose(linked < 0 ? selected : linked);
};
window.addEventListener('hashchange',()=>{
  const idx=model.findIndex(a=>a.id===location.hash.slice(1)); if(loaded&&idx>=0)choose(idx);
});
image.onerror=()=>{$('#loadMsg').textContent='图集没能加载，请确认网页与素材都在原目录。'};
image.src=document.body.dataset.atlas;
