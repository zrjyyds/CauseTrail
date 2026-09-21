import type { ModelAdapter } from '../../types.js'
import type { ToolRegistry } from '../../tool.js'
import { ScopedModelBindingRequired } from './permission-errors.js'
import { ScopedToolRegistry } from './scoped-tool-registry.js'

export type ScopedModelFactory<TModel extends ModelAdapter = ModelAdapter> = (
  tools: ScopedToolRegistry,
) => TModel

export type ScopedModelSession<TModel extends ModelAdapter = ModelAdapter> = Readonly<{
  model: TModel
  tools: ScopedToolRegistry
}>

const MODEL_SCOPE_BINDINGS = new WeakMap<object, ScopedToolRegistry>()

/**
 * Mandatory strict-scope composition seam. The factory must construct its
 * model from the supplied registry rather than an ambient/root registry.
 */
export function createScopedModelSession<TModel extends ModelAdapter>(
  tools: ScopedToolRegistry,
  factory: ScopedModelFactory<TModel>,
): ScopedModelSession<TModel> {
  const model = factory(tools)
  if (typeof model !== 'object' || model === null) {
    throw new TypeError('Scoped model factory must return a ModelAdapter object')
  }
  MODEL_SCOPE_BINDINGS.set(model, tools)
  return Object.freeze({ model, tools })
}

export function assertScopedModelBinding(
  model: ModelAdapter,
  tools: ToolRegistry,
): void {
  const boundTools = MODEL_SCOPE_BINDINGS.get(model)
  const usesScopedTools = tools instanceof ScopedToolRegistry
  if (
    (usesScopedTools && boundTools !== tools)
    || (!usesScopedTools && boundTools !== undefined)
  ) {
    throw new ScopedModelBindingRequired()
  }
}
