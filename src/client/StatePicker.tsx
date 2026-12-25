// Server-side helpers for one model's editor, relayed by the Host (see
// src/routes.ts): the model ids the server lists, used to prefill the
// upstream model id, and the rwkv_lightning initial states — the ones the
// server already has, "use" one or the zero state, upload a local .pth,
// delete with a confirmation.

import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useEffect, useState } from 'react'
import { DeleteServerFile } from './fields.tsx'
import { isHttpUrl } from './url.ts'
import { connectionHeader, failureOf, useServerFiles, type ServerConnection } from './useServerFiles.ts'

export { normalizeBaseURL } from './url.ts'

const MODEL_ROUTE = '/api/rwkv/models'
const STATE_ROUTE = '/api/rwkv/states'

interface ServerState {
  state_id: string
  original_filename?: string
  size_bytes?: number
  layers?: number
  heads?: number
  head_size?: number
  uploaded_at?: string
}

/**
 * Model ids the server lists, fetched (debounced) whenever the connection
 * changes. `error` is set when the server could not be asked.
 */
export function useServerModels(connection: ServerConnection): { models: string[] | undefined; loading: boolean; error: string } {
  const ready = isHttpUrl(connection.baseURL)
  const key = JSON.stringify(connection)
  const [models, setModels] = useState<string[] | undefined>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    setModels(undefined)
    setError('')
    if (!ready) return
    let live = true
    const timer = setTimeout(() => {
      setLoading(true)
      void (async () => {
        try {
          const response = await fetch(MODEL_ROUTE, { headers: { 'x-rwkv-connection': connectionHeader(connection) }, credentials: 'same-origin' })
          if (!response.ok) throw new Error(await failureOf(response))
          const body = await response.json() as { models: string[] }
          if (live) setModels(body.models)
        } catch (cause) {
          if (live) setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          if (live) setLoading(false)
        }
      })()
    }, 400)
    return () => {
      live = false
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ready])
  return { models, loading, error }
}

function stateMeta(state: ServerState): string {
  return [
    state.original_filename,
    state.size_bytes === undefined ? '' : `${(state.size_bytes / 1048576).toFixed(1)} MB`,
    state.layers ? `${state.layers} 层` : '',
    state.uploaded_at ? state.uploaded_at.slice(0, 16).replace('T', ' ') : '',
  ].filter(Boolean).join(' · ')
}

export function StatePicker(props: {
  connection: ServerConnection
  value: string | undefined
  disabled: boolean
  onChange: (id: string | undefined) => void
}) {
  const { ready, items: states, loading, error, progress, deleting, setDeleting, fileInput, refresh, send, remove } =
    useServerFiles<ServerState>(props, STATE_ROUTE, 'states')
  const upload = (file: File) => {
    send(file, `${STATE_ROUTE}?name=${encodeURIComponent(file.name)}`, text => {
      try {
        const body = JSON.parse(text) as { state: ServerState }
        props.onChange(body.state.state_id)
      } catch { /* refresh still lists the uploaded state */ }
    })
  }

  const current = props.value?.trim() || ''
  const busy = props.disabled || loading || progress !== undefined
  const missing = states !== undefined && current !== '' && !states.some(state => state.state_id === current)

  return (
    <div className="rwkv-field">
      <div className="rwkv-block-head">
        <span className="rwkv-label">State</span>
        <span className="rwkv-actions">
          <Button size="sm" variant="ghost" disabled={busy || !ready} onClick={() => { void refresh() }}>{loading ? '刷新中…' : '刷新'}</Button>
          <Button size="sm" variant="outline" disabled={busy || !ready} onClick={() => fileInput.current?.click()}>
            {progress === undefined ? '上传' : `${progress}%`}
          </Button>
        </span>
        <input
          ref={fileInput} type="file" accept=".pth" hidden
          onChange={event => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) upload(file)
          }}
        />
      </div>
      <div className="rwkv-list">
        <button type="button" className="rwkv-option" aria-pressed={current === ''} disabled={props.disabled} onClick={() => props.onChange(undefined)}>
          <span className="rwkv-option-name">不用 state</span>
          {current === '' ? <span className="rwkv-option-state">使用中</span> : null}
        </button>
        {(states ?? []).map(state => (
          <div key={state.state_id} className="rwkv-option" aria-pressed={current === state.state_id}>
            <button type="button" className="rwkv-option-main" disabled={props.disabled} onClick={() => props.onChange(state.state_id)}>
              <span className="rwkv-option-name" title={state.state_id}>{state.state_id}</span>
              <span className="rwkv-option-meta">{stateMeta(state)}</span>
              {current === state.state_id ? <span className="rwkv-option-state">使用中</span> : null}
            </button>
            <DeleteServerFile id={state.state_id} busy={busy} deleting={deleting} setDeleting={setDeleting} remove={remove} />
          </div>
        ))}
        {missing ? (
          <div className="rwkv-option" aria-pressed>
            <span className="rwkv-option-main">
              <span className="rwkv-option-name">{current}</span>
              <span className="rwkv-error">不在服务器上（服务重启会清掉上传的 state，需要重新上传）</span>
            </span>
          </div>
        ) : null}
      </div>
      {error ? <p className="rwkv-error">{error}</p> : null}
    </div>
  )
}
