import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useState } from 'react'
import {
  AGENT_FAST_SAMPLING,
  DEFAULT_ANSWER_MAX_TOKENS,
  DEFAULT_DECISION_MAX_TOKENS,
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_MAX_STEPS,
  DEFAULT_PROTOCOL_RETRIES,
  type SamplingDefaults,
} from '../core/defaults.ts'
import {
  DEFAULT_HISTORY_EMPTY_THINK,
  DEFAULT_HISTORY_THINK_MAX_TOKENS,
  DEFAULT_KEEP_COMPLETED_TURN_REASONING,
  DEFAULT_THINKING,
  THINKING_SPEC,
  type ThinkingMode,
} from '../core/thinking.ts'
import { Check, EditorActions, Field, NumberInput, same } from './fields.tsx'
import { Segment } from './Segment.tsx'
import { formatRunThinkingSummary, HISTORY_THINK_OPTIONS, THINKING_MODE_OPTIONS } from './thinking-labels.ts'

export interface RunSettings {
  thinking: ThinkingMode
  historyEmptyThink: boolean
  keepCompletedTurnReasoning: boolean
  historyThinkMaxTokens: number
  maxSteps: number
  maxConsecutiveFailures: number
  protocolRetries: number
  decisionMaxTokens: number
  answerMaxTokens: number
  sampling: SamplingDefaults
  loopGuard: boolean
  currentDate: boolean
}

export const RUN_DEFAULTS: RunSettings = {
  thinking: DEFAULT_THINKING,
  historyEmptyThink: DEFAULT_HISTORY_EMPTY_THINK,
  keepCompletedTurnReasoning: DEFAULT_KEEP_COMPLETED_TURN_REASONING,
  historyThinkMaxTokens: DEFAULT_HISTORY_THINK_MAX_TOKENS,
  maxSteps: DEFAULT_MAX_STEPS,
  maxConsecutiveFailures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
  protocolRetries: DEFAULT_PROTOCOL_RETRIES,
  decisionMaxTokens: DEFAULT_DECISION_MAX_TOKENS,
  answerMaxTokens: DEFAULT_ANSWER_MAX_TOKENS,
  sampling: AGENT_FAST_SAMPLING,
  loopGuard: true,
  currentDate: true,
}

export const RUN_FIELDS = Object.keys(RUN_DEFAULTS) as (keyof RunSettings)[]
export function runSummary(run: RunSettings): string {
  const sampling = same(run.sampling, AGENT_FAST_SAMPLING) ? '推荐采样' : `T ${run.sampling.temperature} · top_p ${run.sampling.topP}`
  return `${formatRunThinkingSummary(run.thinking, run.historyEmptyThink)} · 每轮 ${run.maxSteps} 步 · ${sampling}`
}

type NumericRunField = 'maxSteps' | 'maxConsecutiveFailures' | 'protocolRetries' | 'decisionMaxTokens' | 'answerMaxTokens' | 'historyThinkMaxTokens'

const isRunDefault = (run: RunSettings) => RUN_FIELDS.every(field => same(run[field], RUN_DEFAULTS[field]))

