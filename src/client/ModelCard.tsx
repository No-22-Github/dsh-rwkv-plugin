// Model list cards and inline model editor for `RwkvSettings.tsx`.

import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useEffect, useState } from 'react'
import type { ThinkingMode } from '../core/thinking.ts'
import { AdapterPicker } from './AdapterPicker.tsx'
import { ComboInput, EditorActions, Field, HeadersInput, NumberInput, SelectInput, TextInput } from './fields.tsx'
import { Segment } from './Segment.tsx'
import { StatePicker, useServerModels } from './StatePicker.tsx'
import { formatModelThinkingBadge, THINKING_MODE_OPTIONS, thinkingUsesHistoryToggle } from './thinking-labels.ts'
import { isHttpUrl, normalizeBaseURL } from './url.ts'

export interface ModelDraft {
  id: string
  name?: string
  backend: 'lightning' | 'irwkv' | 'openai'
  baseURL: string
  model: string
  apiKey?: string
  headers?: Record<string, string>
  contextWindow?: number
  stateId?: string
  adapterId?: string
  /** Legacy form of adapterId, rewritten on save. */
  adapter?: { id?: string }
  thinking?: ThinkingMode
  historyEmptyThink?: boolean
}

export const BLANK_MODEL: ModelDraft = { id: '', backend: 'lightning', baseURL: '', model: '', contextWindow: 32768 }

const BACKEND_LABEL = { lightning: 'rwkv_lightning', irwkv: 'iRWKV', openai: 'OpenAI Chat' } as const

/** Drops blank optional fields so the Host schema sees absent values, not empty strings. */
export function cleanModel(model: ModelDraft): ModelDraft {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(model)) {
    if (value === '' || value === undefined) continue
    if (model.backend !== 'lightning' && ['stateId', 'adapterId', 'adapter'].includes(key)) continue
    if (key === 'adapter') {
      const id = (value as { id?: unknown }).id
      if (typeof id === 'string' && id !== '' && !model.adapterId) result.adapterId = id
      continue
    }
    if (key === 'headers' && Object.keys(value as object).length === 0) continue
    result[key] = value
  }
  if (model.backend === 'openai' && model.thinking !== 'off') result.thinking = 'auto'
  return result as unknown as ModelDraft
}

function modelFailure(model: ModelDraft, others: readonly ModelDraft[]): string | undefined {
  if (!model.id.trim()) return '请填写模型 ID'
  if (!/^[A-Za-z0-9][\w.-]*$/.test(model.id.trim())) return '模型 ID 只能包含字母、数字、点、下划线和连字符'
  if (others.some(other => other.id === model.id.trim())) return `已有一个模型叫 ${model.id}`
  if (!isHttpUrl(normalizeBaseURL(model.baseURL))) return '服务地址需要是 IP:端口 或 http(s) 地址'
  if (!model.model.trim()) return '请填写上游模型 ID'
  return undefined
}

