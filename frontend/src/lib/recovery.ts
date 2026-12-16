export interface RecoveryInfo { title: string; explanation: string; account?: boolean; verify?: boolean; signIn?: boolean }

export function explainError(message = '', code = '', guest = false): RecoveryInfo {
  const text = `${code} ${message}`.toLowerCase()
  if (/tools_unavailable|tool-free request|tools are unavailable/.test(text)) return {
    title: 'This request needs a different approach',
    explanation: guest ? 'The model tried to use a tool, but guest chats support text only. Ask for a text-only answer, or create an account to use account features.' : 'The model tried to use a tool that is unavailable for this request. Try a text-only question or check your model and account access.', account: guest,
  }
  if (/guest_feature_unavailable|guest chat supports text/.test(text)) return { title: 'Try a text question', explanation: 'Attachments and tools need an account. Your question is still here: remove the attachment to continue as a guest, or create an account.', account: true }
  if (/guest_rate_limited/.test(text)) return { title: 'Take a short pause', explanation: message, account: guest }
  if (/insufficient_credits|insufficient credits|not enough credit|credit.*exhaust|credit.*limit/.test(text)) return { title: guest ? 'Your guest credits cannot cover this response' : 'This response needs more credits', explanation: message || 'There are not enough available credits to start this response. Try a shorter question or review your account balance.', account: guest }
  if (/email_not_verified|verify your email/.test(text)) return { title: 'One more step for this feature', explanation: 'Verify your email address to use this feature. Your chat and draft are still here.', verify: true }
  if (/google_account_exists|already.*(account|email)|account.*already exists/.test(text)) return { title: 'You already have an account', explanation: 'Sign in to your existing account to continue. Chats from this guest profile stay on this device under the guest profile.', signIn: true }
  if (/google_account_not_found|no sing ai account|no.*account exists for this google/.test(text)) return { title: 'Create your account first', explanation: message, account: true }
  if (/google_sign_in_unavailable|google.*not configured/.test(text)) return { title: 'Google sign-in is not ready', explanation: 'Google sign-in is unavailable on this server. You can continue with email, or try Google again later.' }
  if (/unauthorized|authentication required|session.*expired/.test(text)) return { title: 'Sign in to continue', explanation: 'Your session is no longer available. Sign in again to continue.', signIn: true }
  if (/rate_limited|too many|429/.test(text)) return { title: 'Please try again shortly', explanation: message || 'The service is handling too many requests. Wait briefly before trying again.' }
  if (/failed to fetch|network|offline|connection|load failed/.test(text)) return { title: 'The connection was interrupted', explanation: `${message || 'We could not reach the service.'} Check your connection and try again. Any response text already received is preserved.` }
  return { title: 'We could not finish this step', explanation: message || 'Please try again. Any text already received is preserved.' }
}
