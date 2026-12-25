import { useEffect, useRef, useState } from 'react'
import { isHttpUrl } from './url.ts'

export interface ServerConnection {
  baseURL: string
  apiKey?: string | undefined
  headers?: Record<string, string> | undefined
}

export function connectionHeader(connection: ServerConnection): string {
  const bytes = new TextEncoder().encode(JSON.stringify({
    baseURL: connection.baseURL.trim(),
    ...connection.apiKey ? { apiKey: connection.apiKey } : {},
    ...connection.headers ? { headers: connection.headers } : {},
  }))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

export async function failureOf(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: string }
    return body.error || `HTTP ${response.status}`
  } catch {
    return `HTTP ${response.status}`
  }
}

interface Selection {
  connection: ServerConnection
  value: string | undefined
  onChange: (id: string | undefined) => void
}

export function useServerFiles<T>(props: Selection, route: string, field: 'states' | 'adapters') {
  const { connection } = props
  const ready = isHttpUrl(connection.baseURL)
  const key = connectionHeader(connection)
  const [items, setItems] = useState<T[]>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [progress, setProgress] = useState<number | undefined>()
  const [deleting, setDeleting] = useState<string | undefined>()
  const fileInput = useRef<HTMLInputElement>(null)
  const request = useRef(0)

  const generation = useRef(0)
  const refresh = async () => {
    if (!ready) return
    const current = ++request.current
    setLoading(true)
    setError('')
    try {
      const response = await fetch(route, { headers: { 'x-rwkv-connection': key }, credentials: 'same-origin' })
      if (!response.ok) throw new Error(await failureOf(response))
      const body = await response.json() as { [name: string]: T[] }
      if (current === request.current) setItems(body[field])
    } catch (cause) {
      if (current === request.current) {
        setItems(undefined)
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    } finally {
      if (current === request.current) setLoading(false)
    }
  }

  useEffect(() => {
    setItems(undefined)
    setLoading(false)
    setProgress(undefined)
    setError('')
    setDeleting(undefined)
    if (!ready) return
    const timer = setTimeout(() => { void refresh() }, 400)
    return () => { clearTimeout(timer); request.current++; generation.current++ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ready, route, field])

  const send = (file: File, url: string, accept: (text: string) => void) => {
    setError('')
    setProgress(0)
    const epoch = generation.current
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    xhr.setRequestHeader('x-rwkv-connection', key)
    xhr.setRequestHeader('content-type', 'application/octet-stream')
    xhr.upload.onprogress = event => {
      if (epoch === generation.current && event.lengthComputable) setProgress(Math.round((event.loaded * 100) / event.total))
    }
    xhr.onload = () => {
      if (epoch !== generation.current) return
      setProgress(undefined)
      if (xhr.status >= 200 && xhr.status < 300) {
        accept(xhr.responseText)
        void refresh()
      } else {
        let message = `HTTP ${xhr.status}`
        try { message = (JSON.parse(xhr.responseText) as { error?: string }).error || message } catch { /* keep the status */ }
        setError(message)
      }
    }
    xhr.onerror = () => {
      if (epoch !== generation.current) return
      setProgress(undefined)
      setError('上传中断：连接被断开')
    }
    xhr.send(file)
  }

  const remove = async (id: string) => {
    const epoch = generation.current
    setDeleting(undefined)
    setError('')
    try {
      const response = await fetch(`${route}/${encodeURIComponent(id)}`, {
        method: 'DELETE', headers: { 'x-rwkv-connection': key }, credentials: 'same-origin',
      })
      if (!response.ok) throw new Error(await failureOf(response))
      if (epoch !== generation.current) return
      if (props.value === id) props.onChange(undefined)
      await refresh()
    } catch (cause) {
      if (epoch === generation.current) setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  return { ready, items, loading, error, setError, progress, deleting, setDeleting, fileInput, refresh, send, remove }
}
