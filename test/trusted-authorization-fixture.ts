import type { TrustedAuthorizationLookup } from '../src/multi-agent/trusted-authorization-lookup.js'
const versions = new WeakMap<object, Map<string, number>>()
export function trustedLookup<T>(records: Map<string, T>, query: (ref: string) => Promise<T | undefined> = async ref => records.get(ref)): TrustedAuthorizationLookup<T> {
  let epochs = versions.get(records)
  if (!epochs) {
    epochs = new Map([...records.keys()].map(ref => [ref, 1]))
    versions.set(records, epochs)
    const set = records.set.bind(records); const remove = records.delete.bind(records); const clear = records.clear.bind(records)
    const bump = (ref: string) => epochs!.set(ref, (epochs!.get(ref) ?? 0) + 1)
    records.set = (ref, value) => { bump(ref); return set(ref, value) }
    records.delete = ref => { bump(ref); return remove(ref) }
    records.clear = () => { for (const ref of records.keys()) bump(ref); clear() }
  }
  return Object.assign(query, { readCurrent: (ref: string) => {
    const value = records.get(ref)
    return value === undefined ? undefined : Object.freeze({ generation: String(epochs!.get(ref)), value })
  } })
}
