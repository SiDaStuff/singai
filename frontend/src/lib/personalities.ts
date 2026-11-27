// Agent personalities an account may choose (mirrors the backend allowlist in
// `auth::service::PERSONALITIES`). Shared by onboarding and Settings.
export const PERSONALITY_OPTIONS: { value: string; label: string; hint: string }[] = [
  { value: 'balanced', label: 'Balanced', hint: 'Clear, direct and helpful.' },
  { value: 'concise', label: 'Concise', hint: 'As few words as the question allows.' },
  { value: 'friendly', label: 'Friendly', hint: 'Warm and encouraging.' },
  { value: 'professional', label: 'Professional', hint: 'Precise and businesslike.' },
  { value: 'creative', label: 'Creative', hint: 'Ideas and vivid phrasing.' },
]
