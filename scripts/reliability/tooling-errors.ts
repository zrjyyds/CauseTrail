export const BENCHMARK_TOOLING_ERROR_CODE = 'BENCHMARK_TOOLING_SYSTEMIC_ERROR' as const

export class BenchmarkToolingError extends Error {
  readonly code = BENCHMARK_TOOLING_ERROR_CODE

  constructor(message: string) {
    super(message)
    this.name = 'BenchmarkToolingError'
  }
}

export function isBenchmarkToolingError(error: unknown): error is BenchmarkToolingError {
  if (error instanceof BenchmarkToolingError) return true
  if (typeof error !== 'object' || error === null) return false
  const value = error as { name?: unknown; code?: unknown }
  return value.name === 'BenchmarkToolingError' || value.code === BENCHMARK_TOOLING_ERROR_CODE
}

export function classifyScenarioDriverError(error: unknown): 'SYSTEMIC_TOOLING' | 'RUNTIME_FAILURE' {
  return isBenchmarkToolingError(error) ? 'SYSTEMIC_TOOLING' : 'RUNTIME_FAILURE'
}

export function toolingErrorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}:${error.message}` : String(error)
}
