export type WebBridgeDefaultProps = Record<string, { value: string | number | boolean | null }>;

/**
 * Builds the early `<head>` bridge `<style>` + `<script>` injected into Steam Web
 * wallpaper HTML entry points (rAF pause, `../` URL clamp, master audio mute, readiness).
 */
export function buildWebBridgeScript(defaultProps: WebBridgeDefaultProps): string {
  const serializedDefaults = JSON.stringify(defaultProps).replace(/</g, "\\u003c");
  return `<style data-pmx-we-style="1">html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#000;}:where(body > canvas#canvas){display:block;width:100%;height:100%;}</style><script data-pmx-we-bridge="1">(()=>{
const d=${serializedDefaults};
let delivered=false,lastVals=Object.create(null),timer=null;
let pendingInit=null,layoutRafId=0,layoutFallbackTimer=null;
let masterMuted=true,masterVol=0,isPaused=false;
let targetFps=30,lastDeliveredRafTs=0;
let webReadySent=false;
const seenInitUrls=[];

// 0. GPU Fill-Rate & Low-Power WebGL Guard (caps excessive HiDPI DPR > 1.0 & defaults WebGL to low-power)
try{
  const rawDpr=typeof window.devicePixelRatio==="number"&&Number.isFinite(window.devicePixelRatio)?window.devicePixelRatio:1;
  if(rawDpr>1){
    Object.defineProperty(window,"devicePixelRatio",{
      configurable:true,
      enumerable:true,
      get:function(){return 1;}
    });
  }
}catch{}
try{
  if(typeof HTMLCanvasElement==="function"&&HTMLCanvasElement.prototype&&typeof HTMLCanvasElement.prototype.getContext==="function"){
    const origGetContext=HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext=function(contextType,attrs){
      if(typeof contextType==="string"){
        const lower=contextType.toLowerCase();
        if(lower==="webgl"||lower==="webgl2"||lower==="experimental-webgl"){
          if(!attrs||typeof attrs!=="object"){
            return origGetContext.call(this,contextType,{powerPreference:"low-power"});
          }
          if(!("powerPreference" in attrs)||!attrs.powerPreference){
            return origGetContext.call(this,contextType,Object.assign({powerPreference:"low-power"},attrs));
          }
        }
      }
      return origGetContext.apply(this,arguments);
    };
  }
}catch{}

// 0.5. Master rAF Pause & Frame-Batched FPS Pacer (0 rAF when paused/hidden; enforces host fps cap on 120–240Hz displays)
const origRaf=typeof window.requestAnimationFrame==="function"
  ? window.requestAnimationFrame.bind(window)
  : (typeof requestAnimationFrame==="function"?requestAnimationFrame:null);
const origCancelRaf=typeof window.cancelAnimationFrame==="function"
  ? window.cancelAnimationFrame.bind(window)
  : (typeof cancelAnimationFrame==="function"?cancelAnimationFrame:null);
const MAX_MANAGED_RAF_QUEUE=64;
const managedRafQueue=new Map();
const managedRafIdByCb=new Map();
let syntheticRafSeq=1000000;
let pumpRafId=0;

function isEffectivelyPaused(){
  return isPaused||Boolean(typeof document!=="undefined"&&document.hidden);
}

function stopRafPump(){
  if(pumpRafId&&origCancelRaf){
    origCancelRaf(pumpRafId);
  }
  pumpRafId=0;
}

function enqueueManagedRaf(cb){
  const existingId=managedRafIdByCb.get(cb);
  if(existingId!==undefined){
    managedRafQueue.delete(existingId);
    managedRafIdByCb.delete(cb);
  }
  while(managedRafQueue.size>=MAX_MANAGED_RAF_QUEUE){
    const oldest=managedRafQueue.entries().next().value;
    if(!oldest)break;
    managedRafQueue.delete(oldest[0]);
    if(managedRafIdByCb.get(oldest[1])===oldest[0]){
      managedRafIdByCb.delete(oldest[1]);
    }
  }
  const qId=++syntheticRafSeq;
  managedRafQueue.set(qId,cb);
  managedRafIdByCb.set(cb,qId);
  return qId;
}

function pumpManagedRaf(ts){
  pumpRafId=0;
  if(isEffectivelyPaused()||managedRafQueue.size===0)return;
  const minInterval=targetFps>0&&targetFps<120?(1000/targetFps):0;
  if(minInterval>0&&lastDeliveredRafTs>0&&(ts-lastDeliveredRafTs)<(minInterval-0.75)){
    pumpRafId=origRaf(pumpManagedRaf);
    return;
  }
  lastDeliveredRafTs=ts;
  const batch=Array.from(managedRafQueue.entries());
  managedRafQueue.clear();
  managedRafIdByCb.clear();
  for(let i=0;i<batch.length;i++){
    const cb=batch[i][1];
    try{cb(ts);}catch(err){setTimeout(()=>{throw err;},0);}
  }
  if(!isEffectivelyPaused()&&managedRafQueue.size>0&&!pumpRafId){
    pumpRafId=origRaf(pumpManagedRaf);
  }
}

function ensureRafPump(){
  if(!origRaf||pumpRafId||isEffectivelyPaused()||managedRafQueue.size===0)return;
  pumpRafId=origRaf(pumpManagedRaf);
}

function scheduleManagedRaf(cb){
  if(!origRaf||typeof cb!=="function")return 0;
  const qId=enqueueManagedRaf(cb);
  if(!isEffectivelyPaused()){
    ensureRafPump();
  }
  return qId;
}

function flushPausedRafQueue(){
  if(isEffectivelyPaused()||!origRaf||managedRafQueue.size===0)return;
  lastDeliveredRafTs=0;
  ensureRafPump();
}

function applyTargetFps(nextFps){
  if(typeof nextFps!=="number"||!Number.isFinite(nextFps))return;
  targetFps=nextFps<=0?0:Math.max(1,Math.min(120,Math.round(nextFps)));
}

if(origRaf){
  window.requestAnimationFrame=scheduleManagedRaf;
  window.cancelAnimationFrame=function(id){
    if(managedRafQueue.has(id)){
      const cb=managedRafQueue.get(id);
      managedRafQueue.delete(id);
      if(cb!==undefined&&managedRafIdByCb.get(cb)===id){
        managedRafIdByCb.delete(cb);
      }
      if(managedRafQueue.size===0){
        stopRafPump();
      }
      return;
    }
    if(origCancelRaf){origCancelRaf(id);}
  };
}

if(typeof document!=="undefined"&&typeof document.addEventListener==="function"){
  document.addEventListener("visibilitychange",()=>{
    if(isEffectivelyPaused()){
      stopRafPump();
    }else{
      flushPausedRafQueue();
    }
  });
}

const wpRootUrl=(()=>{try{return new URL("./",window.location.href);}catch{return null;}})();
const wpRootHref=wpRootUrl?wpRootUrl.href:"";
const wpRootOrigin=wpRootUrl?wpRootUrl.origin:"";
const wpRootPath=wpRootUrl?wpRootUrl.pathname:"";
const prefixMatch=/^(\\/v1\\/wallpapers\\/web-t\\/[^/]+\\/|\\/v1\\/wallpapers\\/web\\/)/.exec(wpRootPath);
const tokenPrefix=prefixMatch?prefixMatch[1]:null;
const wpIdSeg=tokenPrefix?wpRootPath.slice(tokenPrefix.length).split("/")[0]:"";

function recordInitUrl(u){
  if(delivered||seenInitUrls.length>=200||typeof u!=="string")return;
  seenInitUrls.push(u.toLowerCase());
}

function rewriteEscapedUrl(raw){
  if(typeof raw!=="string")return raw;
  const trimmed=raw.trim();
  if(!trimmed||/^(?:data:|blob:|javascript:|about:|#)/i.test(trimmed))return raw;
  recordInitUrl(trimmed);
  if(!tokenPrefix||!wpRootHref)return raw;
  try{
    const resolved=new URL(trimmed,window.location.href);
    if(resolved.origin===wpRootOrigin&&resolved.pathname.startsWith(tokenPrefix)&&!resolved.pathname.startsWith(wpRootPath)){
      const overflow=resolved.pathname.slice(tokenPrefix.length).replace(/^\\/+/, "");
      if(overflow.length>0&&overflow.split("/")[0]!==wpIdSeg){
        const rewritten=wpRootHref+overflow+resolved.search+resolved.hash;
        recordInitUrl(rewritten);
        return rewritten;
      }
    }
  }catch{}
  return raw;
}

// 1. Clamp escaped relative "../" asset fetches without altering caller asset keys
if(typeof XMLHttpRequest==="function"&&XMLHttpRequest.prototype&&typeof XMLHttpRequest.prototype.open==="function"){
  const origXhrOpen=XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open=function(method,url){
    const args=Array.prototype.slice.call(arguments);
    if(typeof url==="string"){args[1]=rewriteEscapedUrl(url);}
    else if(url&&typeof url.href==="string"){args[1]=rewriteEscapedUrl(url.href);}
    return origXhrOpen.apply(this,args);
  };
}
if(typeof window.fetch==="function"){
  const origFetch=window.fetch.bind(window);
  window.fetch=function(input,init){
    if(typeof input==="string"){
      return origFetch(rewriteEscapedUrl(input),init);
    }
    if(input&&typeof input==="object"){
      if(typeof URL==="function"&&input instanceof URL){
        return origFetch(rewriteEscapedUrl(input.href),init);
      }
      if(typeof Request==="function"&&input instanceof Request){
        const nextUrl=rewriteEscapedUrl(input.url);
        if(nextUrl!==input.url){
          return origFetch(new Request(nextUrl,input),init);
        }
      }
    }
    return origFetch(input,init);
  };
}
if(typeof HTMLImageElement==="function"&&HTMLImageElement.prototype){
  const imgSrcDesc=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,"src");
  if(imgSrcDesc&&imgSrcDesc.set){
    Object.defineProperty(HTMLImageElement.prototype,"src",{
      configurable:true,
      enumerable:imgSrcDesc.enumerable!==false,
      get:function(){return imgSrcDesc.get?imgSrcDesc.get.call(this):"";},
      set:function(v){imgSrcDesc.set.call(this,typeof v==="string"?rewriteEscapedUrl(v):v);}
    });
  }
  const origImgSetAttr=HTMLImageElement.prototype.setAttribute;
  if(typeof origImgSetAttr==="function"){
    HTMLImageElement.prototype.setAttribute=function(name,val){
      if(typeof name==="string"&&name.toLowerCase()==="src"&&typeof val==="string"){
        return origImgSetAttr.call(this,name,rewriteEscapedUrl(val));
      }
      return origImgSetAttr.call(this,name,val);
    };
  }
}

// 2. Master Audio Controller (starts strictly muted at volume 0 until host sends audio state)
const mediaState=new WeakMap();
const trackedMedia=new Set();
const audioCtxSet=new Set();
const ctxGainMap=new WeakMap();
const masterGainNodes=new WeakSet();

const mediaProto=typeof HTMLMediaElement==="function"?HTMLMediaElement.prototype:null;
const origVolDesc=mediaProto?Object.getOwnPropertyDescriptor(mediaProto,"volume"):null;
const origMutedDesc=mediaProto?Object.getOwnPropertyDescriptor(mediaProto,"muted"):null;
const origMediaSrcDesc=mediaProto?Object.getOwnPropertyDescriptor(mediaProto,"src"):null;
const origPlay=mediaProto&&typeof mediaProto.play==="function"?mediaProto.play:null;
const origPause=mediaProto&&typeof mediaProto.pause==="function"?mediaProto.pause:null;

function getMediaInfo(el){
  let info=mediaState.get(el);
  if(!info){
    const initialVol=origVolDesc&&origVolDesc.get?origVolDesc.get.call(el):1;
    const initialMuted=origMutedDesc&&origMutedDesc.get?origMutedDesc.get.call(el):false;
    info={
      baseVol:typeof initialVol==="number"&&Number.isFinite(initialVol)?Math.max(0,Math.min(1,initialVol)):1,
      baseMuted:Boolean(initialMuted),
      pausedByHost:false
    };
    mediaState.set(el,info);
  }
  return info;
}

function syncMediaElement(el){
  if(!el)return;
  const info=getMediaInfo(el);
  const effMuted=masterMuted||masterVol<=0||info.baseMuted;
  const effVol=effMuted?0:Math.max(0,Math.min(1,info.baseVol*masterVol));
  try{if(origMutedDesc&&origMutedDesc.set)origMutedDesc.set.call(el,effMuted);}catch{}
  try{if(origVolDesc&&origVolDesc.set)origVolDesc.set.call(el,effVol);}catch{}
}

function shouldPruneTrackedMedia(el){
  if(!el)return true;
  if(el.isConnected===false){
    const info=mediaState.get(el);
    if(el.ended&&!el.loop)return true;
    if(el.paused&&!(info&&info.pausedByHost))return true;
  }
  return false;
}

function pruneTrackedMedia(){
  trackedMedia.forEach((el)=>{
    if(shouldPruneTrackedMedia(el)){
      trackedMedia.delete(el);
    }
  });
}

function trackMediaElement(el){
  if(!el||trackedMedia.has(el))return;
  if(trackedMedia.size>=64){
    pruneTrackedMedia();
  }
  trackedMedia.add(el);
  getMediaInfo(el);
  syncMediaElement(el);
  try{
    if(typeof el.addEventListener==="function"){
      el.addEventListener("ended",()=>{
        if(el.isConnected===false&&!el.loop){trackedMedia.delete(el);}
      });
    }
  }catch{}
}

if(mediaProto){
  if(origVolDesc&&origVolDesc.set){
    Object.defineProperty(mediaProto,"volume",{
      configurable:true,
      enumerable:origVolDesc.enumerable!==false,
      get:function(){return getMediaInfo(this).baseVol;},
      set:function(v){
        const n=Number(v);
        const info=getMediaInfo(this);
        info.baseVol=Number.isFinite(n)?Math.max(0,Math.min(1,n)):1;
        trackMediaElement(this);
        syncMediaElement(this);
      }
    });
  }
  if(origMutedDesc&&origMutedDesc.set){
    Object.defineProperty(mediaProto,"muted",{
      configurable:true,
      enumerable:origMutedDesc.enumerable!==false,
      get:function(){return getMediaInfo(this).baseMuted;},
      set:function(v){
        const info=getMediaInfo(this);
        info.baseMuted=Boolean(v);
        trackMediaElement(this);
        syncMediaElement(this);
      }
    });
  }
  if(origMediaSrcDesc&&origMediaSrcDesc.set){
    Object.defineProperty(mediaProto,"src",{
      configurable:true,
      enumerable:origMediaSrcDesc.enumerable!==false,
      get:function(){return origMediaSrcDesc.get?origMediaSrcDesc.get.call(this):"";},
      set:function(v){
        trackMediaElement(this);
        origMediaSrcDesc.set.call(this,typeof v==="string"?rewriteEscapedUrl(v):v);
      }
    });
  }
  const origMediaSetAttr=mediaProto.setAttribute;
  if(typeof origMediaSetAttr==="function"){
    mediaProto.setAttribute=function(name,val){
      if(typeof name==="string"&&name.toLowerCase()==="src"&&typeof val==="string"){
        trackMediaElement(this);
        return origMediaSetAttr.call(this,name,rewriteEscapedUrl(val));
      }
      return origMediaSetAttr.call(this,name,val);
    };
  }
  if(origPlay){
    mediaProto.play=function(){
      trackMediaElement(this);
      const info=getMediaInfo(this);
      syncMediaElement(this);
      if(isPaused){
        info.pausedByHost=true;
        if(origPause){try{origPause.call(this);}catch{}}
        return Promise.resolve();
      }
      info.pausedByHost=false;
      return origPlay.call(this);
    };
  }
  if(origPause){
    mediaProto.pause=function(){
      const info=getMediaInfo(this);
      info.pausedByHost=false;
      return origPause.call(this);
    };
  }
}

if(typeof window.Audio==="function"){
  const OrigAudio=window.Audio;
  const PatchedAudio=function(src){
    const el=arguments.length>0?new OrigAudio(typeof src==="string"?rewriteEscapedUrl(src):src):new OrigAudio();
    trackMediaElement(el);
    return el;
  };
  PatchedAudio.prototype=OrigAudio.prototype;
  try{Object.setPrototypeOf(PatchedAudio,OrigAudio);}catch{}
  window.Audio=PatchedAudio;
}

if(typeof Document==="function"&&Document.prototype){
  if(typeof Document.prototype.createElement==="function"){
    const origCreate=Document.prototype.createElement;
    Document.prototype.createElement=function(tagName){
      const el=origCreate.apply(this,arguments);
      if(typeof tagName==="string"){
        const lower=tagName.toLowerCase();
        if(lower==="audio"||lower==="video"){trackMediaElement(el);}
      }
      return el;
    };
  }
  if(typeof Document.prototype.createElementNS==="function"){
    const origCreateNS=Document.prototype.createElementNS;
    Document.prototype.createElementNS=function(ns,tagName){
      const el=origCreateNS.apply(this,arguments);
      if(typeof tagName==="string"){
        const lower=tagName.toLowerCase();
        if(lower==="audio"||lower==="video"){trackMediaElement(el);}
      }
      return el;
    };
  }
}

const origAudioNodeConnect=typeof AudioNode==="function"&&AudioNode.prototype&&typeof AudioNode.prototype.connect==="function"?AudioNode.prototype.connect:null;

const patchedAudioCtxCloseProtos=new WeakSet();
const patchedAudioCtxOwnClose=new WeakSet();

function evictAudioContext(ctx){
  if(!ctx)return;
  audioCtxSet.delete(ctx);
  ctxGainMap.delete(ctx);
}

function patchAudioContextCloseProto(proto){
  if(!proto||patchedAudioCtxCloseProtos.has(proto)||typeof proto.close!=="function")return;
  patchedAudioCtxCloseProtos.add(proto);
  const origClose=proto.close;
  proto.close=function(){
    evictAudioContext(this);
    try{
      const result=origClose.apply(this,arguments);
      if(result&&typeof result.finally==="function"){
        return result.finally(()=>{evictAudioContext(this);});
      }
      return result;
    }catch(err){
      evictAudioContext(this);
      throw err;
    }
  };
}

function trackAudioContext(ctx){
  if(!ctx||ctx.state==="closed"){
    evictAudioContext(ctx);
    return false;
  }
  if(!audioCtxSet.has(ctx)){
    audioCtxSet.add(ctx);
    try{patchAudioContextCloseProto(Object.getPrototypeOf(ctx));}catch{}
    if(!patchedAudioCtxOwnClose.has(ctx)&&Object.prototype.hasOwnProperty.call(ctx,"close")&&typeof ctx.close==="function"){
      patchedAudioCtxOwnClose.add(ctx);
      const origOwnClose=ctx.close;
      ctx.close=function(){
        evictAudioContext(ctx);
        try{
          const result=origOwnClose.apply(this,arguments);
          if(result&&typeof result.finally==="function"){
            return result.finally(()=>{evictAudioContext(ctx);});
          }
          return result;
        }catch(err){
          evictAudioContext(ctx);
          throw err;
        }
      };
    }
    try{
      if(typeof ctx.addEventListener==="function"){
        ctx.addEventListener("statechange",()=>{
          if(ctx.state==="closed"){evictAudioContext(ctx);}
        });
      }
    }catch{}
  }
  return true;
}

function ensureCtxGain(ctx){
  if(!ctx||ctx.state==="closed"){
    evictAudioContext(ctx);
    return null;
  }
  let gain=ctxGainMap.get(ctx);
  if(!gain&&typeof ctx.createGain==="function"&&origAudioNodeConnect){
    try{
      gain=ctx.createGain();
      gain.gain.value=(masterMuted||masterVol<=0)?0:masterVol;
      masterGainNodes.add(gain);
      origAudioNodeConnect.call(gain,ctx.destination);
      ctxGainMap.set(ctx,gain);
      trackAudioContext(ctx);
    }catch{
      return null;
    }
  }
  return gain||null;
}

if(origAudioNodeConnect){
  AudioNode.prototype.connect=function(dest){
    if(this&&!masterGainNodes.has(this)&&this.context&&dest===this.context.destination){
      const gain=ensureCtxGain(this.context);
      if(gain){
        const args=Array.prototype.slice.call(arguments);
        args[0]=gain;
        return origAudioNodeConnect.apply(this,args);
      }
    }
    return origAudioNodeConnect.apply(this,arguments);
  };
}

function syncAudioContext(ctx){
  if(!ctx||ctx.state==="closed"){
    evictAudioContext(ctx);
    return;
  }
  const gain=ensureCtxGain(ctx);
  const silent=isPaused||masterMuted||masterVol<=0;
  if(gain&&gain.gain){
    try{gain.gain.value=silent?0:masterVol;}catch{}
  }
  try{
    if(silent){
      if(typeof ctx.suspend==="function"&&ctx.state!=="closed"){ctx.suspend().catch(()=>{});}
    }else{
      if(typeof ctx.resume==="function"&&ctx.state==="suspended"){ctx.resume().catch(()=>{});}
    }
  }catch{}
}

function wrapAudioContextCtor(propName){
  const OrigCtx=window[propName];
  if(typeof OrigCtx!=="function")return;
  patchAudioContextCloseProto(OrigCtx.prototype);
  const WrappedCtx=function(){
    const ctx=Reflect.construct(OrigCtx,arguments,new.target||OrigCtx);
    trackAudioContext(ctx);
    syncAudioContext(ctx);
    return ctx;
  };
  WrappedCtx.prototype=OrigCtx.prototype;
  try{Object.setPrototypeOf(WrappedCtx,OrigCtx);}catch{}
  window[propName]=WrappedCtx;
}
wrapAudioContextCtor("AudioContext");
wrapAudioContextCtor("webkitAudioContext");

function applyMasterAudio(nextMuted,nextVol){
  const clamped=typeof nextVol==="number"&&Number.isFinite(nextVol)?Math.max(0,Math.min(1,nextVol)):masterVol;
  const effMuted=Boolean(nextMuted)||clamped<=0;
  masterMuted=effMuted;
  masterVol=effMuted?0:clamped;
  try{
    if(document&&typeof document.querySelectorAll==="function"){
      const nodes=document.querySelectorAll("audio,video");
      for(let i=0;i<nodes.length;i++){trackMediaElement(nodes[i]);}
    }
  }catch{}
  trackedMedia.forEach((el)=>{
    syncMediaElement(el);
    if(shouldPruneTrackedMedia(el)){
      trackedMedia.delete(el);
    }
  });
  audioCtxSet.forEach((ctx)=>{syncAudioContext(ctx);});
}

function applyMasterPaused(nextPaused){
  const norm=Boolean(nextPaused);
  if(isPaused===norm)return;
  isPaused=norm;
  try{
    if(document&&typeof document.querySelectorAll==="function"){
      const nodes=document.querySelectorAll("audio,video");
      for(let i=0;i<nodes.length;i++){trackMediaElement(nodes[i]);}
    }
  }catch{}
  trackedMedia.forEach((el)=>{
    if(shouldPruneTrackedMedia(el)){
      trackedMedia.delete(el);
      return;
    }
    const info=getMediaInfo(el);
    if(isPaused){
      if(!el.paused){
        info.pausedByHost=true;
        if(origPause){try{origPause.call(el);}catch{}}
      }
    }else{
      syncMediaElement(el);
      if(info.pausedByHost){
        info.pausedByHost=false;
        if(origPlay){try{origPlay.call(el).catch(()=>{});}catch{}}
      }
    }
  });
  audioCtxSet.forEach((ctx)=>{syncAudioContext(ctx);});
  if(isPaused){
    stopRafPump();
  }else{
    flushPausedRafQueue();
  }
}

// 3. Wallpaper Engine property bridge + duplicate initial modelresolution reload guard
if(typeof window.wallpaperRegisterAudioListener!=="function"){
  window.wallpaperRegisterAudioListener=function(cb){window.__pmxWeAudioListener=cb;};
}

function hasInitResolutionDownload(resVal){
  const token=String(resVal||"").trim().toLowerCase();
  if(!token)return false;
  const escaped=token.replace(/[.*+?^$()|[\\]\\\\]/g,"\\\\$&");
  const re=new RegExp("(?:^|[\\\\/_.-])"+escaped+"(?:[\\\\/_.-]|$)");
  for(let i=0;i<seenInitUrls.length;i++){
    if(re.test(seenInitUrls[i]))return true;
  }
  return false;
}

function applyProps(raw,isInitial,rawOverrides){
  const l=window.wallpaperPropertyListener;
  if(!l||typeof l.applyUserProperties!=="function")return false;
  const out={};
  let n=0;
  for(const k of Object.keys(raw)){
    const item=raw[k];
    if(!item||typeof item!=="object"||!("value" in item))continue;
    if(isInitial&&k==="modelresolution"){
      const defVal=d&&d.modelresolution?d.modelresolution.value:undefined;
      const userChanged=Boolean(rawOverrides&&rawOverrides.modelresolution&&typeof rawOverrides.modelresolution==="object"&&rawOverrides.modelresolution.value!==defVal);
      if(!userChanged&&item.value===defVal&&hasInitResolutionDownload(item.value)){
        lastVals[k]=item.value;
        continue;
      }
    }
    if(!isInitial&&Object.prototype.hasOwnProperty.call(lastVals,k)&&lastVals[k]===item.value)continue;
    lastVals[k]=item.value;
    out[k]=item;
    n++;
  }
  if(n>0||isInitial){try{l.applyUserProperties(out);}catch{}}
  return true;
}

function hasViewportLayout(){
  const de=document&&document.documentElement;
  if(!de)return true;
  return de.clientWidth>0&&de.clientHeight>0;
}

function clearLayoutDefer(){
  if(layoutRafId&&origCancelRaf){origCancelRaf(layoutRafId);}
  layoutRafId=0;
  if(layoutFallbackTimer){clearTimeout(layoutFallbackTimer);layoutFallbackTimer=null;}
}

function flushPendingInit(force){
  if(delivered||!pendingInit)return;
  if(!force&&!hasViewportLayout())return;
  const next=pendingInit;
  pendingInit=null;
  clearLayoutDefer();
  deliver(next.raw,next.gen,null,true);
}

function scheduleLayoutDefer(){
  if(delivered||!pendingInit)return;
  if(!layoutFallbackTimer){
    layoutFallbackTimer=setTimeout(()=>{
      layoutFallbackTimer=null;
      flushPendingInit(true);
    },300);
  }
  if(!layoutRafId&&origRaf){
    const step=()=>{
      layoutRafId=0;
      if(delivered||!pendingInit)return;
      if(hasViewportLayout()){
        flushPendingInit(false);
      }else{
        layoutRafId=origRaf(step);
      }
    };
    layoutRafId=origRaf(step);
  }
}

function deliver(raw,gen,audio,forceInit){
  if(audio&&typeof audio==="object"){
    applyMasterAudio(audio.muted,audio.volume);
  }
  if(gen&&typeof gen==="object"){
    if(typeof gen.fps==="number"&&Number.isFinite(gen.fps)){
      applyTargetFps(gen.fps);
    }
    if(typeof gen.paused==="boolean"){
      applyMasterPaused(gen.paused);
    }
  }
  const isInit=!delivered;
  if(isInit&&!forceInit&&!hasViewportLayout()){
    if(!pendingInit){
      pendingInit={
        raw:raw&&typeof raw==="object"?Object.assign({},raw):{},
        gen:gen&&typeof gen==="object"?Object.assign({},gen):null
      };
    }else{
      if(raw&&typeof raw==="object"){Object.assign(pendingInit.raw,raw);}
      if(gen&&typeof gen==="object"){pendingInit.gen=Object.assign({},pendingInit.gen||{},gen);}
    }
    if(timer){clearTimeout(timer);timer=null;}
    scheduleLayoutDefer();
    return;
  }
  const merged=isInit?Object.assign({},d,raw||{}):(raw||{});
  if(applyProps(merged,isInit,raw||null)){
    delivered=true;
    pendingInit=null;
    clearLayoutDefer();
    if(timer){clearTimeout(timer);timer=null;}
  }
  const l=window.wallpaperPropertyListener;
  if(gen&&l){
    if(typeof l.applyGeneralProperties==="function"){try{l.applyGeneralProperties(gen);}catch{}}
    if(typeof gen.paused==="boolean"&&typeof l.setPaused==="function"){try{l.setPaused(gen.paused);}catch{}}
  }
}

window.addEventListener("message",(e)=>{
  const m=e&&e.data;
  if(!m||typeof m!=="object")return;
  if(m.type==="prismuxWallpaperAudio"){
    applyMasterAudio(m.muted,m.volume);
    return;
  }
  if(m.type==="wallpaperPropertyListener"){
    deliver(m.applyUserProperties,m.applyGeneralProperties,m.audio);
  }
});

// 4. Readiness signals (prismuxWeBridgeReady + prismuxWebReady) & container resize sync
function postParent(msg){
  try{if(window.parent&&window.parent!==window){window.parent.postMessage(msg,"*");}}catch{}
}
function notifyBridgeReady(){postParent({type:"prismuxWeBridgeReady"});}
const webGlPatchedMethods=[];
function restoreWebGlPatches(){
  while(webGlPatchedMethods.length>0){
    const entry=webGlPatchedMethods.pop();
    try{
      if(entry&&entry.proto&&entry.proto[entry.fnName]===entry.wrapped){
        entry.proto[entry.fnName]=entry.orig;
      }
    }catch{}
  }
}
function markWebReady(){
  if(webReadySent)return;
  webReadySent=true;
  restoreWebGlPatches();
  postParent({type:"prismuxWebReady"});
}

function patchWebGlReady(ctorName){
  const Ctor=window[ctorName];
  if(typeof Ctor!=="function"||!Ctor.prototype)return;
  for(const fnName of ["drawElements","drawArrays"]){
    const orig=Ctor.prototype[fnName];
    if(typeof orig!=="function")continue;
    const wrapped=function(mode,count){
      const res=orig.apply(this,arguments);
      if(!webReadySent&&typeof count==="number"&&count>0){
        queueMicrotask(markWebReady);
      }
      return res;
    };
    Ctor.prototype[fnName]=wrapped;
    webGlPatchedMethods.push({proto:Ctor.prototype,fnName,orig,wrapped});
  }
}
patchWebGlReady("WebGLRenderingContext");
patchWebGlReady("WebGL2RenderingContext");

function scheduleFallback(){
  if(delivered||timer||pendingInit)return;
  timer=setTimeout(()=>{timer=null;if(!delivered&&!pendingInit)deliver({},null,null);},80);
}

function onDomReady(){
  notifyBridgeReady();
  scheduleFallback();
  if(pendingInit&&!delivered&&hasViewportLayout()){flushPendingInit(false);}
  try{
    if(typeof ResizeObserver==="function"&&document.documentElement){
      let lastW=document.documentElement.clientWidth,lastH=document.documentElement.clientHeight;
      let rzTimer=null;
      const ro=new ResizeObserver(()=>{
        const w=document.documentElement.clientWidth,h=document.documentElement.clientHeight;
        if(w>0&&h>0&&pendingInit&&!delivered){
          flushPendingInit(false);
        }
        if(w===lastW&&h===lastH)return;
        lastW=w;lastH=h;
        if(rzTimer)clearTimeout(rzTimer);
        rzTimer=setTimeout(()=>{rzTimer=null;try{window.dispatchEvent(new Event("resize"));}catch{}},32);
      });
      ro.observe(document.documentElement);
    }
  }catch{}
}

if(document.readyState==="loading"){
  document.addEventListener("DOMContentLoaded",onDomReady,{once:true});
}else{
  onDomReady();
}
window.addEventListener("load",()=>{
  notifyBridgeReady();
  scheduleFallback();
  const hasCanvas=Boolean(document&&document.querySelector&&document.querySelector("canvas"));
  if(!hasCanvas){
    if(origRaf){origRaf(markWebReady);}else{markWebReady();}
  }else{
    setTimeout(markWebReady,1200);
  }
},{once:true});
})();</script>`;
}

export function injectWebBridgeIntoHtml(
  htmlText: string,
  defaultProps: WebBridgeDefaultProps,
): string {
  const bridgeScript = buildWebBridgeScript(defaultProps);
  const headOpenMatch = /<head\b[^>]*>/i.exec(htmlText);
  return headOpenMatch
    ? `${htmlText.slice(0, headOpenMatch.index + headOpenMatch[0].length)}${bridgeScript}${htmlText.slice(headOpenMatch.index + headOpenMatch[0].length)}`
    : `${bridgeScript}${htmlText}`;
}
