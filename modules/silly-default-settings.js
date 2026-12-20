import { getRequestHeaders, saveSettings, isGenerating } from '../../../../../script.js';
import { clone, makeTarget, transact, validateDefaults } from './silly-defaults-core.mjs';

const FILES = ['tsp-plugin-settings.json','prompt_optimization.json','tavern_scene.json','other_preset.json','tsp-plugin-phone.json'];
const STORES = ['ai_presets','regex_rules'];
let busy = false;
const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);
async function readFile(name) {
  const response = await fetch('/user/files/'+name, {cache:'no-store',headers:getRequestHeaders()});
  if (response.status === 404) return null;
  if (!response.ok) throw Error('读取配置失败：'+name);
  return response.json();
}
async function writeFile(name, value) {
  if (!FILES.includes(name)) throw Error('不允许的配置文件');
  let response;
  if (value === null) {
    response = await fetch('/api/files/delete', {method:'POST',headers:getRequestHeaders(),body:JSON.stringify({path:'user/files/'+name})});
  } else {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    response = await fetch('/api/files/upload', {method:'POST',headers:getRequestHeaders(),body:JSON.stringify({name,data:btoa(binary)})});
  }
  if ((!response.ok && !(value === null && response.status === 404)) || !equal(await readFile(name),value)) throw Error('写入配置失败：'+name);
}
async function writeStores(db, values) {
  await new Promise((resolve,reject) => {
    const tx = db.transaction(STORES,'readwrite');
    tx.oncomplete = resolve;
    tx.onabort = () => reject(Error('数据库设置保存失败'));
    tx.onerror = () => {};
    try {
      for (const name of STORES) {
        const store = tx.objectStore(name);
        store.clear();
        for (const row of values[name]) store.put(row);
      }
    } catch (e) { tx.abort(); reject(e); }
  });
}
function confirmRestore() {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.id = 'silly-scene-defaults-confirm';
    dialog.style.cssText = 'max-width:520px;width:90%;padding:24px;border:1px solid #7183ad;border-radius:12px;background:#24293e;color:#eee;z-index:2147483647;line-height:1.7;';
    dialog.innerHTML = '<h3>恢复全部默认设置？</h3><p>将恢复整个酒馆场景插件的设置，不限于当前页。当前未保存的修改会被放弃。</p><p>默认值为本版本内置的定制配置。API 密钥及其配套连接地址、聊天、图片、角色和已保存的资源库不会被删除。</p><p>恢复完成后将自动重新加载软件界面。</p><div style="display:flex;justify-content:flex-end;gap:12px"><button type="button" data-cancel>取消</button><button type="button" data-restore>恢复全部默认设置</button></div>';
    const done = value => { dialog.close(); dialog.remove(); resolve(value); };
    dialog.querySelector('[data-cancel]').onclick = () => done(false);
    dialog.querySelector('[data-restore]').onclick = () => done(true);
    dialog.addEventListener('cancel',e => { e.preventDefault(); done(false); });
    document.body.append(dialog);
    dialog.showModal();
    dialog.querySelector('[data-cancel]').focus();
  });
}
function assertIdle(ctx) {
  const gen = ctx.modules.get('imageGen');
  // isGenerationInProgress is the plugin's cached host-event flag and can be stale.
  if (isGenerating() || gen?.isGenerating || gen?.isAiGenerating || gen?.generationQueue?.length || ctx.modules.get('aiProcessor')?.batchQueue?.length) throw Error('请等待当前生图或 AI 处理结束后再恢复设置。');
}
async function restore(panel) {
  if (busy) return;
  busy = true;
  let overlay;
  try {
    assertIdle(panel.ctx);
    // The host rewrites extension modules to blob URLs, so import.meta.url is not an asset base.
    const response = await fetch('/scripts/extensions/third-party/chami_tavern-scene-plugin/modules/silly-default-settings.json',{cache:'no-store'});
    if (!response.ok) throw Error('无法读取内置默认设置，未修改任何配置。');
    const defaults = await response.json();
    validateDefaults(defaults);
    if (Object.keys(defaults.files).some(k=>!FILES.includes(k))) throw Error('默认文件范围无效');
    if (!await confirmRestore()) return;
    assertIdle(panel.ctx);
    overlay = document.createElement('dialog');
    overlay.textContent = '正在恢复全部默认设置，请勿关闭软件…';
    overlay.style.cssText = 'padding:24px;background:#24293e;color:white;border-radius:10px';
    overlay.addEventListener('cancel',e=>e.preventDefault());
    document.body.append(overlay); overlay.showModal();
    const ctx = panel.ctx;
    const before = {api:{},files:{},stores:{}};
    const keys = new Set(await ctx.api.listValues());
    for (const key of Object.keys(defaults.api)) before.api[key] = {exists:keys.has(key),value:clone(await ctx.api.getValue(key))};
    for (const name of FILES) before.files[name] = await readFile(name);
    for (const name of STORES) before.stores[name] = await ctx.db.getAll(name);
    const target = makeTarget(defaults,before);
    async function setApi(key,value,remove = false) {
      const ok = remove ? await ctx.api.deleteValue(key) : await ctx.api.setValue(key,value);
      if (ok === false || (!remove && !equal(await ctx.api.getValue(key),value))) throw Error('本地设置保存失败');
    }
    const steps = FILES.map(name=>({name,apply:()=>writeFile(name,target.files[name]),undo:()=>writeFile(name,before.files[name])}));
    steps.push({name:'AI 配置数据库',apply:()=>writeStores(ctx.db.db,target.stores),undo:()=>writeStores(ctx.db.db,before.stores)});
    for (const [key,value] of Object.entries(target.api)) steps.push({name:key,apply:()=>setApi(key,value),undo:()=>setApi(key,before.api[key].value,!before.api[key].exists)});
    if (globalThis.extension_settings?.[ctx.api.PLUGIN_KEY]) {
      const persist = async () => { if (!await saveSettings()) throw Error('全局设置保存失败'); };
      steps.unshift({name:'回滚持久化',apply:async()=>{},undo:persist});
      steps.push({name:'全局设置持久化',apply:persist,undo:async()=>{}});
    }
    await transact(steps);
    // Do not call the old panel's save/close path: its controls contain stale values.
    overlay.textContent = '已恢复全部默认设置，正在重新加载…';
    window.location.reload();
  } catch (error) {
    panel.ctx.helpers.showToast(error.message || '恢复失败，未能完成。','error');
  } finally {
    overlay?.remove();
    busy = false;
  }
}
function label(panel) {
  const button = panel.modalEl?.querySelector('#tsp-settings-reset') || document.getElementById('tsp-settings-reset');
  if (button) { button.textContent = '恢复全部默认设置'; button.title = '恢复整个场景插件的定制默认设置，保留密钥和用户资料'; }
}
export function installSillyDefaults(SettingsPanel) {
  const p = SettingsPanel.prototype;
  if (p._sillyDefaultsInstalled) return;
  p._sillyDefaultsInstalled = true;
  const render = p.renderModalAndMount;
  p.renderModalAndMount = function(...args) {
    const result = render.apply(this,args);
    label(this);
    if (result?.then) return result.then(value=>{label(this);return value;});
    return result;
  };
  p._resetCurrentTab = function() { return restore(this); };
}