export function RunEditor(props: { initial: RunSettings; disabled: boolean; onCancel: () => void; onSave: (run: RunSettings) => Promise<boolean> }) {
  const [draft, setDraft] = useState<RunSettings>(props.initial)
  const [resetKey, setResetKey] = useState(0)
  const [samplingKey, setSamplingKey] = useState(0)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>()
  const disabled = props.disabled || busy
  const update = (patch: Partial<RunSettings>) => {
    setDraft(current => ({ ...current, ...patch }))
    setFailure(undefined)
  }
  const num = (key: NumericRunField) =>
    <NumberInput key={`${key}-${resetKey}`} value={draft[key]} disabled={disabled} onChange={value => update({ [key]: value ?? RUN_DEFAULTS[key] })} />
  const sampling = (key: keyof SamplingDefaults) =>
    <NumberInput key={`${key}-${resetKey}-${samplingKey}`} value={draft.sampling[key]} disabled={disabled} onChange={value => update({ sampling: { ...draft.sampling, [key]: value ?? AGENT_FAST_SAMPLING[key] } })} />
  const save = async () => {
    setBusy(true)
    const ok = await props.onSave(draft)
    setBusy(false)
    if (!ok) setFailure('草稿已保留，请检查页面提示')
  }
  const emitsReasoning = THINKING_SPEC[draft.thinking].emitsReasoning
  return (
    <div className="rwkv-editor">
      <div className="rwkv-field">
        <div className="rwkv-block-head">
          <span className="rwkv-label">思考模式</span>
          <Button size="sm" variant="ghost" disabled={disabled || isRunDefault(draft)}
            onClick={() => { update(RUN_DEFAULTS); setResetKey(key => key + 1) }}
          >恢复默认参数</Button>
        </div>
        <Segment label="思考模式"
          value={draft.thinking} disabled={disabled}
          options={THINKING_MODE_OPTIONS}
          onChange={value => update(
            value === 'auto'
              ? { thinking: 'auto', historyEmptyThink: false }
              : value === 'empty'
                ? { thinking: 'empty', historyEmptyThink: true }
                : { thinking: value },
          )}
        />
        <p className="rwkv-hint">旧版微调模型建议开启思考，并在下方保留历史空思考。</p>
      </div>
      <Field label="每轮最多工具步数">{num('maxSteps')}</Field>
      <details className="rwkv-details">
        <summary className="rwkv-summary">历史思考与运行限制</summary>
        <div className="rwkv-details-body">
          {emitsReasoning ? (
            <>
              <Field label="历史步骤思考">
                <Segment label="历史步骤思考"
                  value={draft.historyEmptyThink ? 'empty' : 'full'} disabled={disabled}
                  options={HISTORY_THINK_OPTIONS}
                  onChange={value => update({ historyEmptyThink: value === 'empty' })}
                />
              </Field>
              {draft.thinking === 'auto' && draft.historyEmptyThink ? (
                <p className="rwkv-hint">提示：自适应模式配合「历史空思考」会向历史写入空思考标签，易触发 RWKV 0 思考锁定；通常建议切换为「完整思考」。</p>
              ) : null}
              {!draft.historyEmptyThink ? (
                <div className="rwkv-grid">
                  <Field label="历史思考截断上限 (token)" hint="0 = 不截断；建议 144–160（按 RWKV token 边界 60/40 头尾截断，保前缀缓存）">
                    {num('historyThinkMaxTokens')}
                  </Field>
                  <div className="rwkv-checks" style={{ alignSelf: 'end' }}>
                    <Check
                      label="跨轮保留上一轮终答思考（防 Turn 2+ 空思考传染）"
                      checked={draft.keepCompletedTurnReasoning}
                      disabled={disabled}
                      onChange={value => update({ keepCompletedTurnReasoning: value })}
                    />
                  </div>
                </div>
              ) : null}
            </>
          ) : null}
          <div className="rwkv-grid">
            <Field label="同一工具连续失败上限">{num('maxConsecutiveFailures')}</Field>
            <Field label="格式错误重问次数">{num('protocolRetries')}</Field>
          </div>
          <div className="rwkv-grid">
            <Field label="单步最多输出 (token)" hint="每次思考、调工具或正常回答的上限">{num('decisionMaxTokens')}</Field>
            <Field label="强行收尾最多输出 (token)" hint="打满步数或被拦截后强制总结的上限">{num('answerMaxTokens')}</Field>
          </div>
          <div className="rwkv-checks">
            <Check label="复读时截断生成" checked={draft.loopGuard} disabled={disabled} onChange={value => update({ loopGuard: value })} />
            <Check label="系统提示词末尾写当前日期和时区" checked={draft.currentDate} disabled={disabled} onChange={value => update({ currentDate: value })} />
          </div>
        </div>
      </details>
      <details className="rwkv-details">
        <summary className="rwkv-summary">自定义采样</summary>
        <div className="rwkv-details-body">
          <div className="rwkv-block">
            <div className="rwkv-block-head">
              <span className="rwkv-block-title">采样</span>
              <Button size="sm" variant="ghost" disabled={disabled || same(draft.sampling, AGENT_FAST_SAMPLING)}
                onClick={() => { update({ sampling: AGENT_FAST_SAMPLING }); setSamplingKey(key => key + 1) }}
              >恢复推荐参数</Button>
            </div>
            <div className="rwkv-grid3">
              <Field label="temperature">{sampling('temperature')}</Field>
              <Field label="top_p">{sampling('topP')}</Field>
              <Field label="top_k">{sampling('topK')}</Field>
              <Field label="presence penalty">{sampling('presencePenalty')}</Field>
              <Field label="frequency penalty">{sampling('frequencyPenalty')}</Field>
              <Field label="penalty decay">{sampling('penaltyDecay')}</Field>
            </div>
          </div>
        </div>
      </details>
      <EditorActions error={failure} busy={busy} canSave={!disabled} onCancel={props.onCancel} onSave={() => { void save() }} />
    </div>
  )
}
