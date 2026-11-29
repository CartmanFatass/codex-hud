import type { RolePlace } from '../exhausted.js';

export const piProviderId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_.:-]+$/.test(id);
export const piProviderKey = (id: string) => id.toLowerCase();
export const piProviderSwitch = (id: string) => `pi:${piProviderKey(id)}`;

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
export const quotaKey = (key: string) => key.startsWith('pi:') ? `pi:${piModelKey(key.slice(3))}` : key;

type Target = Pick<RolePlace, 'harness' | 'agent' | 'tool' | 'provider'>;
export function modelIdentity(place: Target, model: string | null, pi = place.harness === 'pi' ? splitPiModel(model) : undefined) {
  if (place.harness === 'cli') return { kind: 'cli', agent: place.agent, model } as const;
  if (place.harness === 'bro') return { kind: 'browser', tool: place.tool, site: place.provider, model } as const;
  if (model === null) return { kind: 'pi-native' } as const;
  const { provider, local } = pi!;
  return provider ? { kind: 'pi-qualified', providerKey: piProviderKey(provider), localExact: local! } as const
    : { kind: 'pi-bare', localExact: model } as const;
}

export const placeSwitch = (place: Target) => place.harness === 'pi' ? 'pi'
  : place.harness === 'cli' ? `cli:${place.agent}` : `bro:${place.tool}`;
export const switchIds = (place: Target, provider?: string | null): string[] =>
  place.harness === 'pi' && provider ? ['pi', piProviderSwitch(provider)] : [placeSwitch(place)];

export function placeKey(place: Target & { model?: string }, resolvedModel?: string | null): string {
  return identityQuotaKey(modelIdentity(place, place.model ?? resolvedModel ?? null));
}
export function identityQuotaKey(identity: ReturnType<typeof modelIdentity>): string {
  switch (identity.kind) {
    case 'pi-qualified': return `pi:${identity.providerKey}/${identity.localExact}`;
    case 'pi-bare': return `pi:${identity.localExact}`;
    case 'pi-native': return 'pi:';
    case 'cli': return `cli:${identity.agent ?? ''}:${identity.model ?? ''}`;
    case 'browser': return `bro:${identity.tool ?? ''}:${identity.site ?? ''}:${identity.model ?? ''}`;
  }
}
