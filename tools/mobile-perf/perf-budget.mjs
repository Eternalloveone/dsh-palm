import { readFile } from 'node:fs/promises'
export const PERFORMANCE_BUDGET_FILE = new URL('./budget.json', import.meta.url)

const METRIC_KEYS = ['firstContentMs', 'scrollFps', 'inputLatencyMs']

export function validatePerformanceBudget(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invalid mobile performance budget. Expected an object.')
  }
  const budget = {}
  for (const key of METRIC_KEYS) {
    const metric = value[key]
    if (typeof metric !== 'number' || !Number.isFinite(metric) || metric <= 0) {
      throw new Error(`Invalid mobile performance budget. ${key} must be a positive finite number.`)
    }
    budget[key] = metric
  }
  return budget
}

export async function loadPerformanceBudget(path = PERFORMANCE_BUDGET_FILE) {
  let contents
  try {
    contents = await readFile(path, 'utf8')
  } catch (error) {
    const location = path instanceof URL ? path.href : String(path)
    throw new Error(`Unable to read mobile performance budget at ${location}.`, { cause: error })
  }
  let parsed
  try {
    parsed = JSON.parse(contents)
  } catch (error) {
    throw new Error('Invalid mobile performance budget JSON.', { cause: error })
  }
  return validatePerformanceBudget(parsed)
}
