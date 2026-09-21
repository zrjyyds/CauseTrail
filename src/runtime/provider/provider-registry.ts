import {
  BaseModelProvider,
  createProviderMetadata,
  type ProviderMetadata,
} from './base-model-provider.js'
import {
  createModelCapability,
  createModelRegistration,
  modelIdentityKey,
  type ModelCapability,
  type ModelIdentity,
  type ModelRegistration,
} from './model-types.js'
import {
  AmbiguousModelError,
  DuplicateProviderError,
  ProviderRegistryDisposedError,
  UnknownModelError,
  UnknownProviderError,
} from './provider-errors.js'

export type ModelSelector = Readonly<{
  provider_id: string
  model_id: string
  model_version?: string
}>

export type ResolvedModel = Readonly<{
  provider: BaseModelProvider
  identity: ModelIdentity
  capabilities: ModelCapability
  limits?: ModelRegistration['limits']
}>

type ProviderRecord = Readonly<{
  provider: BaseModelProvider
  metadata: ProviderMetadata
  models: ReadonlyMap<string, ModelRegistration>
}>

/** In-process deterministic registry. It performs no network discovery. */
export class ProviderRegistry {
  private readonly providers = new Map<string, ProviderRecord>()
  private disposed = false

  registerProvider(provider: BaseModelProvider): void {
    this.assertActive()
    const metadata = createProviderMetadata(provider.metadata())
    if (this.providers.has(metadata.provider_id)) {
      throw new DuplicateProviderError(metadata.provider_id)
    }

    const models = new Map<string, ModelRegistration>()
    for (const declared of metadata.models) {
      const reportedCapabilities = createModelCapability(
        provider.capabilities(declared.identity),
      )
      if (
        JSON.stringify(reportedCapabilities)
        !== JSON.stringify(declared.capabilities)
      ) {
        throw new TypeError(
          `Provider capability metadata is inconsistent for ${modelIdentityKey(declared.identity)}`,
        )
      }
      const registration = createModelRegistration({
        ...declared,
        capabilities: reportedCapabilities,
      })
      const key = modelIdentityKey(registration.identity)
      if (models.has(key)) {
        throw new TypeError(`Duplicate model registration: ${key}`)
      }
      models.set(key, registration)
    }
    this.providers.set(metadata.provider_id, Object.freeze({
      provider,
      metadata,
      models,
    }))
  }

  getProvider(providerId: string): BaseModelProvider {
    this.assertActive()
    const record = this.providers.get(providerId)
    if (!record) throw new UnknownProviderError(providerId)
    return record.provider
  }

  listProviders(): readonly ProviderMetadata[] {
    this.assertActive()
    return Object.freeze(
      [...this.providers.values()]
        .map(record => record.metadata)
        .sort((left, right) => left.provider_id.localeCompare(right.provider_id)),
    )
  }

  resolveModel(selector: ModelSelector): ResolvedModel {
    this.assertActive()
    const record = this.providers.get(selector.provider_id)
    if (!record) throw new UnknownProviderError(selector.provider_id)

    const matches = [...record.models.values()].filter(registration => (
      registration.identity.model_id === selector.model_id
      && (
        selector.model_version === undefined
        || registration.identity.model_version === selector.model_version
      )
    ))
    if (matches.length === 0) {
      throw new UnknownModelError(
        selector.provider_id,
        selector.model_id,
        selector.model_version,
      )
    }
    if (matches.length > 1) {
      throw new AmbiguousModelError(selector.provider_id, selector.model_id)
    }
    const registration = matches[0] as ModelRegistration
    return Object.freeze({
      provider: record.provider,
      identity: registration.identity,
      capabilities: registration.capabilities,
      ...(registration.limits === undefined
        ? {}
        : { limits: registration.limits }),
    })
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const failures: unknown[] = []
    const records = [...this.providers.values()]
      .sort((left, right) => left.metadata.provider_id.localeCompare(right.metadata.provider_id))
    for (const record of records) {
      try {
        await record.provider.dispose()
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'One or more Model Providers failed to dispose')
    }
  }

  private assertActive(): void {
    if (this.disposed) throw new ProviderRegistryDisposedError()
  }
}
