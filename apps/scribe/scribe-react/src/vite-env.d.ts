/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string
  readonly VITE_API_KEY?: string
  readonly VITE_SUPABASE_PROJECT_URL?: string
  readonly VITE_PUBLIC_APP_URL?: string
  readonly VITE_SESSION_EXPIRY_SECONDS?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
