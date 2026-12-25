// Adapter choice for an rwkv_lightning model: the adapters the server
// already has (auto-fetched), "use" one or the base model, upload a
// local file with its id suggested from the file name, delete with a
// confirmation. The Host relays every call (see src/routes.ts).

import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useState } from 'react'
import { DeleteServerFile } from './fields.tsx'
import { useServerFiles, type ServerConnection } from './useServerFiles.ts'

const ROUTE = '/api/rwkv/adapters'
/** Same as MAX_ADAPTER_UPLOAD_BYTES in the Host: the server's request-body cap. */
const MAX_UPLOAD_BYTES = 512 << 20

interface ServerAdapter {
  id: string
  method: string
  rank?: number
  version: string
}

function methodLabel(method: string): string {
  const value = method.trim().toLowerCase()
  if (value === 'miss') return 'MiSS'
  if (value === 'nora') return 'NoRA'
  return value.toUpperCase()
}

/**
 * Training outputs share fixed file names (adapter-final.pth,
 * checkpoint-N/training.pth); the directory tells them apart. A browser file
 * carries only its name, so that is all this sees in practice.
 */
export function suggestID(path: string): string {
  const parts = path.trim().split(/[\\/]+/).filter(Boolean)
  const stem = (parts.at(-1) || '').replace(/\.pth$/i, '')
  if (stem === 'adapter-final' || stem === 'training') {
    const parent = parts.at(-2) || ''
    if (/^checkpoint-\d+$/.test(parent) && parts.length >= 3) return `${parts.at(-3)}-${parent}`
    return parent || stem
  }
  return stem
}

export function AdapterPicker(props: {
  connection: ServerConnection
  value: string | undefined
  disabled: boolean
  onChange: (id: string | undefined) => void
}) {
  const { ready, items: adapters, loading, error, setError, progress, deleting, setDeleting, fileInput, refresh, send, remove } =
    useServerFiles<ServerAdapter>(props, ROUTE, 'adapters')
  const [pending, setPending] = useState<{ file: File; id: string } | undefined>()
  const [customInput, setCustomInput] = useState(false)
  const [customId, setCustomId] = useState('')
  const upload = (file: File, id: string) => {
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(`文件 ${(file.size / 1048576).toFixed(0)} MB，超过 ${MAX_UPLOAD_BYTES >> 20} MB 上限；请上传 adapter-final.pth，不要传完整训练 checkpoint`)
      return
    }
    send(file, `${ROUTE}/${encodeURIComponent(id)}?name=${encodeURIComponent(file.name)}`, () => {
      setPending(undefined)
      props.onChange(id)
    })
  }

  const current = props.value?.trim() || ''
  const busy = props.disabled || loading || progress !== undefined
  const missing = adapters !== undefined && current !== '' && !adapters.some(adapter => adapter.id === current)

  return (
    <div className="rwkv-field">
      <div className="rwkv-block-head">
        <span className="rwkv-label">Adapter</span>
        <span className="rwkv-actions">
          <Button size="sm" variant="ghost" disabled={busy || !ready} onClick={() => { void refresh() }}>{loading ? '查询中…' : '刷新'}</Button>
          <Button size="sm" variant="ghost" disabled={props.disabled} onClick={() => setCustomInput(!customInput)}>
            {customInput ? '取消输入' : '手填 ID'}
          </Button>
          <Button size="sm" variant="outline" disabled={busy || !ready} onClick={() => fileInput.current?.click()}>上传</Button>
        </span>
        <input
          ref={fileInput} type="file" accept=".pth" hidden
          onChange={event => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) setPending({ file, id: suggestID(file.name) })
          }}
        />
      </div>
      {customInput ? (
        <div className="rwkv-upload-row" style={{ marginBottom: 8 }}>
          <Input
            value={customId}
            spellCheck={false}
            placeholder="输入已有的 adapter ID"
            disabled={props.disabled}
            onChange={event => setCustomId(event.target.value)}
          />
          <Button size="sm" variant="primary"
            disabled={!customId.trim()}
            onClick={() => {
              props.onChange(customId.trim() || undefined)
              setCustomInput(false)
              setCustomId('')
            }}
          >
            使用
          </Button>
        </div>
      ) : null}
      <div className="rwkv-list">
        <button type="button" className="rwkv-option" aria-pressed={current === ''} disabled={props.disabled} onClick={() => props.onChange(undefined)}>
          <span className="rwkv-option-name">不用 adapter</span>
          {current === '' ? <span className="rwkv-option-state">使用中</span> : null}
        </button>
        {(adapters ?? []).map(adapter => (
          <div key={adapter.id} className="rwkv-option" aria-pressed={current === adapter.id}>
            <button type="button" className="rwkv-option-main" disabled={props.disabled} onClick={() => props.onChange(adapter.id)}>
              <span className="rwkv-option-name">{adapter.id}</span>
              <span className="rwkv-option-meta">
                {[methodLabel(adapter.method), adapter.rank ? `rank ${adapter.rank}` : '', adapter.version.slice(0, 8)].filter(Boolean).join(' · ')}
              </span>
              {current === adapter.id ? <span className="rwkv-option-state">使用中</span> : null}
            </button>
            <DeleteServerFile id={adapter.id} busy={busy} deleting={deleting} setDeleting={setDeleting} remove={remove} />
          </div>
        ))}
        {missing ? (
          <div className="rwkv-option" aria-pressed>
            <span className="rwkv-option-main">
              <span className="rwkv-option-name">{current}</span>
              <span className="rwkv-error">未在服务器列表中（将直接按此 ID 请求）</span>
              <span className="rwkv-option-state">使用中</span>
            </span>
            <Button size="sm" variant="ghost" disabled={props.disabled} onClick={() => props.onChange(undefined)}>清除</Button>
          </div>
        ) : null}
      </div>
      {pending ? (
        <div className="rwkv-upload">
          <span className="rwkv-option-meta" title={pending.file.name}>{pending.file.name} · {(pending.file.size / 1048576).toFixed(1)} MB</span>
          <div className="rwkv-upload-row">
            <Input value={pending.id} spellCheck={false} placeholder="adapter id" disabled={progress !== undefined} onChange={event => setPending({ ...pending, id: event.target.value })} />
            <Button size="sm" variant="primary" disabled={!pending.id.trim() || progress !== undefined} onClick={() => upload(pending.file, pending.id.trim())}>
              {progress === undefined ? '上传' : `${progress}%`}
            </Button>
            <Button size="sm" variant="ghost" disabled={progress !== undefined} onClick={() => setPending(undefined)}>取消</Button>
          </div>
        </div>
      ) : null}
      {error ? <p className="rwkv-error">{error}</p> : null}
    </div>
  )
}
