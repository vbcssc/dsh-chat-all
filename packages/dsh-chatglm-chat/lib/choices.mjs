/**
 * ChatGLM 网页对话的模型与思考强度选项。
 *
 * 2026-12 从页面加载的 GET /chatglm/agent-api/operation/detail?tag=available_models_v2
 * 的 agent_model 配置以及 POST /chatglm/agent-api/chat/stream 请求体确认：
 * selected_model 是 glm-5.3 / glm-5.3-flash，reasoning_effort 是 low / high / max。
 * 这里集中保存 API 值与界面显示名的映射，配置、工具参数、CLI 和桥接共用同一份。
 */

export const MODEL_CHOICES = Object.freeze([
  Object.freeze({ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' }),
  Object.freeze({ id: 'glm-5.3', name: 'GLM-5.3' }),
])

export const REASONING_EFFORT_CHOICES = Object.freeze([
  Object.freeze({ value: 'low', name: '快速', description: '' }),
  Object.freeze({ value: 'high', name: '深度', description: '处理复杂任务' }),
  Object.freeze({ value: 'max', name: '极致', description: '全力推理，耗时更长' }),
])

function canonicalKey(value) {
  return String(value).trim().toLowerCase().replace(/[\s_]+/g, '-')
}

/**
 * 把模型 id、显示名或 flash 简写解析成页面使用的选项。
 * undefined / null / 空白字符串表示未指定，返回 null；未知值直接抛错。
 * @param {unknown} value
 * @returns {{id:string,name:string}|null}
 */
export function resolveModelChoice(value) {
  if (value === undefined || value === null) return null
  const raw = String(value).trim()
  if (!raw) return null
  const key = canonicalKey(raw)
  if (key === 'flash') return MODEL_CHOICES[0]
  const hit = MODEL_CHOICES.find((m) => canonicalKey(m.id) === key)
  if (hit) return hit
  throw new Error('不支持的 ChatGLM 模型「' + raw + '」。可选：GLM-5.3-Flash（glm-5.3-flash）、GLM-5.3（glm-5.3）。')
}

/**
 * 把思考强度 API 值或界面中文名解析成选项。未指定返回 null；未知值直接抛错。
 * @param {unknown} value
 * @returns {{value:string,name:string,description:string}|null}
 */
export function resolveReasoningEffort(value) {
  if (value === undefined || value === null) return null
  const raw = String(value).trim()
  if (!raw) return null
  const key = raw.toLowerCase()
  const hit = REASONING_EFFORT_CHOICES.find((e) => e.value === key || e.name === raw)
  if (hit) return hit
  throw new Error('不支持的 ChatGLM 思考强度「' + raw + '」。可选：low（快速）、high（深度）、max（极致）。')
}

/** 把页面按钮上读到的显示名映射回稳定的 API 值；未知显示名保留原文，避免编造支持项。 */
export function canonicalModelName(name) {
  const raw = String(name || '').trim()
  const hit = MODEL_CHOICES.find((m) => m.name.toLowerCase() === raw.toLowerCase())
  return hit ? hit.id : raw
}

export function canonicalEffortName(name) {
  const raw = String(name || '').trim()
  const hit = REASONING_EFFORT_CHOICES.find((e) => e.name === raw)
  return hit ? hit.value : raw
}

export function modelDisplayName(id) {
  const raw = String(id || '').trim()
  return MODEL_CHOICES.find((m) => m.id === raw.toLowerCase())?.name || raw
}

export function effortDisplayName(value) {
  const raw = String(value || '').trim()
  return REASONING_EFFORT_CHOICES.find((e) => e.value === raw.toLowerCase())?.name || raw
}
