export interface DeveloperPreference {
  getSnapshot(): boolean
  subscribe(listener: () => void): () => void
}

// Older hosts have no coding-view preference. Keep the collapsed entry accessible.
export const legacyPreference: DeveloperPreference = {
  getSnapshot: () => true,
  subscribe: () => () => {},
}

export interface ConfigFormSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  value: unknown
  revision: number | undefined
  writable: boolean
}

export interface ConfigFormLike {
  getSnapshot(): ConfigFormSnapshot
  subscribe(listener: () => void): () => void
  set(field: string, value: unknown): Promise<boolean>
  mutate?(ops: readonly SettingChange[], revision?: number): Promise<boolean>
}

export type SettingChange = { op: 'set'; path: [string]; value: unknown }

export function change(field: string, value: unknown): SettingChange {
  return { op: 'set', path: [field], value }
}

// ConfigForm owns revision recovery. Never replay a write to obtain diagnostics.
export async function saveChanges(form: ConfigFormLike, changes: SettingChange[], revision?: number): Promise<string> {
  if (!changes.length) return ''
  const snapshot = form.getSnapshot()
  if (!snapshot.writable || snapshot.status !== 'ready') return '当前设置不可写'
  if (revision !== undefined && snapshot.revision !== revision) return '设置已更新，请取消编辑并重新打开'
  try {
    if (form.mutate) {
      return await form.mutate(changes, revision) ? '' : '保存失败，请检查参数或重新打开设置'
    }
    // Older hosts only expose set().
    for (const [index, item] of changes.entries()) {
      if (!await form.set(item.path[0], item.value)) {
        return index ? '部分更改已保存，请核对配置' : '保存失败，请检查参数'
      }
    }
    return ''
  } catch {
    return '未能确认保存结果，请检查连接并核对配置'
  }
}
