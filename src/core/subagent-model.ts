// An explicit selection must never silently fall back to a different model.
export function selectSubagentModel(models: readonly { readonly id: string }[], selected: string): string | undefined {
  if (selected) return models.find(model => model.id === selected)?.id
  return models.find(model => model.id === 'default')?.id ?? models[0]?.id
}
