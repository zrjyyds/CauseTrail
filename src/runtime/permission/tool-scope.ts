import { normalizeToolNames } from './permission-context.js'

export type CreateToolScopeInput = Readonly<{
  registered_tools: readonly string[]
  allowed_tools: readonly string[]
  denied_tools?: readonly string[]
}>

/** Immutable catalog-bound allow/deny predicate. Explicit deny always wins. */
export class ToolScope {
  readonly registered_tools: readonly string[]
  readonly allowed_tools: readonly string[]
  readonly denied_tools: readonly string[]

  constructor(input: CreateToolScopeInput) {
    this.registered_tools = normalizeToolNames(
      input.registered_tools,
      'ToolScope.registered_tools',
    )
    this.allowed_tools = normalizeToolNames(
      input.allowed_tools,
      'ToolScope.allowed_tools',
    )
    this.denied_tools = normalizeToolNames(
      input.denied_tools ?? [],
      'ToolScope.denied_tools',
    )
    Object.freeze(this)
  }

  allow(toolName: string): ToolScope {
    return new ToolScope({
      registered_tools: this.registered_tools,
      allowed_tools: [...this.allowed_tools, toolName],
      // An allow operation never erases an explicit deny; deny always wins.
      denied_tools: this.denied_tools,
    })
  }

  deny(toolName: string): ToolScope {
    return new ToolScope({
      registered_tools: this.registered_tools,
      allowed_tools: this.allowed_tools,
      denied_tools: [...this.denied_tools, toolName],
    })
  }

  canExecute(toolName: string): boolean {
    return (
      this.registered_tools.includes(toolName)
      && this.allowed_tools.includes(toolName)
      && !this.denied_tools.includes(toolName)
    )
  }
}
