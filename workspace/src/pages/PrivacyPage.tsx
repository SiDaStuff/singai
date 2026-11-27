import { LegalSection, LegalShell } from '../components/LegalShell'

export function PrivacyPage() {
  return (
    <LegalShell title="Privacy Policy" updated="2026-11-20">
      <LegalSection title="1. Scope and who we are">
        <p>
          This Privacy Policy explains how Sing Developments (“Sing Developments,” “we,” “us,”
          or “our”) collects, uses, discloses, retains, and protects information when you use
          Sing AI and related services (the “Service”). It applies to account holders, visitors,
          and people whose information is included in content submitted to the Service. By using
          the Service, you acknowledge the practices described here.
        </p>
        <p>
          Sing AI is designed around local-first conversations. Your chats, messages, documents,
          attachments, and saved memories are stored in your browser’s local storage or IndexedDB
          rather than in a server-side conversation database. This design does not mean that no
          information leaves your device: account data, operational metadata, and the content
          needed to answer a request may be transmitted to us and to the providers used for that
          request.
        </p>
      </LegalSection>

      <LegalSection title="2. Information we collect">
        <p>We collect information in the following categories:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong>Account information:</strong> your email address, unique username, display
            name, password hash, account role and status, email verification state, onboarding
            and terms/privacy acceptance timestamps, personality choice, and personalization
            preference.
          </li>
          <li>
            <strong>Content you provide:</strong> prompts, messages, conversation context,
            instructions, files, images, documents, saved memories, and other material you choose
            to submit. Most conversation content is stored locally on your device, but relevant
            portions are processed and transmitted when you request a response or use a tool.
          </li>
          <li>
            <strong>Usage and operational data:</strong> model and tool identifiers, request and
            reservation identifiers, timestamps, token counts, credit charges and balances,
            allowance and grant records, error and completion states, concurrency information,
            and administrative audit events. These records are intended to be content-free and
            are used for accounting, security, troubleshooting, and service operation.
          </li>
          <li>
            <strong>Technical information:</strong> IP address, browser and device information,
            request headers, session identifiers, cookie data, approximate timing and performance
            information, and security logs. We may use this information to authenticate sessions,
            prevent abuse, and diagnose failures.
          </li>
          <li>
            <strong>Communications:</strong> information you provide when contacting an
            administrator or support channel, including your email address and the contents of
            your request.
          </li>
        </ul>
        <p>
          We do not intentionally collect government identification numbers, payment card data,
          or precise location information. Please do not submit sensitive personal information,
          regulated data, or third-party secrets unless you have a lawful basis and understand
          the risks.
        </p>
      </LegalSection>

      <LegalSection title="3. Local storage, attachments, and generated media">
        <p>
          Conversations, messages, documents, saved memories, and media are generally kept in
          your browser. You can delete local conversations and clear local storage through the
          Service or your browser. Clearing browser data, using private browsing, changing
          browsers or devices, or losing a device may permanently delete this content. We cannot
          restore content that exists only in your browser.
        </p>
        <p>
          Uploaded files and generated media are processed in memory for the request in which
          they are used. The backend does not intentionally persist their binary content to its
          database or disk. Generated media is returned to your browser for the session and may
          be stored locally by your browser. A file may need to be uploaded again for a later
          request. Do not assume that a file remains available on the server after a turn ends.
        </p>
      </LegalSection>

      <LegalSection title="4. How we use information">
        <p>We use information to:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>Create and administer accounts, authenticate sessions, and provide the Service.</li>
          <li>
            Generate responses and media, route requests to models, execute tools, and maintain
            conversation context for the current turn.
          </li>
          <li>
            Remember your preferences, including personality and personalization settings, when
            you enable those features.
          </li>
          <li>
            Calculate usage, maintain credit balances and allowances, prevent double charging,
            and provide account and administrative reporting.
          </li>
          <li>
            Secure the Service, detect and prevent fraud, abuse, unauthorized access, and other
            harmful activity, and enforce our Terms.
          </li>
          <li>
            Debug, monitor, maintain, and improve performance, reliability, accessibility, and
            user experience.
          </li>
          <li>
            Respond to support requests, communicate service changes or security notices, and
            comply with legal obligations.
          </li>
        </ul>
        <p>
          Where applicable law requires a legal basis, we rely on performance of our contract
          with you, our legitimate interests in operating and securing the Service, compliance
          with legal obligations, and your consent for optional processing such as certain
          personalization features. You may withdraw consent where processing is based on
          consent, without affecting earlier lawful processing.
        </p>
      </LegalSection>

      <LegalSection title="5. Model providers and other recipients">
        <p>
          To generate a response or use a tool, we may send the current prompt, relevant
          conversation context, instructions, attachments, tool arguments, and related technical
          information to the model or service provider selected for that request. Providers may
          process this information under their own privacy policies, retention practices, and
          security controls. Their practices are not controlled by us, and you should review the
          terms applicable to the provider you use.
        </p>
        <p>We may also disclose information to:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            Hosting, infrastructure, email, analytics, security, and other vendors that process
            information on our behalf under contractual or confidentiality obligations.
          </li>
          <li>
            Administrators of your Sing AI instance, who may manage accounts, model access,
            credits, security settings, and operational records.
          </li>
          <li>
            Law enforcement, regulators, courts, or other parties when disclosure is required by
            law, legal process, or a valid request, or when necessary to protect rights, safety,
            property, users, or the public.
          </li>
          <li>
            A successor or purchaser in connection with a merger, acquisition, financing,
            reorganization, or sale of assets, subject to appropriate confidentiality and legal
            safeguards.
          </li>
        </ul>
        <p>
          We do not sell your personal information for money and do not share it for cross-
          context behavioral advertising. We do not use your private conversation content to
          build a public profile of you.
        </p>
      </LegalSection>

      <LegalSection title="6. Personalization and saved memory">
        <p>
          If you enable personalization, the assistant may use your display name and saved
          memories to tailor responses. Saved memories are stored locally in your browser and
          may be included in the context sent to a model when relevant. If you disable
          personalization, the assistant does not intentionally include your name or saved
          memories in its prompts. You can change this preference in Settings and delete saved
          memories through the local storage controls.
        </p>
        <p>
          Disabling personalization does not remove account information, operational records, or
          content already processed for an earlier request, and it does not prevent the Service
          from using information needed for security, accounting, or legal compliance.
        </p>
      </LegalSection>

      <LegalSection title="7. Cookies and similar technologies">
        <p>
          We use an HTTP-only session cookie to authenticate you and protect your account. The
          cookie contains a session token, is not readable by ordinary page scripts, and expires
          according to the session settings. We may also use local storage for preferences,
          active conversation identifiers, and local-first content. You can control cookies and
          local storage through your browser, but blocking required storage may prevent sign-in
          or other features from working.
        </p>
      </LegalSection>

      <LegalSection title="8. Retention">
        <p>
          We retain account and operational information for as long as needed to provide the
          Service, maintain security and accounting records, resolve disputes, enforce our
          agreements, and meet legal obligations. Retention periods vary by record type and may
          depend on legal, technical, and operational requirements. Session and verification
          tokens expire according to their configured lifetimes. Credit and audit records may be
          retained after account closure where necessary for legitimate accounting, fraud
          prevention, or legal purposes.
        </p>
        <p>
          Content stored only in your browser remains until you delete it or your browser removes
          it. Content transmitted to a third-party provider is subject to that provider’s
          retention practices. We cannot guarantee deletion from systems or backups that we do
          not control.
        </p>
      </LegalSection>

      <LegalSection title="9. Security">
        <p>
          We use administrative, technical, and organizational measures designed to protect
          information, including password hashing, HTTP-only session cookies, access controls,
          server-side credential storage, request validation, and limits on operational logging.
          Provider credentials are kept server-side and are not intentionally exposed to the
          frontend or included in logs. No method of transmission or storage is completely
          secure, and we cannot guarantee absolute security.
        </p>
        <p>
          You are responsible for using a strong password, protecting your device and browser,
          keeping software up to date, and signing out on shared devices. Notify an administrator
          promptly if you suspect unauthorized access or a security incident.
        </p>
      </LegalSection>

      <LegalSection title="10. Your rights and choices">
        <p>
          Depending on where you live, you may have rights to access, correct, delete, restrict,
          object to, or receive a copy of your personal information, and to withdraw consent.
          You may also have the right to lodge a complaint with a data protection authority.
          These rights may be subject to exceptions and identity verification.
        </p>
        <p>
          You can update your display name, username, personality, and personalization settings
          in the Service, delete local conversations and memories, and clear browser storage.
          To request account deletion or exercise another privacy right, contact the
          administrator of your Sing AI instance or the support channel made available with the
          Service. We may need to verify your identity and may retain information where required
          or permitted by law.
        </p>
      </LegalSection>

      <LegalSection title="11. International processing">
        <p>
          The Service and its providers may process information in countries other than your
          own. Those countries may have different data protection laws. Where required, we use
          appropriate safeguards for international transfers, such as contractual protections,
          and take reasonable steps to protect information during transfer and processing.
        </p>
      </LegalSection>

      <LegalSection title="12. Children’s privacy">
        <p>
          The Service is not directed to children below the minimum age required by applicable
          law. We do not knowingly collect personal information from children who cannot lawfully
          use the Service. If you believe a child has provided information in violation of this
          Policy, contact an administrator so we can review and delete it where appropriate.
        </p>
      </LegalSection>

      <LegalSection title="13. Changes to this Policy">
        <p>
          We may update this Privacy Policy from time to time. We will post the revised version
          with an updated “Last updated” date and provide additional notice where required by law
          or appropriate for a material change. Your continued use of the Service after the
          effective date means you acknowledge the revised Policy.
        </p>
      </LegalSection>

      <LegalSection title="14. Contact">
        <p>
          Questions, requests, or complaints about this Privacy Policy or our handling of
          information should be directed to the administrator of your Sing AI instance or to Sing
          Developments through the support channel made available with the Service.
        </p>
      </LegalSection>
    </LegalShell>
  )
}
