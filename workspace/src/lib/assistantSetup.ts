import { applyBrandAccent } from './theme'

export const ASSISTANT_SETUP_KEY = 'singai:assistant:setup'

export const ACCENT_COLORS = [
  { name: 'Violet', value: '#5b3df5' },
  { name: 'Teal', value: '#0f9f8f' },
  { name: 'Coral', value: '#f97316' },
  { name: 'Rose', value: '#db2777' },
] as const

export const USE_CASES = ['Work', 'Study', 'Code', 'Writing', 'Just curious'] as const

export interface AssistantSetup {
  name: string
  personality: string
  accentColor: string
  useCase: (typeof USE_CASES)[number]
}

export const DEFAULT_ASSISTANT_SETUP: AssistantSetup = {
  name: 'Sing',
  personality: 'balanced',
  accentColor: ACCENT_COLORS[0].value,
  useCase: 'Work',
}

export function readAssistantSetup(): AssistantSetup {
  try {
    const raw = localStorage.getItem(ASSISTANT_SETUP_KEY)
    if (!raw) return DEFAULT_ASSISTANT_SETUP
    const value = JSON.parse(raw) as Partial<AssistantSetup>
    return {
      name: typeof value.name === 'string' && value.name.trim() ? value.name : DEFAULT_ASSISTANT_SETUP.name,
      personality: typeof value.personality === 'string' ? value.personality : DEFAULT_ASSISTANT_SETUP.personality,
      accentColor: ACCENT_COLORS.some((color) => color.value === value.accentColor)
        ? value.accentColor!
        : DEFAULT_ASSISTANT_SETUP.accentColor,
      useCase: USE_CASES.includes(value.useCase as AssistantSetup['useCase'])
        ? value.useCase as AssistantSetup['useCase']
        : DEFAULT_ASSISTANT_SETUP.useCase,
    }
  } catch {
    return DEFAULT_ASSISTANT_SETUP
  }
}

export function persistAssistantSetup(setup: AssistantSetup): void {
  localStorage.setItem(ASSISTANT_SETUP_KEY, JSON.stringify(setup))
  localStorage.setItem('sing-ai-accent', setup.accentColor)
  applyBrandAccent(setup.accentColor)
  window.dispatchEvent(new Event('singai:assistant-setup-updated'))
}
