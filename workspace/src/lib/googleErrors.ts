export function googleErrorFromHash(): string | null {
  const code = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('google_error')
  if (!code) return null
  return googleFailureMessage(code)
}

export function googleFailureMessage(code: string): string {
  const messages: Record<string, string> = {
    access_denied: 'Google sign-in was cancelled. Try again or use email.',
    expired_flow: 'This Google sign-in attempt expired. Start again from this page.',
    invalid_state: 'This Google sign-in link is no longer valid. Start again from this page.',
    invalid_response: 'Google did not return the information needed to sign in. Try again or use email.',
    google_account_exists: 'This Google email already has an account. Sign in instead. Guest chats stay with this guest profile on this device.',
    conflict: 'This Google account is already connected to an account. Sign in instead, or choose a different Google account.',
    google_account_not_found: 'No Sing AI account exists for this Google email. Create an account first.',
    not_found: 'No Sing AI account exists for this Google email. Create an account first.',
    google_sign_in_unavailable: 'Google sign-in is not configured on this server. Continue with email or try again later.',
    forbidden: 'This account cannot sign in. Contact support for help.',
    oauth_failed: 'Google sign-in could not be completed. Try again or use email.',
    google_exchange_failed: 'Google could not complete this sign-in. Try again. If it continues, use email or contact support.',
  }
  return messages[code] ?? 'Google sign-in could not be completed. Try again or use email.'
}
