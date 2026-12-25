import { useEffect, useState, type ReactNode } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { Field, SelectInput, Toggle } from './fields.tsx'
import { TraceManager } from './TraceManager.tsx'
import {
  DEFAULT_WORKLIST_BUDGET_TOKENS,
  DEFAULT_WORKLIST_EPOCH_TARGET_TOKENS, DEFAULT_AUTOFOLD_KEEP_RECENT_PAIRS, DEFAULT_COMPRESS_REQUEST,
} from '../core/defaults.ts'

export interface DeveloperSettings {
  taskContract: string
  recordTraces: boolean
  traceDir: string
  outputRepairs: boolean
  guards: boolean
  compressRequest: boolean
  /** File editing mode; edits `editMode` in the Host schema. */
  editMode: 'tolerant' | 'literal'
  /** Context management mode; edits `historyMode` in the Host schema. */
  historyMode: 'auto-fold' | 'full'
  worklistBudgetTokens: number
  worklistEpochTargetTokens: number
  worklistKeepRecentPairs: number
}

export const DEVELOPER_DEFAULTS: DeveloperSettings = {
  taskContract: '',
  recordTraces: true,
  traceDir: '',
  outputRepairs: true,
  guards: true,
  compressRequest: DEFAULT_COMPRESS_REQUEST,
  editMode: 'tolerant',
  historyMode: 'auto-fold',
  worklistBudgetTokens: DEFAULT_WORKLIST_BUDGET_TOKENS,
  worklistEpochTargetTokens: DEFAULT_WORKLIST_EPOCH_TARGET_TOKENS,
  worklistKeepRecentPairs: DEFAULT_AUTOFOLD_KEEP_RECENT_PAIRS,
}

