/** Pure Pi model grammar, shared by the resolved roster and native worker. */
export const piProviderId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_.:-]+$/.test(id);
export const piProviderKey = (id: string) => id.toLowerCase();

export function splitPiModel(model?: string | null) {
  const slash = model?.indexOf('/') ?? -1;
  const prefix = slash > 0 ? model!.slice(0, slash) : undefined;
  return piProviderId(prefix) ? { provider: prefix, local: model!.slice(slash + 1) }
    : { provider: undefined, local: model ?? undefined };
}
export const qualifiedPiProvider = (model?: string | null) => splitPiModel(model).provider;

export function matchesPiModel(argument: string | null | undefined, observed?: { provider: string; id: string }) {
  if (argument == null) return true;
  const { provider, local } = splitPiModel(argument);
  return !!observed && observed.id === local && (!provider ||
    (typeof observed.provider === 'string' && piProviderKey(provider) === piProviderKey(observed.provider)));
}

export const piModelKey = (model: string) => {
  const { provider, local } = splitPiModel(model);
  return provider ? `${piProviderKey(provider)}/${local}` : model;
};