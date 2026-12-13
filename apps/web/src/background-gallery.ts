import {loadBackgroundImage,validateSavedBackgroundImage,backgroundThumbnail,type BackgroundImage} from './background-images.js';
export type GalleryImage=BackgroundImage & {id:string;thumbnail:BackgroundImage;addedAt:string};
type Album={userId:string;version:1;images:GalleryImage[];legacyImported:boolean};
const DATABASE='tongzhou-background-gallery',STORE='albums';
export const GALLERY_LIMIT=12,GALLERY_BYTES=24*1024*1024;
const validUser=(v:string)=>{if(!v||v.length>200||v.trim()!==v||/[\u0000-\u001f]/.test(v))throw Error('账号标识无效，请重新登录。');};
const validId=(v:string)=>/^[a-f0-9]{64}$/.test(v);
async function imageId(blob:Blob){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()))].map(v=>v.toString(16).padStart(2,'0')).join('');}
function album(value:unknown,userId:string):Album {
  if(value===undefined)return {userId,version:1,images:[],legacyImported:false};
  const v=value as Album;
  if(!v||v.version!==1||v.userId!==userId||!Array.isArray(v.images)||v.images.length>GALLERY_LIMIT||typeof v.legacyImported!=='boolean'||v.images.reduce((n,x)=>n+(x.blob instanceof Blob?x.blob.size:GALLERY_BYTES+1)+(x.thumbnail?.blob instanceof Blob?x.thumbnail.blob.size:GALLERY_BYTES+1),0)>GALLERY_BYTES)throw Error('个人图库记录异常，原图片保留，请重开页面后再试。');
  const ids=new Set<string>();
  for(const x of v.images){if(!validId(x.id)||ids.has(x.id)||!(x.blob instanceof Blob)||typeof x.name!=='string'||x.name.length>120||typeof x.addedAt!=='string'||!Number.isFinite(Date.parse(x.addedAt))||!x.thumbnail||!(x.thumbnail.blob instanceof Blob)||x.thumbnail.blob.size>160*1024||!Number.isInteger(x.thumbnail.width)||!Number.isInteger(x.thumbnail.height)||x.thumbnail.width<1||x.thumbnail.height<1||x.thumbnail.width>240||x.thumbnail.height>240)throw Error('个人图库记录异常，原图片保留。');ids.add(x.id);}
  return v;
}
async function change(userId:string,update?:(old:Album)=>Album,isCurrent:()=>boolean=()=>true,signal?:AbortSignal):Promise<Album|undefined> {
  validUser(userId);if(!isCurrent()||signal?.aborted)return;
  const db=await new Promise<IDBDatabase>((resolve,reject)=>{
    let settled=false;const timeout=setTimeout(()=>{settled=true;reject(Error('个人图库暂时无法打开，请稍后重试。'));},5000);
    const r=indexedDB.open(DATABASE,1);
    r.onupgradeneeded=()=>{r.result.createObjectStore(STORE,{keyPath:'userId'});};
    r.onsuccess=()=>{if(settled){r.result.close();return;}settled=true;clearTimeout(timeout);r.result.onversionchange=()=>r.result.close();resolve(r.result);};
    r.onerror=r.onblocked=()=>{if(!settled){settled=true;clearTimeout(timeout);reject(Error('浏览器本地图库不可用，原图片保留。'));}};
  });
  try {
    if(!isCurrent()||signal?.aborted)return;
    return await new Promise<Album|undefined>((resolve,reject)=>{
      const tx=db.transaction(STORE,update?'readwrite':'readonly'),store=tx.objectStore(STORE);let result:Album|undefined,error:unknown;
      const cancel=()=>{try{tx.abort();}catch{/* Already settled. */}};signal?.addEventListener('abort',cancel,{once:true});
      const r=store.get(userId);
      r.onsuccess=()=>{try{if(!isCurrent()||signal?.aborted){cancel();return;}const old=album(r.result,userId);result=update?album(update(old),userId):old;if(update)store.put(result);}catch(e){error=e;cancel();}};
      tx.oncomplete=()=>{signal?.removeEventListener('abort',cancel);resolve(isCurrent()&&!signal?.aborted?result:undefined);};
      tx.onabort=tx.onerror=()=>{signal?.removeEventListener('abort',cancel);if(signal?.aborted||!isCurrent())resolve(undefined);else reject(error??Error('个人图库保存失败，原图片保留。'));};
    });
  }finally{db.close();}
}
/** Old single-image DB remains at v1 so the previous daily version can still open it. */
export async function loadBackgroundGallery(userId:string,isCurrent:()=>boolean=()=>true,signal?:AbortSignal):Promise<GalleryImage[]> {
  let saved=await change(userId,undefined,isCurrent,signal);if(!saved)return [];
  if(!saved.legacyImported){
    const old=await loadBackgroundImage(userId);
    const migrated=old?{...old,id:await imageId(old.blob),thumbnail:await backgroundThumbnail(old),addedAt:new Date().toISOString()}:undefined;
    saved=await change(userId,current=>current.legacyImported?current:{...current,legacyImported:true,images:migrated&&!current.images.some(x=>x.id===migrated.id)?[migrated,...current.images]:current.images},isCurrent,signal);
  }
  return saved?.images??[];
}
export async function addGalleryImage(userId:string,image:BackgroundImage,isCurrent:()=>boolean=()=>true,signal?:AbortSignal):Promise<GalleryImage|undefined> {
  await loadBackgroundGallery(userId,isCurrent,signal);if(!isCurrent()||signal?.aborted)return;
  const checked=await validateSavedBackgroundImage(image);if(!isCurrent()||signal?.aborted)return;
  const id=await imageId(checked.blob);if(!isCurrent()||signal?.aborted)return;
  const thumbnail=await backgroundThumbnail(checked);if(!isCurrent()||signal?.aborted)return;
  const next:GalleryImage={...checked,id,thumbnail,addedAt:new Date().toISOString()};
  const saved=await change(userId,current=>{
    if(current.images.some(x=>x.id===id))return current;
    if(current.images.length>=GALLERY_LIMIT||current.images.reduce((n,x)=>n+x.blob.size+x.thumbnail.blob.size,0)+next.blob.size+thumbnail.blob.size>GALLERY_BYTES)throw Error('个人图库已满（最多12张、24 MiB）。请手动移除不需要的图片后再导入，原图片不会自动删除。');
    return {...current,images:[...current.images,next]};
  },isCurrent,signal);
  return saved?.images.find(x=>x.id===id);
}
export async function galleryBackground(userId:string,id:string):Promise<BackgroundImage> {
  if(!validId(id))throw Error('图片编号无效。');
  const item=(await loadBackgroundGallery(userId)).find(x=>x.id===id);
  if(!item)throw Error('这张图片已不在个人图库中，原背景保留，请选择另一张。');
  if(await imageId(item.blob)!==id)throw Error('这张背景的内容已损坏，原背景保留。');
  return validateSavedBackgroundImage({blob:item.blob,name:item.name,width:item.width,height:item.height});
}
export async function removeGalleryImage(userId:string,id:string,isCurrent:()=>boolean=()=>true,signal?:AbortSignal) {
  if(!validId(id))throw Error('图片编号无效。');
  return !!await change(userId,current=>({...current,images:current.images.filter(x=>x.id!==id)}),isCurrent,signal);
}
