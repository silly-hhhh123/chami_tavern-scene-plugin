// Pure restore policy. No network or user-storage access in this module.
export const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const secret = /^(?:api[_-]?key|.*token|password|secret|authorization|customHeaders|cookie)$/i;
const resource = new Set(['i2iBase64', 'vibeImages', 'worldBooks', 'tagRefs', 'workflows', 'loraPresets']);
const connection = new Set(['apiUrl', 'url', 'proxyUrl', 'channel', 'githubRepo', 'activeApiPreset', 'activePreset']);
const namedLibraries = new Set(['apiPresets', 'presets']);
const own = (o,k) => Object.prototype.hasOwnProperty.call(o || {}, k);
export function hasCredential(value) {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key,v]) => secret.test(key) ? Boolean(v && (typeof v !== 'object' || Object.keys(v).length)) : hasCredential(v));
}
export function restoreValue(defaults, current, field = '') {
  if (secret.test(field) || resource.has(field)) return clone(current);
  if (Array.isArray(defaults)) {
    const previous = Array.isArray(current) ? current : [];
    if (namedLibraries.has(field)) {
      const identity = x => x?.name ?? x?.id;
      const result = defaults.map(x => restoreValue(x, previous.find(y => identity(y) === identity(x))));
      return result.concat(previous.filter(x => !defaults.some(y => identity(x) === identity(y))).map(clone));
    }
    return clone(defaults);
  }
  if (defaults && typeof defaults === 'object') {
    const previous = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
    const result = clone(previous);
    for (const [key, value] of Object.entries(defaults)) {
      // A retained credential must never be silently sent to a different host.
      if (connection.has(key) && hasCredential(previous) && own(previous,key)) continue;
      const next = restoreValue(value, previous[key], key);
      if (next !== undefined) result[key] = next;
    }
    return result;
  }
  return clone(defaults);
}
export function validateDefaults(d) {
  if (d?.schema !== 1 || d.pluginVersion !== '1.2.3' || !d.api?.image_gen_settings || !d.files?.['tsp-plugin-settings.json'] || !d.stores) throw Error('默认设置快照不完整');
  function scan(v) {
    if (Array.isArray(v)) return v.forEach(scan);
    if (!v || typeof v !== 'object') return;
    for (const [k,x] of Object.entries(v)) {
      if (['__proto__','constructor','prototype'].includes(k) || secret.test(k)) throw Error('默认快照包含不允许的字段');
      scan(x);
    }
  }
  scan(d);
}
export function makeTarget(defaults, before) {
  validateDefaults(defaults);
  const target = {api:{}, files:{}, stores:{}};
  for (const [k,v] of Object.entries(defaults.api)) target.api[k] = restoreValue(v,before.api[k]?.value);
  for (const [k,v] of Object.entries(defaults.files)) target.files[k] = restoreValue(v,before.files[k]);
  target.stores.ai_presets = restoreValue(defaults.stores.ai_presets,before.stores.ai_presets,'presets');
  target.stores.regex_rules = clone(defaults.stores.regex_rules);
  // Keep the two representations of AI settings in agreement on next startup.
  target.files['tsp-plugin-settings.json'].settings.image_gen_settings = restoreValue(defaults.api.image_gen_settings,before.files['tsp-plugin-settings.json']?.settings?.image_gen_settings);
  target.files['tsp-plugin-settings.json'].settings.image_storage_settings = restoreValue(defaults.api.image_storage_settings,before.files['tsp-plugin-settings.json']?.settings?.image_storage_settings);
  for (const key of Object.keys(target.files['tsp-plugin-settings.json'].settings.advanced_settings)) {
    if (own(target.api,key)) target.files['tsp-plugin-settings.json'].settings.advanced_settings[key] = clone(target.api[key]);
  }
  target.api.ai_processor_settings.presets = restoreValue(defaults.stores.ai_presets,before.api.ai_processor_settings?.value?.presets,'presets');
  target.files['prompt_optimization.json'].aiProcessing.settings = restoreValue(defaults.api.ai_processor_settings,before.files['prompt_optimization.json']?.aiProcessing?.settings);
  target.files['prompt_optimization.json'].aiProcessing.presets = restoreValue(defaults.stores.ai_presets,before.files['prompt_optimization.json']?.aiProcessing?.presets,'presets');
  target.files['prompt_optimization.json'].aiProcessing.regexRules = clone(target.stores.regex_rules);
  return target;
}
// Include the failing step in rollback: it may have persisted before reporting an error.
export async function transact(steps) {
  const attempted = [];
  try {
    for (const step of steps) { attempted.push(step); await step.apply(); }
  } catch (error) {
    const failed = [];
    for (const step of attempted.reverse()) {
      try { await step.undo(); } catch { failed.push(step.name); }
    }
    const failure = new Error(failed.length ? '恢复失败，部分回滚未完成：'+failed.join('、')+'。请勿保存设置，保留窗口以便检查。' : '恢复失败，已回滚本次修改。');
    failure.cause = error;
    failure.rollbackFailed = failed;
    throw failure;
  }
}
