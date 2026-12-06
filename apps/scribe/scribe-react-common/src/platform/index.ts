export type { KeyValueStore, AsyncKeyValueBackend } from './keyValueStore'
export { LocalStorageKeyValueStore, MemoryKeyValueBackend, CachedKeyValueStore } from './keyValueStore'
export type { Platform } from './platform'
export { createWebPlatform, getPlatform, setPlatform, resetPlatform } from './platform'