export function ModelEditor(props: {
  initial: ModelDraft
  others: readonly ModelDraft[]
  globalHistoryEmptyThink?: boolean
  disabled: boolean
  onCancel: () => void
  onSave: (model: ModelDraft) => Promise<boolean>
}) {
  const [draft, setDraft] = useState<ModelDraft>(props.initial)
  const [idLinked, setIdLinked] = useState(props.initial.id === '' || props.initial.id === props.initial.model)
  const [nameLinked, setNameLinked] = useState(!props.initial.name || props.initial.name === props.initial.model)
  const [modelLinked, setModelLinked] = useState(props.initial.model === '')
  const [touched, setTouched] = useState(false)
  const [headersError, setHeadersError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>()
  const set = <K extends keyof ModelDraft>(key: K, value: ModelDraft[K]) => {
    setDraft(current => ({ ...current, [key]: value }))
    setTouched(true)
    setFailure(undefined)
  }
  const setUpstream = (value: string, byHand = true) => {
    if (byHand) setModelLinked(value.trim() === '')
    setDraft(current => ({
      ...current,
      model: value,
      ...idLinked ? { id: value.trim() } : {},
      ...nameLinked ? { name: value.trim() } : {},
    }))
    setTouched(true)
    setFailure(undefined)
  }
  const lightning = draft.backend === 'lightning'
  const connection = { baseURL: normalizeBaseURL(draft.baseURL), apiKey: draft.apiKey, headers: draft.headers }
  const server = useServerModels(connection)
  useEffect(() => {
    const first = server.models?.[0]
    if (modelLinked && first !== undefined && first !== draft.model) setUpstream(first, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server.models, modelLinked])
  const modelHint = server.loading ? '正在向服务器查询模型…'
    : server.error ? `没能取到模型列表：${server.error}`
    : server.models === undefined ? '填好服务地址后会自动从服务器读取'
    : server.models.length === 0 ? '服务器没有列出模型'
    : server.models.includes(draft.model.trim()) ? undefined
    : `服务器上的模型：${server.models.join('、')}`
  const disabled = props.disabled || busy
  const invalid = modelFailure(draft, props.others) ?? headersError
  const save = async () => {
    setBusy(true)
    const ok = await props.onSave(cleanModel({ ...draft, id: draft.id.trim(), baseURL: normalizeBaseURL(draft.baseURL), model: draft.model.trim() }))
    setBusy(false)
    if (!ok) setFailure('草稿已保留，请检查页面提示')
  }
  return (
    <div className="rwkv-editor">
      <div className="rwkv-editor-head">
        <span className="rwkv-editor-title">{draft.name || draft.id || '新模型'}</span>
        <span className="rwkv-editor-sub">rwkv/{draft.id || '…'}</span>
      </div>
      <Field label="后端" hint={draft.backend === 'openai' ? '使用 /v1/chat/completions，工具调用沿用插件协议。' : undefined}>
        <Segment label="后端"
          value={draft.backend} disabled={disabled}
          options={[['lightning', 'rwkv_lightning CUDA'], ['irwkv', 'iRWKV（vLLM）'], ['openai', 'OpenAI Chat']] as const}
          onChange={value => set('backend', value)}
        />
      </Field>
      <div className="rwkv-grid">
        <Field label="服务地址"><TextInput value={draft.baseURL} disabled={disabled} placeholder={draft.backend === 'openai' ? 'https://api.openai.com/v1' : '100.64.0.8:8060'} onChange={value => set('baseURL', value)} /></Field>
        <Field label={lightning ? '密码' : 'API 密钥'}><TextInput type="password" value={draft.apiKey} disabled={disabled} placeholder="留空表示不需要" onChange={value => set('apiKey', value)} /></Field>
        <Field label="上游模型 ID" hint={modelHint}>
          <ComboInput value={draft.model} options={server.models ?? []} disabled={disabled} placeholder="自动从服务器读取" align="end" onChange={value => setUpstream(value)} />
        </Field>
        <Field label="模型 ID"><TextInput value={draft.id} disabled={disabled} placeholder="默认同上游模型 ID" onChange={value => { setIdLinked(value.trim() === ''); set('id', value) }} /></Field>
        <Field label="显示名"><TextInput value={draft.name} disabled={disabled} placeholder="默认同上游模型 ID" onChange={value => { setNameLinked(value.trim() === ''); set('name', value) }} /></Field>
      </div>
      {lightning ? (
        <details className="rwkv-details">
          <summary className="rwkv-summary">
            State 与 Adapter{draft.stateId ? ' · 已选 State' : ''}{draft.adapterId || draft.adapter?.id ? ' · 已选 Adapter' : ''}
          </summary>
          <div className="rwkv-details-body">
            <StatePicker
              connection={connection}
              value={draft.stateId} disabled={disabled}
              onChange={id => set('stateId', id)}
            />
            <AdapterPicker
              connection={connection}
              value={draft.adapterId ?? draft.adapter?.id} disabled={disabled}
              onChange={id => {
                set('adapterId', id)
                set('adapter', undefined)
              }}
            />
          </div>
        </details>
      ) : null}
      <details className="rwkv-details">
        <summary className="rwkv-summary">模型覆盖与请求头</summary>
        <div className="rwkv-details-body">
          <div className="rwkv-grid">
            <Field label="上下文窗口"><NumberInput value={draft.contextWindow} disabled={disabled} placeholder="32768" onChange={value => set('contextWindow', value)} /></Field>
            <Field label="思考">
              <SelectInput
                value={draft.backend === 'openai' && draft.thinking !== 'off' ? '' : draft.thinking ?? ''} disabled={disabled}
                options={draft.backend === 'openai' ? [['', '自动识别'], ['off', '关闭']] : [['', '跟随运行参数'], ...THINKING_MODE_OPTIONS]}
                onChange={value => set('thinking', (value || undefined) as ThinkingMode | undefined)}
              />
            </Field>
            {thinkingUsesHistoryToggle(draft.thinking) ? (
              <Field
                label="历史步骤思考"
                hint={draft.thinking === 'auto' && (draft.historyEmptyThink ?? props.globalHistoryEmptyThink) === true
                  ? '当前会继承全局「历史空思考」，易锁死 0 思考；自适应模式建议改为「完整思考」。'
                  : undefined}
              >
                <SelectInput
                  value={draft.historyEmptyThink === undefined ? '' : draft.historyEmptyThink ? 'on' : 'off'} disabled={disabled}
                  options={[['', '跟随运行参数'], ['on', '历史空思考（老微调推荐）'], ['off', '完整思考']] as const}
                  onChange={value => set('historyEmptyThink', value === '' ? undefined : value === 'on')}
                />
              </Field>
            ) : null}
            <Field label="额外请求头（JSON）" wide>
              <HeadersInput value={draft.headers} disabled={disabled} onChange={(value, error) => { setHeadersError(error); if (!error) set('headers', value) }} />
            </Field>
          </div>
        </div>
      </details>
      <EditorActions
        error={failure ?? (touched ? invalid : undefined)} busy={busy}
        canSave={!disabled && invalid === undefined}
        onCancel={props.onCancel} onSave={() => { void save() }}
      />
    </div>
  )
}

export function ModelCard(props: {
  model: ModelDraft
  globalHistoryEmptyThink?: boolean
  editing: boolean
  others: readonly ModelDraft[]
  disabled: boolean
  onEdit: () => void
  onClose: () => void
  onSave: (model: ModelDraft) => Promise<boolean>
  onRemove: () => Promise<boolean>
}) {
  const { model } = props
  const [confirming, setConfirming] = useState(false)
  const stateId = model.backend === 'lightning' ? model.stateId : undefined
  const adapterId = model.backend === 'lightning' ? (model.adapterId ?? model.adapter?.id) : undefined
  return (
    <li>
      <div className="rwkv-head">
        <span className="rwkv-identity">
          <span className="rwkv-name">{model.name || model.id}</span>
          {stateId ? <span className="rwkv-dot" title={`state ${stateId}`} /> : null}
          {adapterId ? <span className="rwkv-dot" title={`adapter ${adapterId}`} /> : null}
        </span>
        <span className="rwkv-meta">
          {BACKEND_LABEL[model.backend]}
          {model.model !== (model.name || model.id) ? ` · ${model.model}` : ''}
          {stateId ? ` · state ${stateId}` : ''}
          {adapterId ? ` · adapter ${adapterId}` : ''}
          {formatModelThinkingBadge(model.thinking, model.historyEmptyThink, props.globalHistoryEmptyThink)}
        </span>
        <span className="rwkv-actions">
          {props.editing ? null : confirming ? (
            <>
              <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>取消</Button>
              <Button size="sm" variant="outline" className="rwkv-danger" disabled={props.disabled} onClick={() => { void props.onRemove() }}>确认删除</Button>
            </>
          ) : (
            <>
              <Button size="sm" variant="ghost" disabled={props.disabled} onClick={() => setConfirming(true)}>删除</Button>
              <Button size="sm" variant="outline" disabled={props.disabled} onClick={props.onEdit}>编辑</Button>
            </>
          )}
        </span>
      </div>
      {props.editing ? <ModelEditor initial={model} others={props.others} globalHistoryEmptyThink={props.globalHistoryEmptyThink} disabled={props.disabled} onCancel={props.onClose} onSave={props.onSave} /> : null}
    </li>
  )
}
