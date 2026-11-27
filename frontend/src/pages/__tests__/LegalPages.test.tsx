import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { TermsPage } from '../TermsPage'
import { PrivacyPage } from '../PrivacyPage'

describe('Legal pages', () => {
  it('Terms of Service covers the full agreement sections', () => {
    render(<TermsPage />)
    expect(screen.getByRole('heading', { name: 'Terms of Service' })).toBeInTheDocument()
    for (const section of [
      '1. Agreement to these terms',
      '4. Acceptable use',
      '5. Your content and permissions',
      '6. AI-generated output',
      '8. Usage limits, credits, and service changes',
      '12. Disclaimers',
      '13. Limitation of liability',
      '15. Governing law and disputes',
      '17. General',
    ]) {
      expect(screen.getByRole('heading', { name: section })).toBeInTheDocument()
    }
  })

  it('Privacy Policy covers collection, providers, retention, and rights', () => {
    render(<PrivacyPage />)
    expect(screen.getByRole('heading', { name: 'Privacy Policy' })).toBeInTheDocument()
    for (const section of [
      '2. Information we collect',
      '3. Local storage, attachments, and generated media',
      '5. Model providers and other recipients',
      '6. Personalization and saved memory',
      '8. Retention',
      '10. Your rights and choices',
      '14. Contact',
    ]) {
      expect(screen.getByRole('heading', { name: section })).toBeInTheDocument()
    }
  })
})