function DirInput(props: { value: string; disabled: boolean; onSave: (value: string) => void }) {
  const [text, setText] = useState(props.value)
  useEffect(() => setText(props.value), [props.value])
  return (
    <span className="rwkv-dir">
      <Input
        value={text} disabled={props.disabled} spellCheck={false} autoComplete="off"
        placeholder="留空：存在会话目录里"
        onChange={event => setText(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') props.onSave(text.trim()) }}
      />
      <Button size="sm" variant="outline" disabled={props.disabled || text.trim() === props.value} onClick={() => props.onSave(text.trim())}>保存</Button>
    </span>
  )
}

/**
 * A number the Host validates, so it is edited as text and written on blur or
 * Enter: a half-typed value would otherwise be saved and refused.
 */
function NumberField(props: { value: number; onSave: (value: number) => void; disabled: boolean; min?: number }) {
  const [text, setText] = useState(String(props.value))
  useEffect(() => setText(String(props.value)), [props.value])
  const minVal = props.min ?? 1
  const commit = () => {
    const parsed = Number(text)
    if (text.trim() === '' || !Number.isInteger(parsed) || parsed < minVal) {
      setText(String(props.value))
      return
    }
    if (parsed !== props.value) props.onSave(parsed)
  }
  return (
    <Input
      inputMode="numeric" value={text} disabled={props.disabled} placeholder={String(props.value)}
      onChange={event => setText(event.target.value)} onBlur={commit}
      onKeyDown={event => { if (event.key === 'Enter') commit() }}
    />
  )
}

const EDIT_MODE_HINT: Record<DeveloperSettings['editMode'], string> = {
  tolerant: '自动对齐缩进空行并做语法检查。',
  literal: '原样精确匹配，不做容错与检查。',
}

const HISTORY_MODE_HINT: Record<DeveloperSettings['historyMode'], string> = {
  'auto-fold': '上下文超出预算时，自动压缩较早的工具输出。',
  full: '保留全部历史原文，不做压缩。',
}

export function DeveloperCard(props: {
  showDeveloper: boolean
  settings: DeveloperSettings
  disabled: boolean
  write: (field: string, value: unknown) => Promise<boolean>
}): ReactNode {
  const { settings, disabled, write } = props
  const [contract, setContract] = useState<string>()
  const [manage, setManage] = useState(false)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const set = async (field: keyof DeveloperSettings, value: unknown) => {
    setBusy(true)
    await write(field, value)
    setBusy(false)
  }
  const off = disabled || busy
  const { historyMode } = settings
  return (
    <>
      <div>
        <Toggle
          label="在本地保存运行轨迹" checked={settings.recordTraces} disabled={off} onChange={value => { void set('recordTraces', value) }}
          hint="包含提示词和模型原始输出。关闭后仅在内存中保留新轨迹，已有文件不会删除。"
        />
        {settings.recordTraces ? (
          <details className="rwkv-location">
            <summary className="rwkv-summary">保存位置</summary>
            <label className="rwkv-field">
              <span className="rwkv-label">自定义目录</span>
              <DirInput value={settings.traceDir} disabled={off} onSave={value => { void set('traceDir', value) }} />
            </label>
          </details>
        ) : null}
      </div>
      {props.showDeveloper ? (
        <div>
          <button
            type="button" className="rwkv-head rwkv-developer-head" aria-expanded={open}
            onClick={() => setOpen(value => !value)}
          >
            <span className="rwkv-identity">
              <span className="rwkv-chevron" aria-hidden="true" />
              <span className="rwkv-name">开发者选项</span>
            </span>
            <span className="rwkv-meta">{!settings.guards || !settings.outputRepairs ? '部分保护已关闭' : settings.taskContract ? '已启用补充规则' : ''}</span>
          </button>
          {open ? (
            <div className="rwkv-developer-body">
              <p className="rwkv-hint">模式和开关修改后立即生效。</p>
              <div className="rwkv-grid">
                <Field label="文件编辑模式" hint={EDIT_MODE_HINT[settings.editMode]}>
                  <SelectInput value={settings.editMode} disabled={off}
                    options={[['tolerant', '容错编辑（默认）'], ['literal', '精确编辑']]}
                    onChange={value => { if (value) void set('editMode', value) }} />
                </Field>
                <Field label="上下文管理模式" hint={HISTORY_MODE_HINT[historyMode]}>
                  <SelectInput value={historyMode} disabled={off}
                    options={[['auto-fold', '自动折叠（默认）'], ['full', '完整对话']]}
                    onChange={value => { if (value) void set('historyMode', value) }} />
                </Field>
              </div>
              {historyMode === 'auto-fold' ? (
                <details className="rwkv-details">
                  <summary className="rwkv-summary">折叠参数</summary>
                  <div className="rwkv-grid3">
                    <Field label="回落水位 (token)" hint="压缩早期输出后的目标长度">
                      <NumberField value={settings.worklistEpochTargetTokens} min={0} disabled={off}
                        onSave={value => { void set('worklistEpochTargetTokens', value) }} />
                    </Field>
                    <Field label="单轮上限 (token)" hint="超出后压缩早期输出">
                      <NumberField value={settings.worklistBudgetTokens} disabled={off}
                        onSave={value => { void set('worklistBudgetTokens', value) }} />
                    </Field>
                    <Field label="保留最近步数" hint="折叠时保留的原文步数">
                      <NumberField value={settings.worklistKeepRecentPairs} min={0} disabled={off}
                        onSave={value => { void set('worklistKeepRecentPairs', value) }} />
                    </Field>
                  </div>
                </details>
              ) : null}
              <Toggle
                label="修正模型输出" checked={settings.outputRepairs} disabled={off} onChange={value => { void set('outputRepairs', value) }}
                hint="自动修格式、工具名与参数。"
              />
              <Toggle
                label="插件修复" checked={settings.guards} disabled={off} onChange={value => { void set('guards', value) }}
                hint="格式重问、防重复调用与强制收尾。"
              />
              <Toggle
                label="长请求 Gzip 压缩" checked={settings.compressRequest} disabled={off} onChange={value => { void set('compressRequest', value) }}
                hint="请求体 ≥ 4 KB 时启用 gzip（level 1）压缩，需网关或后端支持解压。"
              />
              <label className="rwkv-field">
                <span className="rwkv-label">实验用补充规则</span>
                <textarea className="rwkv-input" value={contract ?? settings.taskContract} disabled={off}
                  onChange={event => setContract(event.target.value)} placeholder="留空时不追加系统提示词" />
                <span className="rwkv-hint">规则会追加到系统提示词末尾。正式评测请留空。</span>
              </label>
              <Button size="sm" variant="outline"
                disabled={off || contract === undefined || contract === settings.taskContract}
                onClick={async () => {
                  if (contract === undefined) return
                  if (await write('taskContract', contract)) setContract(undefined)
                }}>保存补充规则</Button>
              <Button size="sm" variant="ghost" aria-expanded={manage} onClick={() => setManage(value => !value)}>
                {manage ? '收起轨迹管理' : '管理与导出轨迹'}
              </Button>
              {manage ? <TraceManager recording={settings.recordTraces} /> : null}
            </div>
          ) : null}
        </div>
      ) : settings.taskContract || !settings.guards || !settings.outputRepairs ? (
        <p className="rwkv-hint">有自定义规则或保护设置正在生效。打开 DSH「显示代码工作视图」可检查这些设置。</p>
      ) : null}
    </>
  )
}
