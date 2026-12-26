import { authApi, type User } from './api'

export async function startGoogleAuth(
  intent: 'signup' | 'login',
  termsAccepted: boolean,
  personality: string,
  personalizationEnabled?: boolean,
): Promise<User | null> {
  const flow = await authApi.startGoogle(intent, termsAccepted, personality, personalizationEnabled)
  const isDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

  if (!isDesktop) {
    if (flow.desktop) throw new Error('Google sign-in returned an invalid browser flow.')
    window.location.assign(flow.authorization_url)
    return null
  }
  if (!flow.desktop || !flow.poll_secret) {
    throw new Error('Google sign-in could not start in the desktop app.')
  }

  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('plugin:opener|open_url', { url: flow.authorization_url })

  const deadline = Date.now() + 9 * 60 * 1000
  while (Date.now() < deadline) {
    const result = await authApi.pollGoogle(flow.flow_id, flow.poll_secret)
    if (result.status === 'complete') {
      if (!result.user || !result.token) {
        throw new Error('Google sign-in completed without a desktop session.')
      }
      return result.user
    }
    await new Promise((resolve) => window.setTimeout(resolve, 2000))
  }
  throw new Error('Google sign-in expired. Please try again.')
}
