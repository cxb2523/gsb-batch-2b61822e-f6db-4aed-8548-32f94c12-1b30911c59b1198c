export type ResourceType = 'image';

export type Resource = {
  uid: string;
  type: ResourceType;
  path: string;
  object?: object;
  loaded: boolean;
  /** True while a network request for this resource is in flight. */
  loading?: boolean;
  /** True when the resource failed to load after all retries. */
  failed?: boolean;
  /** Internal: how many load attempts were already made. */
  attempts?: number;
};
