import { Button, Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useEffect, useState } from 'react'
import { TraceFrames } from './TraceFrames.tsx'
import {
  deleteSession, downloadExport, fetchSession, fetchSessions, OUTCOME_LABEL, percent, REPAIR_LABEL,
  type ModelStats, type SessionSummary, type TraceRecord,
} from './traces-api.ts'

function Counts(props: { title: string; counts: Record<string, number>; total: number; labels: Record<string, string> }) {
  const entries = Object.entries(props.counts).sort((a, b) => b[1] - a[1])
  if (entries.length === 0) return null
  return (
    <div className="rwkv-counts">
      <span className="rwkv-block-title">{props.title}</span>
      {entries.map(([key, count]) => (
        <span key={key} className="rwkv-count" title={key}>
          {props.labels[key] ?? key}<b>{count}</b><span className="rwkv-hint">{percent(count, props.total)}</span>
        </span>
      ))}
    </div>
  )
}

function StatsCard(props: { stats: readonly ModelStats[] }) {
  // Traces written before outcome / step records existed carry nothing to count.
  const counted = props.stats.filter(stats => stats.generations > 0 || stats.steps > 0)
  if (counted.length === 0) return <p className="rwkv-hint">还没有记录。</p>
  return (
    <>
      {counted.map(stats => (
        <div key={stats.model} className="rwkv-stats">
          <div className="rwkv-stats-head">
            <span className="rwkv-name">{stats.model}</span>
            <span className="rwkv-stat"><b>{percent(stats.clean, stats.generations)}</b> 生成原样可用（{stats.clean}/{stats.generations}）</span>
            <span className="rwkv-stat"><b>{percent(stats.cleanSteps, stats.steps)}</b> 请求一次定下且无修复（{stats.cleanSteps}/{stats.steps}）</span>
          </div>
          <Counts title="插件怎么处理的" counts={stats.outcomes} total={stats.generations} labels={OUTCOME_LABEL} />
          <Counts title="用到的修复（按生成计）" counts={stats.repairs} total={stats.generations} labels={REPAIR_LABEL} />
        </div>
      ))}
    </>
  )
}

function SessionRow(props: { item: SessionSummary; selected: boolean; onSelect: (value: boolean) => void; onDeleted: () => void }) {
  const { item } = props
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const remove = async () => {
    setDeleting(true)
    setError('')
    try {
      await deleteSession(item.session)
      props.onDeleted()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setDeleting(false)
      setConfirming(false)
    }
  }
  const [records, setRecords] = useState<TraceRecord[] | undefined>()
  const [onlyTouched, setOnlyTouched] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open || records !== undefined) return
    const abort = new AbortController()
    fetchSession(item.session, abort.signal)
      .then(body => setRecords(body.records))
      .catch((cause: unknown) => { if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)) })
    return () => abort.abort()
  }, [open, records, item.session])
  return (
    <li className="rwkv-session">
      <div className="rwkv-session-head">
        <input type="checkbox" checked={props.selected} onChange={event => props.onSelect(event.target.checked)} aria-label="选中这个会话" />
        <button type="button" className="rwkv-session-title" onClick={() => setOpen(value => !value)} aria-expanded={open}>
          <span className="rwkv-session-task">{item.task || item.session}</span>
          <span className="rwkv-session-meta">
            {new Date(item.modified).toLocaleString()} · {item.models.join(', ')} · {item.steps} 次请求 · {item.generations} 次生成
            {item.touchedGenerations > 0 ? ` · ${item.touchedGenerations} 次用到兜底` : ''}
            {item.persisted ? '' : ' · 仅在内存'}
          </span>
        </button>
        <span className="rwkv-actions">
          {confirming ? (
            <>
              <Button size="sm" variant="ghost" disabled={deleting} onClick={() => setConfirming(false)}>取消</Button>
              <Button size="sm" variant="outline" className="rwkv-danger" disabled={deleting} onClick={() => { void remove() }}>确认删除</Button>
            </>
          ) : (
            <Button size="sm" variant="ghost" title="只删 RWKV 轨迹，不动 DSH 的会话记录" onClick={() => setConfirming(true)}>删除</Button>
          )}
        </span>
      </div>
      {!open && error ? <p className="rwkv-error">{error}</p> : null}
      {open ? (
        <div className="rwkv-session-body">
          <Checkbox checked={onlyTouched} onChange={setOnlyTouched} label="只看用到兜底的生成" />
          {error ? <p className="rwkv-error">{error}</p> : records === undefined ? <p className="rwkv-hint">加载中…</p> : (
            <TraceFrames session={item.session} records={records} onlyTouched={onlyTouched} showSide={false} />
          )}
        </div>
      ) : null}
    </li>
  )
}

export function TraceManager(props: { recording: boolean }) {
  const [data, setData] = useState<{ dir: string; sessions: SessionSummary[]; stats: ModelStats[] } | undefined>()
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  const [listOpen, setListOpen] = useState(false)
  useEffect(() => {
    const abort = new AbortController()
    setError('')
    fetchSessions(abort.signal)
      .then(body => setData(body))
      .catch((cause: unknown) => { if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)) })
    return () => abort.abort()
  }, [reload, props.recording])
  const exportSessions = async (sessions: readonly string[]) => {
    setBusy(true)
    setError('')
    try {
      await downloadExport(sessions)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
    setBusy(false)
  }
  const select = (session: string, value: boolean) => setSelected(current => {
    const next = new Set(current)
    if (value) next.add(session)
    else next.delete(session)
    return next
  })
  if (error && data === undefined) return <p className="rwkv-error">{error}</p>
  if (data === undefined) return <p className="rwkv-hint">加载中…</p>
  return (
    <>
      <div className="rwkv-block">
        <div className="rwkv-block-head">
          <span className="rwkv-block-title">兜底统计</span>
          <Button size="sm" variant="ghost" onClick={() => setReload(value => value + 1)}>刷新</Button>
        </div>
        <StatsCard stats={data.stats} />
      </div>
      <div className="rwkv-block">
        <div className="rwkv-block-head">
          <span
            className="rwkv-block-title rwkv-session-toggle" title={data.dir}
            onClick={() => { if (data.sessions.length > 0) setListOpen(value => !value) }}
          >已记录的会话 · {data.sessions.length} 个</span>
          <span className="rwkv-actions">
            {listOpen || selected.size > 0 ? (
              <Button size="sm" variant="outline" disabled={busy || selected.size === 0} onClick={() => { void exportSessions([...selected]) }}>导出所选（{selected.size}）</Button>
            ) : null}
            <Button size="sm" variant="outline" disabled={busy || data.sessions.length === 0} onClick={() => { void exportSessions([]) }}>导出全部</Button>
            {data.sessions.length > 0 ? (
              <Button size="sm" variant="outline" aria-expanded={listOpen}
                onClick={() => setListOpen(value => !value)}
              >{listOpen ? '收起' : '展开'}</Button>
            ) : null}
          </span>
        </div>
        {error ? <p className="rwkv-error">{error}</p> : null}
        {data.sessions.length === 0 ? <p className="rwkv-hint">还没有轨迹。</p> : listOpen ? (
          <>
            <p className="rwkv-hint">保存在 {data.dir}（删除仅删轨迹，不影响 DSH 会话）。</p>
            <ul className="rwkv-sessions">
              {data.sessions.map(item => (
                <SessionRow
                  key={item.session} item={item} selected={selected.has(item.session)} onSelect={value => select(item.session, value)}
                  onDeleted={() => { select(item.session, false); setReload(value => value + 1) }}
                />
              ))}
            </ul>
          </>
        ) : null}
      </div>
    </>
  )
}
