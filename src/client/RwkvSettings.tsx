import { Button, IconPlusOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useState, useSyncExternalStore } from 'react'
import { AGENT_FAST_SAMPLING } from '../core/defaults.ts'
import { selectSubagentModel } from '../core/subagent-model.ts'
import { PreferenceRow, SelectInput, Toggle, same } from './fields.tsx'
import { change, legacyPreference, saveChanges, type DeveloperPreference, type ConfigFormLike, type SettingChange } from './settings-form.ts'
import { RunEditor, runSummary, RUN_DEFAULTS, RUN_FIELDS, type RunSettings } from './RunEditor.tsx'
import { DEVELOPER_DEFAULTS, DeveloperCard, type DeveloperSettings } from './DeveloperPanel.tsx'
import { BLANK_MODEL, cleanModel, ModelCard, ModelEditor, type ModelDraft } from './ModelCard.tsx'

type RwkvConfig = RunSettings & DeveloperSettings & { models: ModelDraft[]; exposeAsSubagent: boolean; subagentModelId: string }

function normalize(value: unknown): RwkvConfig {
  const config = { ...RUN_DEFAULTS, ...DEVELOPER_DEFAULTS, models: [], exposeAsSubagent: true, subagentModelId: '', ...(typeof value === 'object' && value !== null ? value as Partial<RwkvConfig> : {}) }
  return { ...config, sampling: { ...AGENT_FAST_SAMPLING, ...config.sampling }, models: (config.models ?? []).map(model => ({ ...model })) }
}

export function RwkvSettings({ form, preference = legacyPreference }: { form: ConfigFormLike; preference?: DeveloperPreference }) {
  const showDeveloper = useSyncExternalStore(preference.subscribe, preference.getSnapshot, preference.getSnapshot)
  const [writeError, setWriteError] = useState('')
  const [saving, setSaving] = useState(false)
  const [revision, setRevision] = useState<number>()
  const getSnapshot = () => form.getSnapshot()
  const snapshot = useSyncExternalStore(listener => form.subscribe(listener), getSnapshot, getSnapshot)
  const [editing, selectEditor] = useState<number | 'new' | 'run' | undefined>()

  if (snapshot.status === 'loading') return <div className="rwkv-section"><p className="rwkv-intro">加载中…</p></div>
  if (snapshot.status === 'unavailable') return <div className="rwkv-section"><p className="rwkv-intro">rwkv-llm 插件当前没有加载，暂时无法配置。</p></div>

  const config = normalize(snapshot.value)
  const selected = config.subagentModelId
  const automatic = selectSubagentModel(config.models, '')
  const missing = selected !== '' && !selectSubagentModel(config.models, selected)
  const disabled = !snapshot.writable || saving
  const setEditing = (editor: typeof editing) => {
    setWriteError('')
    setRevision(editor === undefined ? undefined : snapshot.revision)
    selectEditor(editor)
  }
  const save = async (changes: SettingChange[]) => {
    setSaving(true)
    const error = await saveChanges(form, changes, revision ?? snapshot.revision)
    setWriteError(error)
    setSaving(false)
    return !error
  }
  const saveModels = async (models: ModelDraft[]) => {
    const ok = await save([change('models', models.map(cleanModel))])
    if (ok) setEditing(undefined)
    return ok
  }
  const saveRun = async (run: RunSettings) => {
    const changes = RUN_FIELDS.filter(key => !same(run[key], config[key])).map(key => change(key, run[key]))
    if (!await save(changes)) return false
    setEditing(undefined)
    return true
  }

  return (
    <div className="rwkv-section">
      <div className="rwkv-heading">
        <h2 className="rwkv-title">RWKV Agent</h2>
        <p className="rwkv-intro">在「RWKV」下选择已配置的续写模型或 OpenAI Chat 模型。</p>
      </div>
      {!snapshot.writable ? <p className="rwkv-hint">本部署的设置是只读的。</p> : null}
      {writeError ? <p role="alert" className="rwkv-error">{writeError}</p> : null}

      {config.models.length > 0 && (
        <ul className="rwkv-group">
          {config.models.map((model, index) => (
            <ModelCard
              key={`${model.id}-${index}`}
              model={model}
              globalHistoryEmptyThink={config.historyEmptyThink}
              editing={editing === index}
              others={config.models.filter((_, at) => at !== index)}
              disabled={disabled || (editing !== undefined && editing !== index)}
              onEdit={() => setEditing(index)}
              onClose={() => setEditing(undefined)}
              onSave={next => saveModels(config.models.map((item, at) => at === index ? next : item))}
              onRemove={() => saveModels(config.models.filter((_, at) => at !== index))}
            />
          ))}
        </ul>
      )}
      {editing === 'new' ? (
        <ModelEditor
          initial={BLANK_MODEL} others={config.models} globalHistoryEmptyThink={config.historyEmptyThink} disabled={disabled}
          onCancel={() => setEditing(undefined)}
          onSave={model => saveModels([...config.models, model])}
        />
      ) : (
        <button type="button" className="rwkv-add" disabled={disabled || editing !== undefined} onClick={() => setEditing('new')}>
          <IconPlusOutlineRegular size={14} />添加模型
        </button>
      )}

      <div className="rwkv-group">
        <Toggle
          label="允许其他模式调用 RWKV 子代理"
          hint="其他模式的主模型可通过 rwkv_agent 调用所选模型。"
          checked={config.exposeAsSubagent} disabled={disabled || editing !== undefined}
          onChange={value => { void save([change('exposeAsSubagent', value)]) }}
        />
        {config.exposeAsSubagent ? (
          <PreferenceRow label="子代理模型 ID" hint={missing ? '所选模型已不存在，已暂停提供子代理。请重新选择。'
            : !automatic ? '添加模型后即可使用子代理。' : '自动选择时优先使用 default，其次使用列表中的首个模型。'}>
            <SelectInput<string> label="子代理模型 ID" value={selected} disabled={disabled || editing !== undefined || !automatic}
              options={[
                ['', automatic ? `自动（${automatic}）` : '暂无模型'],
                ...missing ? [[selected, `${selected}（不可用）`] as const] : [],
                ...config.models.map(model => [model.id, model.id] as const),
              ]}
              onChange={value => { void save([change('subagentModelId', value)]) }}
            />
          </PreferenceRow>
        ) : null}
        <div>
          <PreferenceRow label="Agent 循环与采样" hint={runSummary(config)}>
            {editing !== 'run' && (
              <Button size="sm" variant="outline" disabled={disabled || editing !== undefined} onClick={() => setEditing('run')}>编辑</Button>
            )}
          </PreferenceRow>
          {editing === 'run' ? <RunEditor initial={config} disabled={disabled} onCancel={() => setEditing(undefined)} onSave={saveRun} /> : null}
        </div>
        <DeveloperCard showDeveloper={showDeveloper} settings={config} disabled={disabled || editing !== undefined} write={(key, value) => save([change(key, value)])} />
      </div>
    </div>
  )
}
