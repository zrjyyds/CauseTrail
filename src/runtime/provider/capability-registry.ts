import {
  createModelCapability,
  createModelIdentity,
  modelIdentityKey,
  type ModelCapability,
  type ModelIdentity,
} from './model-types.js'
import {
  DuplicateModelCapabilityError,
  UnknownModelError,
} from './provider-errors.js'

export type ModelCapabilityRegistration = Readonly<{
  identity: ModelIdentity
  capabilities: ModelCapability
}>

export class ModelCapabilityRegistry {
  private readonly registrations = new Map<string, ModelCapabilityRegistration>()

  register(identity: ModelIdentity, capabilities: ModelCapability): void {
    const normalizedIdentity = createModelIdentity(identity)
    const key = modelIdentityKey(normalizedIdentity)
    if (this.registrations.has(key)) {
      throw new DuplicateModelCapabilityError(normalizedIdentity)
    }
    this.registrations.set(key, Object.freeze({
      identity: normalizedIdentity,
      capabilities: createModelCapability(capabilities),
    }))
  }

  resolve(identity: ModelIdentity): ModelCapability {
    const normalizedIdentity = createModelIdentity(identity)
    const registration = this.registrations.get(modelIdentityKey(normalizedIdentity))
    if (registration === undefined) {
      throw new UnknownModelError(
        normalizedIdentity.provider_id,
        normalizedIdentity.model_id,
        normalizedIdentity.model_version,
      )
    }
    return createModelCapability(registration.capabilities)
  }

  query(identity: ModelIdentity): ModelCapability | undefined {
    const normalizedIdentity = createModelIdentity(identity)
    const registration = this.registrations.get(modelIdentityKey(normalizedIdentity))
    return registration === undefined
      ? undefined
      : createModelCapability(registration.capabilities)
  }

  has(identity: ModelIdentity): boolean {
    return this.registrations.has(modelIdentityKey(createModelIdentity(identity)))
  }

  list(): readonly ModelCapabilityRegistration[] {
    return Object.freeze(
      [...this.registrations.values()]
        .sort((left, right) => modelIdentityKey(left.identity).localeCompare(modelIdentityKey(right.identity)))
        .map(registration => Object.freeze({
          identity: createModelIdentity(registration.identity),
          capabilities: createModelCapability(registration.capabilities),
        })),
    )
  }
}
