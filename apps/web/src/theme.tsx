import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Moon, Sun, Monitor, Image, Check, Upload, X, RotateCcw, Trash2 } from "lucide-react";
import { ModalPanel } from "./layers.js";
import { APPEARANCE_KEY, savedBackground, validBackground, applyBackground } from "./appearance.js";
import { BACKGROUND_PRESETS, BACKGROUND_PHOTOS, BACKGROUND_SCENES, BACKGROUND_APPEARANCE_PRESETS, backgroundPresetImage, backgroundPreferenceKey, parseBackgroundPreference, type BackgroundPreference } from "./background-presets.js";
import { prepareBackgroundImage, loadBackgroundImage, saveBackgroundImage, clearBackgroundImage, validateSavedBackgroundImage, type BackgroundImage } from "./background-images.js";
import {loadBackgroundGallery,addGalleryImage,galleryBackground,removeGalleryImage,type GalleryImage} from './background-gallery.js';
import "./background-ui.css";

type Theme = "system" | "light" | "dark";
type DrawableBackground = { image: BackgroundImage; bitmap: ImageBitmap; dispose: () => void };
type BackgroundChange = { type: "tongzhou-background-change"; userId: string; change: "saved" | "cleared"; eventId: string };
const key = "relay-theme";
const themeKey=(userId?:string)=>userId?`${key}:${encodeURIComponent(userId)}`:key;
const backgroundChannel = "tongzhou-background-appearance", backgroundChangeKey = "relay-background-image-change";
function validChange(value: unknown): value is BackgroundChange {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  return event.type === "tongzhou-background-change" && typeof event.userId === "string" && event.userId.length <= 200 &&
    (event.change === "saved" || event.change === "cleared") && typeof event.eventId === "string" && event.eventId.length <= 80;
}
function savedTheme(userId?:string): Theme {
  try { const value = localStorage.getItem(themeKey(userId))??localStorage.getItem(key); if (value === "light" || value === "dark") return value; }
  catch { /* Appearance still works when storage is unavailable. */ }
  return "system";
}
function readBackground() { try { return savedBackground(localStorage); } catch { return undefined; } }
function readPreference(userId?: string): BackgroundPreference {
  try { return parseBackgroundPreference(userId ? localStorage.getItem(backgroundPreferenceKey(userId)) : null, readBackground()); }
  catch { return parseBackgroundPreference(null, readBackground()); }
}
/** Decode and check canvas drawing before replacing a currently usable image. */
async function drawableBackground(image: BackgroundImage): Promise<DrawableBackground> {
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await new Promise<ImageBitmap>((resolve, reject) => {
      let finished = false;
      const timeout = setTimeout(() => { finished = true; reject(Error("图片显示超时，原来的背景已保留。请换一张图片后再试。")); }, 15_000);
      let task: Promise<ImageBitmap>;
      try { task = createImageBitmap(image.blob); }
      catch (cause) { finished = true; clearTimeout(timeout); reject(cause); return; }
      task.then(value => {
        if (finished) { value.close(); return; }
        finished = true; clearTimeout(timeout); resolve(value);
      }, cause => {
        if (finished) return;
        finished = true; clearTimeout(timeout); reject(cause);
      });
    });
    const probe = document.createElement("canvas"); probe.width = 1; probe.height = 1;
    const context = probe.getContext("2d");
    if (!context) throw Error("这个浏览器无法绘制背景图片，请换一个浏览器后再试。");
    context.drawImage(bitmap, 0, 0, 1, 1);
    let disposed = false;
    const drawableBitmap = bitmap;
    return { image, bitmap: drawableBitmap, dispose: () => { if (!disposed) { disposed = true; drawableBitmap.close(); } } };
  } catch (cause) {
    bitmap?.close();
    throw Error(cause instanceof Error && (cause.message.includes("浏览器") || cause.message.includes("超时")) ? cause.message : "背景图片无法显示，原来的背景已保留。请换一张图片后再试。");
  }
}
function BackgroundCanvas({ bitmap, className, thumbnail = false }: { bitmap: ImageBitmap; className: string; thumbnail?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const node = canvas.current;
    if (!node) return;
    const ratio = thumbnail ? Math.min(1, 192 / Math.max(bitmap.width, bitmap.height)) : 1;
    node.width = Math.max(1, Math.round(bitmap.width * ratio)); node.height = Math.max(1, Math.round(bitmap.height * ratio));
    node.getContext("2d")?.drawImage(bitmap, 0, 0, node.width, node.height);
  }, [bitmap, thumbnail]);
  return <canvas ref={canvas} className={className} aria-hidden="true" />;
}
function GalleryThumbnail({image}:{image:BackgroundImage}) {
  const canvas=useRef<HTMLCanvasElement>(null),[failed,setFailed]=useState(false);
  useEffect(()=>{let active=true,bitmap:ImageBitmap|undefined;setFailed(false);
    // Persisted thumbnails are untrusted: validate header, dimensions and
    // metadata before asking the browser codec to allocate memory.
    void validateSavedBackgroundImage(image).then(checked=>createImageBitmap(checked.blob)).then(value=>{if(!active){value.close();return;}bitmap=value;const node=canvas.current,context=node?.getContext('2d');if(!node||!context){setFailed(true);return;}node.width=value.width;node.height=value.height;context.drawImage(value,0,0);},()=>{if(active)setFailed(true);});
    return()=>{active=false;bitmap?.close();};
  },[image.blob]);
  return failed?<span className="background-thumbnail-error">缩略图不可读</span>:<canvas ref={canvas} className="background-image-thumbnail" aria-hidden="true"/>;
}
async function readyPhoto(url:string) {
  const image=document.createElement('img');image.src=url;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{await Promise.race([image.decode(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('timeout')),10000);})]);if(image.naturalWidth<1||image.naturalHeight<1)throw Error('empty');}
  catch{throw Error('这张照片未能加载，原背景已保留；可重新选择或使用自己的图片。');}
  finally{clearTimeout(timer);}
}
/** Remounting removes the previous account's image, dialog and pending UI work. */
export function ThemePicker({ userId }: { userId?: string }) {
  return <ThemePickerControls key={userId ?? "signed-out"} userId={userId} />;
}
function ThemePickerControls({ userId }: { userId?: string }) {
  const [theme, setTheme] = useState<Theme>(()=>savedTheme(userId));
  const [preference, setPreference] = useState(() => readPreference(userId));
  const [drawable, setDrawable] = useState<DrawableBackground>();
  const [gallery,setGallery]=useState<GalleryImage[]>([]);
  const [preparedPhoto,setPreparedPhoto]=useState<{id:string;url:string}>();
  const [open, setOpen] = useState(false), [loadingImage, setLoadingImage] = useState(Boolean(userId));
  const [imageReadFailed, setImageReadFailed] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const generation = useRef(0), operation = useRef(0), mounted = useRef(false), fileInput = useRef<HTMLInputElement>(null);
  const channel = useRef<BroadcastChannel | undefined>(undefined), lastChange = useRef<string | undefined>(undefined);
  const latestDrawable = useRef<DrawableBackground | undefined>(undefined);
  const pendingMutation = useRef<AbortController | undefined>(undefined);
  const image = drawable?.image;
  const photoUrl=backgroundPresetImage(preference.preset);
  const activeMode = userId && ((preference.mode === "preset" && (!photoUrl||preparedPhoto?.id===preference.preset)) || (preference.mode === "image" && drawable)) ? preference.mode : undefined;
  function replaceDrawable(next?: DrawableBackground) { latestDrawable.current = next; setDrawable(next); }

  async function reloadImage(change?: BackgroundChange["change"]) {
    if (!userId || !mounted.current) return;
    pendingMutation.current?.abort(); pendingMutation.current = undefined;
    const currentGeneration = generation.current, currentOperation = ++operation.current;
    const current = () => mounted.current && currentGeneration === generation.current && currentOperation === operation.current;
    let prepared: DrawableBackground | undefined, transferred = false;
    setLoadingImage(true); setBusy(false);
    if (change) { setError(""); setNotice(""); setPreference(readPreference(userId)); }
    // A deletion immediately drops the cached image, including a hidden thumbnail.
    if (change === "cleared") replaceDrawable();
    try {
      const library=await loadBackgroundGallery(userId,current);
      if(!current())return;
      setGallery(library);
      const savedPreference=readPreference(userId);
      const stored = savedPreference.imageId ? await galleryBackground(userId,savedPreference.imageId) : await loadBackgroundImage(userId);
      if (!current()) return;
      if (stored) prepared = await drawableBackground(stored);
      if (!current()) return;
      replaceDrawable(prepared); transferred = true; setImageReadFailed(false);
      const saved = readPreference(userId);
      if (change) { setPreference(saved); setNotice(change === "cleared" ? "其他页面已清除自定义图片，这里也已同步。" : "背景图片已与其他打开的页面同步。"); }
      else if (saved.mode === "image" && !stored) setNotice("此前的自定义图片已不在这个浏览器中，可以重新导入。");
    } catch (cause) {
      if (!current()) return;
      setImageReadFailed(true);
      setError(cause instanceof Error ? cause.message : "暂时无法读取本地背景图片，请重开页面后再试。");
    } finally {
      if (!transferred) prepared?.dispose();
      if (current()) setLoadingImage(false);
    }
  }
  function receiveChange(value: unknown) {
    if (!mounted.current || !validChange(value) || value.userId !== userId || value.eventId === lastChange.current) return;
    lastChange.current = value.eventId;
    void reloadImage(value.change);
  }
  useLayoutEffect(() => {
    ++generation.current; mounted.current = true;
    if (userId) void reloadImage();
    return () => { mounted.current = false; ++generation.current; ++operation.current; pendingMutation.current?.abort(); pendingMutation.current = undefined; latestDrawable.current?.dispose(); latestDrawable.current = undefined; };
    // The component is keyed by account; choosing a scene needs no image reload.
  }, [userId]);
  useLayoutEffect(() => () => drawable?.dispose(), [drawable]);
  useLayoutEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  useEffect(()=>{
    if(preference.mode!=='preset'||!photoUrl||preparedPhoto?.id===preference.preset)return;
    let current=true;
    void readyPhoto(photoUrl).then(()=>{if(current)setPreparedPhoto({id:preference.preset!,url:photoUrl});},cause=>{if(current)setError(cause.message);});
    return()=>{current=false;};
  },[preference.mode,preference.preset,photoUrl]);
  useLayoutEffect(() => {
    applyBackground(preference.color);
    if (activeMode) {
      document.documentElement.dataset.workspaceBackground = activeMode;
      document.documentElement.style.setProperty("--chat-panel-opacity", String((100 - preference.chatTransparency) / 100));
      document.documentElement.style.setProperty('--sidebar-panel-opacity',String((100-(preference.sidebarTransparency??25))/100));
      document.documentElement.style.setProperty('--chat-panel-blur',`${preference.chatBlur??4}px`);
      document.documentElement.style.setProperty('--sidebar-panel-blur',`${preference.sidebarBlur??10}px`);
    } else {
      delete document.documentElement.dataset.workspaceBackground;
      document.documentElement.style.removeProperty("--chat-panel-opacity");
      for(const key of ['--sidebar-panel-opacity','--chat-panel-blur','--sidebar-panel-blur'])document.documentElement.style.removeProperty(key);
    }
    return () => { applyBackground(); delete document.documentElement.dataset.workspaceBackground; for(const key of ['--chat-panel-opacity','--sidebar-panel-opacity','--chat-panel-blur','--sidebar-panel-blur'])document.documentElement.style.removeProperty(key); };
  }, [preference.color, preference.chatTransparency, preference.sidebarTransparency,preference.chatBlur,preference.sidebarBlur,activeMode]);
  useEffect(() => {
    let connection: BroadcastChannel | undefined;
    if (userId && typeof BroadcastChannel !== "undefined") {
      try {
        connection = new BroadcastChannel(backgroundChannel);
        connection.onmessage = event => receiveChange(event.data);
        channel.current = connection;
      } catch { /* The storage-event fallback remains available. */ }
    }
    const sync = (event: StorageEvent) => {
      if (event.key === themeKey(userId) || event.key === null) setTheme(savedTheme(userId));
      if (event.key === (userId ? backgroundPreferenceKey(userId) : APPEARANCE_KEY) || event.key === null) setPreference(readPreference(userId));
      if (event.key === backgroundChangeKey && event.newValue && event.newValue.length <= 1000) {
        try { receiveChange(JSON.parse(event.newValue)); } catch { /* Ignore unrelated or damaged notification data. */ }
      }
      if (userId && event.key === null) void reloadImage();
    };
    window.addEventListener("storage", sync);
    return () => { window.removeEventListener("storage", sync); connection?.close(); channel.current = undefined; };
  }, [userId]);
  function notifyImageChange(change: BackgroundChange["change"]) {
    if (!userId || !mounted.current) return;
    const eventId = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const event: BackgroundChange = { type: "tongzhou-background-change", userId, change, eventId };
    lastChange.current = event.eventId;
    let notified = false;
    try { if (channel.current) { channel.current.postMessage(event); notified = true; } }
    catch { /* Continue with the content-free storage event. */ }
    // Also notify browsers/tabs where BroadcastChannel could not be opened.
    // Both transports share an event ID, so a receiver only reloads once.
    try { localStorage.setItem(backgroundChangeKey, JSON.stringify(event)); localStorage.removeItem(backgroundChangeKey); notified = true; }
    catch { /* BroadcastChannel may still have delivered the notification. */ }
    if (!notified) setNotice(current => `${current ? current + " " : ""}其他已打开的页面暂时无法自动同步，请刷新后查看最新背景。`);
  }
  function choose(value: Theme) {
    try { localStorage.setItem(themeKey(userId), value); } catch { /* Session-only choice. */ }
    setTheme(value);
  }
  function choosePreference(value: BackgroundPreference) {
    let remembered = true;
    try {
      if (userId) localStorage.setItem(backgroundPreferenceKey(userId), JSON.stringify(value));
      else if (value.color) localStorage.setItem(APPEARANCE_KEY, value.color);
      else localStorage.removeItem(APPEARANCE_KEY);
    } catch { remembered = false; }
    setPreference(value);
    setNotice(remembered ? "" : "此浏览器暂时无法记住选择，当前页面仍可预览。");
  }
  function chooseBackground(value?: string) {
    if (value !== undefined && !validBackground(value)) return;
    choosePreference({ ...preference, mode: "color", color: value,slideshow:undefined });
  }
  async function choosePreset(preset:BackgroundPreference['preset']) {
    if(busy)return;
    const photo=backgroundPresetImage(preset),myOperation=++operation.current;
    setError('');
    if(photo){setBusy(true);try{await readyPhoto(photo);if(!mounted.current||operation.current!==myOperation)return;setPreparedPhoto({id:preset!,url:photo});}
      catch(cause){if(mounted.current&&operation.current===myOperation)setError((cause as Error).message);return;}
      finally{if(mounted.current&&operation.current===myOperation)setBusy(false);}}
    if(mounted.current&&operation.current===myOperation)choosePreference({...preference,mode:'preset',preset,slideshow:undefined});
  }
  async function chooseGallery(id:string,automatic=false) {
    if(!userId||busy||loadingImage)return;
    const currentGeneration=generation.current,currentOperation=++operation.current,current=()=>mounted.current&&currentGeneration===generation.current&&currentOperation===operation.current;
    const controller=new AbortController();pendingMutation.current=controller;
    let prepared:DrawableBackground|undefined,transferred=false;setBusy(true);setError('');
    try{
      const stored=await galleryBackground(userId,id);if(!current())return;
      prepared=await drawableBackground(stored);if(!current())return;
      // Keep the legacy single image current for program rollback compatibility.
      if(!await saveBackgroundImage(userId,prepared.image,current,controller.signal)||!current())return;
      replaceDrawable(prepared);transferred=true;setImageReadFailed(false);choosePreference({...preference,mode:'image',imageId:id});notifyImageChange('saved');
    }catch(cause){if(current()){setError((cause as Error).message);if(automatic)choosePreference({...preference,slideshow:{enabled:false,interval:preference.slideshow?.interval??60}});}}
    finally{if(pendingMutation.current===controller)pendingMutation.current=undefined;if(!transferred)prepared?.dispose();if(current())setBusy(false);}
  }
  useEffect(()=>{
    if(!preference.slideshow?.enabled||preference.mode!=='image'||gallery.length<2||busy||loadingImage||open)return;
    const reduced=window.matchMedia('(prefers-reduced-motion: reduce)');let timer:ReturnType<typeof setTimeout>|undefined;
    const schedule=()=>{clearTimeout(timer);if(document.visibilityState==='hidden'||reduced.matches)return;timer=setTimeout(()=>{const index=gallery.findIndex(x=>x.id===preference.imageId),next=gallery[(index+1)%gallery.length];if(next)void chooseGallery(next.id,true);},preference.slideshow!.interval*1000);};
    schedule();document.addEventListener('visibilitychange',schedule);reduced.addEventListener('change',schedule);
    return()=>{clearTimeout(timer);document.removeEventListener('visibilitychange',schedule);reduced.removeEventListener('change',schedule);};
  },[preference.slideshow?.enabled,preference.slideshow?.interval,preference.mode,preference.imageId,gallery,busy,loadingImage,open]);
  async function importImage(file?: File) {
    if (!file || !userId || busy || loadingImage) return;
    const currentGeneration = generation.current, currentOperation = ++operation.current;
    const current = () => mounted.current && currentGeneration === generation.current && currentOperation === operation.current;
    const saveController = new AbortController();
    pendingMutation.current = saveController;
    let prepared: DrawableBackground | undefined, transferred = false;
    setBusy(true); setError(""); setNotice("");
    try {
      const validated = await prepareBackgroundImage(file);
      if (!current()) return;
      prepared = await drawableBackground(validated);
      if (!current()) return;
      const added=await addGalleryImage(userId,prepared.image,current,saveController.signal);
      if(!added||!current())return;
      const saved = await saveBackgroundImage(userId, prepared.image, current, saveController.signal);
      if (!saved || !current()) return;
      const library=await loadBackgroundGallery(userId,current);if(!current())return;
      replaceDrawable(prepared); transferred = true;
      setImageReadFailed(false);
      setGallery(library);
      choosePreference({ ...preference, mode: "image",imageId:added.id });
      notifyImageChange("saved");
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : "图片导入失败，原来的背景已保留。");
    } finally {
      if (pendingMutation.current === saveController) pendingMutation.current = undefined;
      if (!transferred) prepared?.dispose();
      if (current()) setBusy(false);
    }
  }
  async function removeImage(id=preference.imageId) {
    if (!userId || busy || loadingImage) return;
    const currentGeneration = generation.current, currentOperation = ++operation.current;
    const current = () => mounted.current && currentGeneration === generation.current && currentOperation === operation.current;
    const clearController = new AbortController();
    pendingMutation.current = clearController;
    let legacyCleared = false;
    setBusy(true); setError("");
    try {
      if(id&&id!==preference.imageId){
        if(!await removeGalleryImage(userId,id,current,clearController.signal)||!current())return;
        setGallery(items=>items.filter(item=>item.id!==id));
        setNotice('这张图片已从个人图库移除，当前背景保持。');return;
      }
      // Keep the gallery image available until the compatibility store has
      // finished. A cancelled database open must not leave imageId dangling.
      const cleared = await clearBackgroundImage(userId, current, clearController.signal);
      if (!cleared || !current()) return;
      legacyCleared = true;
      if(id){
        if(!await removeGalleryImage(userId,id,current,clearController.signal)||!current())return;
        setGallery(items=>items.filter(item=>item.id!==id));
      }
      replaceDrawable();
      setImageReadFailed(false);
      if (preference.mode === "image") choosePreference({ ...preference, mode: "color",imageId:undefined,slideshow:undefined });
      setNotice("当前图片已从这个浏览器移除，图库的其他图片保留。");
      notifyImageChange("cleared");
    } catch (cause) {
      if (current()) {
        // The gallery mutation is atomic. If it fails, retain both the active
        // gallery image and, where storage permits, its rollback-compatible copy.
        if(legacyCleared&&image)try{await saveBackgroundImage(userId,image,current,clearController.signal);}catch{/* The gallery still retains the image. */}
        if(current())setError(cause instanceof Error ? cause.message : "清除失败，原来的背景已保留。");
      }
    } finally {
      if (pendingMutation.current === clearController) pendingMutation.current = undefined;
      if (current()) setBusy(false);
    }
  }
  const Icon = theme === "dark" ? Moon : theme === "light" ? Sun : Monitor;
  const selectedPhoto = preparedPhoto&&preparedPhoto.id===preference.preset?preparedPhoto.url:undefined;
  const presetOption = (preset: (typeof BACKGROUND_PRESETS)[number]) => <button type="button" className={`background-scene-option${"image" in preset ? " background-photo-option" : ""}`} key={preset.id}
    aria-label={`背景：${preset.name}`} aria-pressed={preference.mode === "preset" && preference.preset === preset.id}
    disabled={busy||loadingImage} onClick={() => void choosePreset(preset.id)}>
    <span className={`background-scene-preview background-scene-${preset.id}`} aria-hidden="true">{"image" in preset && <img src={preset.image} alt="" loading="lazy" decoding="async" />}</span>
    <span><strong>{preset.name}</strong><small>{preset.description}</small></span>
    {preference.mode === "preset" && preference.preset === preset.id && <Check size={17} aria-hidden="true" />}
  </button>;
  return <>
    {activeMode && createPortal(<div className="workspace-background-layer" aria-hidden="true" style={{ "--background-dim": preference.dim / 100 } as React.CSSProperties}>
      {activeMode === "image" && drawable ? <BackgroundCanvas bitmap={drawable.bitmap} className="workspace-background-canvas" /> : selectedPhoto ? <img src={selectedPhoto} className="workspace-background-canvas workspace-background-photo" alt="" draggable={false} /> : <div className={`workspace-background-art background-scene-${preference.preset}`} />}
      <div className="workspace-background-shade" />
    </div>, document.body)}
    <div className="appearance-controls"><label className="theme-picker"><Icon size={16} aria-hidden="true" />
      <select aria-label="界面主题" value={theme} onChange={event => choose(event.target.value as Theme)}>
        <option value="system">跟随系统</option><option value="light">浅色模式</option><option value="dark">深色模式</option>
      </select>
    </label><button type="button" className="appearance-button background-entry" aria-label="外观与背景" title="背景设置" aria-expanded={open} onClick={() => setOpen(true)}><Image size={16} aria-hidden="true" /><span>背景{error&&!open?' · 需要处理':''}</span></button></div>
    {open && <ModalPanel label="背景设置" className="background-settings-modal" onClose={() => setOpen(false)}>
      <section role="region" aria-label="工作区外观" className="background-settings">
        <header><div><p className="background-kicker">属于你的同舟</p><h2>背景设置</h2></div><button type="button" className="icon-button" aria-label="关闭背景设置" onClick={() => setOpen(false)}><X size={20} aria-hidden="true" /></button></header>
        <p className="background-description">{userId ? "图片与场景只保存在当前浏览器、当前账号下，不会发送给服务器或队友。" : "登录后可以选择场景、导入自己的图片。此处仍可调整界面主题与底色。"}</p>
        {userId && <>
          <div className="background-section-heading"><h3>风景摄影</h3><span>精选照片 · 随程序提供</span></div>
          <div className="background-scene-grid background-photo-grid">{BACKGROUND_PHOTOS.map(presetOption)}<button type="button" className="background-scene-option background-image-option" disabled={!image || busy || loadingImage}
            aria-label="背景：我的图片" aria-pressed={preference.mode === "image" && Boolean(image)} onClick={() => image && choosePreference({ ...preference, mode: "image" })}>
            <span className="background-scene-preview" aria-hidden="true">{drawable ? <BackgroundCanvas bitmap={drawable.bitmap} className="background-image-thumbnail" thumbnail /> : <Image size={26} />}</span>
            <span><strong>我的图片</strong><small>{image ? image.name : loadingImage ? "正在读取本地图片…" : "导入你喜欢的图片"}</small></span>
            {preference.mode === "image" && image && <Check size={17} aria-hidden="true" />}
          </button></div>
          <div className="background-section-heading"><h3>我的图库</h3><span>{gallery.length}/12 · 只在这台电脑的浏览器中</span></div>
          {gallery.length ? <div className="background-gallery-grid" role="group" aria-label="个人背景图库">{gallery.map(item=><article className="background-gallery-item" key={item.id}>
            <button type="button" className="background-gallery-select" aria-label={`使用背景：${item.name}`} aria-pressed={preference.mode==='image'&&preference.imageId===item.id} disabled={busy||loadingImage} onClick={()=>void chooseGallery(item.id)}>
              <span className="background-gallery-thumb"><GalleryThumbnail image={item.thumbnail}/>{preference.mode==='image'&&preference.imageId===item.id&&<Check size={18}/>}</span><strong>{item.name}</strong><small>{item.width} × {item.height}</small>
            </button><button type="button" className="background-gallery-remove" aria-label={`从图库移除：${item.name}`} title="只移除这张图片" disabled={busy||loadingImage} onClick={()=>void removeImage(item.id)}><Trash2 size={14}/></button>
          </article>)}</div>:<p className="background-file-help">导入后可保存多张图片，随时从缩略图切换。不会自动删除旧图片。</p>}
          <div className="background-import-actions"><input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp" aria-label="导入背景图片" className="background-file-input"
            onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; void importImage(file); }} />
            <button type="button" className="background-import-button" disabled={busy || loadingImage} onClick={() => fileInput.current?.click()}><Upload size={16} aria-hidden="true" />{busy ? "正在处理图片…" : "导入本地图片…"}</button>
            <button type="button" className="background-clear-button" disabled={(!image && !imageReadFailed) || busy || loadingImage} onClick={() => void removeImage()}>清除自定义图片</button></div>
          <p className="background-file-help">PNG、JPEG、WebP，最大 10 MiB。图片会适当缩小以节省本地空间。</p>
          {image && <p className="background-file-name">已保存：{image.name} · {image.width} × {image.height}</p>}
          <div className="background-section-heading"><h3>外观预设</h3><span>只改变玻璃和明暗，保留当前图片</span></div>
          <div className="background-appearance-presets">{BACKGROUND_APPEARANCE_PRESETS.map(preset=><button type="button" key={preset.id} disabled={busy} onClick={()=>choosePreference({...preference,...preset.values})}><strong>{preset.name}</strong><small>{preset.description}</small></button>)}</div>
          <label className="background-dim-control"><span>背景明暗<span>{preference.dim <= 5 ? "明亮" : preference.dim >= 60 ? "深暗" : "柔和"}</span></span>
            <input type="range" min="0" max="70" step="1" aria-label="背景明暗" value={preference.dim} disabled={busy} onChange={event => choosePreference({ ...preference, dim: Number(event.target.value) })} />
            <small>明亮<span>深暗</span></small></label>
          <label className="background-dim-control background-transparency-control"><span>聊天面板透明度<span>{preference.chatTransparency}%</span></span>
            <input type="range" min="0" max="80" step="1" aria-label="聊天面板透明度" aria-describedby="background-chat-transparency-help" value={preference.chatTransparency} disabled={busy || !activeMode} onChange={event => choosePreference({ ...preference, chatTransparency: Number(event.target.value) })} />
            <small>不透明<span>更透明</span></small></label>
          <p className="background-file-help" id="background-chat-transparency-help">透明度越高，背景越明显；消息和输入框仍保持清楚。{!activeMode && "请先选择场景或导入图片，再调整聊天面板透明度。"}</p>
          <div className="background-glass-controls">{([
            {key:'sidebarTransparency',label:'侧栏透明度',max:80,value:preference.sidebarTransparency??25,unit:'%'},
            {key:'chatBlur',label:'聊天面板模糊',max:20,value:preference.chatBlur??4,unit:'px'},
            {key:'sidebarBlur',label:'侧栏模糊',max:20,value:preference.sidebarBlur??10,unit:'px'},
          ] as const).map(control=><label className="background-dim-control" key={control.key}><span>{control.label}<span>{control.value}{control.unit}</span></span><input type="range" min="0" max={control.max} step="1" aria-label={control.label} disabled={busy||!activeMode} value={control.value} onChange={event=>choosePreference({...preference,[control.key]:Number(event.target.value)})}/></label>)}</div>
          <div className="background-slideshow"><label><input type="checkbox" aria-label="自动轮播个人背景" disabled={busy||gallery.length<2||preference.mode!=='image'} checked={!!preference.slideshow?.enabled} onChange={event=>choosePreference({...preference,slideshow:{enabled:event.target.checked,interval:preference.slideshow?.interval??60}})}/>自动轮播个人背景</label><select aria-label="背景轮播间隔" disabled={busy||!preference.slideshow?.enabled} value={preference.slideshow?.interval??60} onChange={event=>choosePreference({...preference,slideshow:{enabled:!!preference.slideshow?.enabled,interval:Number(event.target.value)}})}>{[30,60,120,300].map(seconds=><option value={seconds} key={seconds}>{seconds<60?`${seconds}秒`:`${seconds/60}分钟`}</option>)}</select><p className="background-file-help">至少两张个人图片；设置窗口打开、页面进入后台或系统要求减少动态效果时暂停。加载失败时暂停并保留当前背景。</p></div>
          <div className="background-section-heading"><h3>简约场景</h3><span>保留原有选择</span></div>
          <div className="background-scene-grid">{BACKGROUND_SCENES.map(presetOption)}</div>
          <details className="background-photo-credits"><summary>照片来源与许可</summary><p>以下摄影来自 Unsplash，已随程序提供；选择背景不访问外部图库。</p><ul>{BACKGROUND_PHOTOS.map(photo => "author" in photo && <li key={photo.id}>{photo.name} · <a href={photo.source} target="_blank" rel="noreferrer">{photo.author}</a></li>)}</ul><a href="https://unsplash.com/license" target="_blank" rel="noreferrer">Unsplash License</a></details>
        </>}
        <div className="background-color-section"><h3>纯色底色</h3><div className="appearance-swatches">{([{ name: "雾蓝", color: "#4675a3" }, { name: "松石", color: "#327a68" }, { name: "紫灰", color: "#776596" }, { name: "石墨", color: "#667181" }] as const).map(preset => <button type="button" key={preset.name} disabled={busy} aria-label={`背景：${preset.name}`} aria-pressed={preference.mode === "color" && preference.color === preset.color} className={`appearance-swatch swatch-${preset.name}`} onClick={() => chooseBackground(preset.color)}>{preference.mode === "color" && preference.color === preset.color && <Check size={16} aria-hidden="true" />}<span>{preset.name}</span></button>)}</div>
          <label className="appearance-custom">自选背景底色<input type="color" disabled={busy} aria-label="自选背景颜色" value={preference.color ?? "#4675a3"} onChange={event => chooseBackground(event.target.value)} /></label></div>
        {(error || notice || busy) && <div className={`background-feedback ${error ? "is-error" : ""}`} role={error ? "alert" : "status"}>{error || (busy ? "正在安全读取并保存图片，原来的背景会保留到成功为止。" : notice)}</div>}
        <footer><button type="button" className="appearance-reset" disabled={busy} onClick={() => { setError(""); choosePreference({ mode: "color", dim: 24, chatTransparency: 55 }); }}><RotateCcw size={14} aria-hidden="true" />恢复默认背景</button><button type="button" className="primary" onClick={() => setOpen(false)}>完成</button></footer>
      </section>
    </ModalPanel>}
  </>;
}
