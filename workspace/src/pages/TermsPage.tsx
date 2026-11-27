import { LegalSection, LegalShell } from '../components/LegalShell'

export function TermsPage() {
  return (
    <LegalShell title="Terms of Service" updated="2026-11-20">
      <LegalSection title="1. Agreement to these terms">
        <p>
          These Terms of Service (the “Terms”) are a binding agreement between you and Sing
          Developments (“Sing Developments,” “we,” “us,” or “our”) governing your access to and
          use of Sing AI, including its websites, applications, application programming
          interfaces, models, tools, documentation, and related services (collectively, the
          “Service”). By creating an account, accessing the Service, or using any part of it,
          you agree to these Terms and our Privacy Policy. If you do not agree, do not use the
          Service.
        </p>
        <p>
          If you use the Service on behalf of an organization, you represent that you have
          authority to bind that organization, and “you” includes that organization. You must be
          legally capable of entering into this agreement and must meet the minimum age required
          by the laws of your jurisdiction. If you are under the age of legal majority, you may
          use the Service only with the consent and supervision of a parent or legal guardian.
        </p>
      </LegalSection>

      <LegalSection title="2. The Service and how it works">
        <p>
          Sing AI provides access to artificial intelligence models and related tools for
          generating text, images, code, analyses, and other content. The Service may route a
          request to different models or providers, offer optional tools such as web search,
          file analysis, task planning, and document creation, and allow you to choose an agent
          personality and personalization preferences.
        </p>
        <p>
          The Service is designed to store your conversations, messages, attachments, documents,
          and saved memories locally in your browser rather than in a server-side conversation
          database. To answer a request, relevant conversation context, instructions, files, and
          tool inputs may be transmitted to the model or tool provider used for that request.
          Local storage is not a backup: clearing browser data, using a different device or
          browser, or losing access to the device may permanently remove your content.
        </p>
        <p>
          We may add, change, suspend, or discontinue features, models, providers, limits, or
          tools at any time. We do not promise that a particular model, provider, feature, or
          output type will remain available.
        </p>
      </LegalSection>

      <LegalSection title="3. Accounts, registration, and security">
        <p>
          You must provide accurate, current, and complete registration information, including a
          unique username and a valid email address. You must complete the required onboarding
          steps, including acceptance of these Terms and the Privacy Policy, before using the
          Service. You are responsible for maintaining the confidentiality of your password and
          for all activity that occurs through your account, whether or not you authorized it.
        </p>
        <p>
          You may not share your account, sell or transfer access to it, or permit another person
          to use your credentials. Notify the administrator of your Sing AI instance promptly if
          you suspect unauthorized access, a compromised password, or another security incident.
          We are not responsible for losses caused by your failure to protect your credentials.
        </p>
      </LegalSection>

      <LegalSection title="4. Acceptable use">
        <p>You agree to use the Service lawfully and responsibly. You must not:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>Violate any applicable law, regulation, court order, or third-party right.</li>
          <li>
            Generate, solicit, or distribute content that is unlawful, fraudulent, defamatory,
            harassing, hateful, discriminatory, sexually exploitative, or intended to facilitate
            violence, self-harm, or serious harm to others.
          </li>
          <li>
            Use the Service to develop, deploy, or facilitate malware, phishing, unauthorized
            surveillance, weapons, or other dangerous activities.
          </li>
          <li>
            Infringe intellectual property, privacy, publicity, confidentiality, or data
            protection rights, or submit content you do not have the right to use.
          </li>
          <li>
            Attempt to gain unauthorized access to accounts, systems, networks, models, provider
            credentials, or data, or probe, scan, or test vulnerabilities without permission.
          </li>
          <li>
            Interfere with or disrupt the Service, overload infrastructure, bypass rate limits,
            access controls, usage accounting, or security measures, or use automated means to
            scrape or extract the Service except through an authorized interface.
          </li>
          <li>
            Reverse engineer, decompile, or attempt to derive source code, model weights, hidden
            prompts, provider identifiers, or other non-public components, except where such
            restriction is prohibited by law.
          </li>
          <li>
            Misrepresent AI-generated output as human-authored where disclosure is required, or
            use the Service to deceive, manipulate, or exploit others.
          </li>
        </ul>
        <p>
          You are responsible for reviewing applicable laws and for determining whether your
          intended use is permitted. We may investigate suspected misuse and cooperate with law
          enforcement or other lawful requests.
        </p>
      </LegalSection>

      <LegalSection title="5. Your content and permissions">
        <p>
          “Your Content” means the prompts, messages, files, images, documents, instructions,
          memories, and other material you submit to or create with the Service. You retain your
          ownership of Your Content, subject to the rights of others. You grant Sing Developments
          and the providers used to operate the Service a limited, non-exclusive, worldwide
          license to host, process, transmit, reproduce, and display Your Content only as needed
          to provide, maintain, secure, troubleshoot, and improve the Service and to comply with
          law.
        </p>
        <p>
          You represent and warrant that you have all rights, permissions, and lawful bases
          necessary to submit Your Content and to allow this processing. Do not submit sensitive
          personal information, confidential business information, regulated data, or third-party
          secrets unless you are authorized to do so and understand the risks. You are
          responsible for maintaining your own backups and for exporting or saving content you
          want to keep.
        </p>
      </LegalSection>

      <LegalSection title="6. AI-generated output">
        <p>
          AI output is generated probabilistically and may be inaccurate, incomplete, biased,
          offensive, outdated, or unsuitable for your purpose. It may not be unique and may be
          similar to output generated for other users. You must independently verify facts,
          citations, calculations, code, legal or financial information, medical information, and
          any other output before relying on it. The Service is not a substitute for professional
          advice, diagnosis, emergency assistance, or human judgment.
        </p>
        <p>
          Subject to these Terms and applicable law, you may use output generated for you for your
          own lawful purposes. We do not guarantee that output is accurate, original, non-
          infringing, or suitable for publication, commercial use, or any particular decision.
          You are responsible for reviewing, editing, attributing, and using output lawfully and
          for any consequences of publishing or acting on it.
        </p>
      </LegalSection>

      <LegalSection title="7. Third-party models, tools, and links">
        <p>
          The Service may depend on third-party model providers, search services, weather or
          computation services, hosting providers, and other integrations. Those third parties
          may have their own terms, acceptable-use rules, privacy policies, availability limits,
          and data practices. Your use of an integration is subject to the applicable third-party
          terms in addition to these Terms. We are not responsible for third-party services,
          content, outages, errors, or changes.
        </p>
        <p>
          Links to third-party websites are provided for convenience only and do not constitute
          an endorsement. You access third-party websites and services at your own risk.
        </p>
      </LegalSection>

      <LegalSection title="8. Usage limits, credits, and service changes">
        <p>
          Access may be subject to concurrency limits, credit balances, allowances, grants, or
          other operational controls. Credits, allowances, and grants are service access
          mechanisms only: they are not money, stored value, securities, or a transferable
          currency, and they have no cash value. They may expire, be adjusted, or be revoked as
          described in the Service or by an administrator. Unless expressly stated otherwise in a
          separate written agreement, no purchase, refund, exchange, or redemption right applies.
        </p>
        <p>
          We may change pricing, credit rates, allowances, model availability, and usage rules
          prospectively. Historical usage records and charges are not retroactively repriced by a
          later rate change.
        </p>
      </LegalSection>

      <LegalSection title="9. Intellectual property">
        <p>
          The Service, including its software, interface, branding, logos, documentation, model
          routing logic, and underlying technology, is owned by Sing Developments or its
          licensors and is protected by intellectual property laws. Except for the limited right
          to use the Service under these Terms, no ownership or license is granted to you. You
          may not copy, modify, distribute, sell, lease, or create derivative works from the
          Service except as expressly permitted by law or by us in writing.
        </p>
        <p>
          If you provide feedback, suggestions, or ideas, you grant us a perpetual, irrevocable,
          worldwide, royalty-free right to use them without restriction or compensation. You are
          not required to provide feedback.
        </p>
      </LegalSection>

      <LegalSection title="10. Privacy and data handling">
        <p>
          Our Privacy Policy explains what information we collect, how we use and disclose it,
          and the choices available to you. By using the Service, you acknowledge that your
          information will be processed as described there. You are responsible for reviewing the
          Privacy Policy and for making appropriate choices about personalization, saved memory,
          attachments, and browser storage.
        </p>
      </LegalSection>

      <LegalSection title="11. Suspension and termination">
        <p>
          You may stop using the Service at any time. We may suspend, restrict, or terminate your
          access, with or without notice, if we reasonably believe you violated these Terms,
          created a security or legal risk, failed to pay amounts due under a separate agreement,
          or if continued provision would be unlawful or impractical. We may also discontinue the
          Service generally.
        </p>
        <p>
          Upon termination, your right to use the Service ends. Locally stored content remains on
          your device until you delete it, but you may lose access to server-side account data,
          credits, and features. Provisions that by their nature should survive termination,
          including ownership, disclaimers, limitations of liability, indemnity, and dispute
          provisions, survive.
        </p>
      </LegalSection>

      <LegalSection title="12. Disclaimers">
        <p>
          TO THE MAXIMUM EXTENT PERMITTED BY LAW, THE SERVICE AND ALL OUTPUT ARE PROVIDED “AS
          IS” AND “AS AVAILABLE,” WITH ALL FAULTS AND WITHOUT WARRANTY OF ANY KIND. WE DISCLAIM
          ALL EXPRESS, IMPLIED, STATUTORY, AND OTHER WARRANTIES, INCLUDING WARRANTIES OF
          MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, TITLE, NON-INFRINGEMENT, ACCURACY,
          QUIET ENJOYMENT, AND ANY WARRANTY ARISING FROM COURSE OF DEALING OR USAGE OF TRADE.
        </p>
        <p>
          WE DO NOT WARRANT THAT THE SERVICE WILL BE UNINTERRUPTED, SECURE, ERROR-FREE,
          COMPATIBLE WITH YOUR DEVICE, OR FREE OF VIRUSES OR OTHER HARMFUL COMPONENTS, OR THAT
          DEFECTS WILL BE CORRECTED. SOME JURISDICTIONS DO NOT ALLOW CERTAIN DISCLAIMERS, SO
          PARTS OF THIS SECTION MAY NOT APPLY TO YOU.
        </p>
      </LegalSection>

      <LegalSection title="13. Limitation of liability">
        <p>
          TO THE MAXIMUM EXTENT PERMITTED BY LAW, SING DEVELOPMENTS AND ITS AFFILIATES,
          OFFICERS, EMPLOYEES, CONTRACTORS, AND LICENSORS WILL NOT BE LIABLE FOR ANY INDIRECT,
          INCIDENTAL, SPECIAL, CONSEQUENTIAL, EXEMPLARY, OR PUNITIVE DAMAGES, OR FOR LOSS OF
          PROFITS, REVENUE, GOODWILL, DATA, CONTENT, BUSINESS OPPORTUNITY, OR ANTICIPATED
          SAVINGS, ARISING FROM OR RELATED TO THE SERVICE, OUTPUT, THIRD-PARTY SERVICES, OR
          THESE TERMS, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGES.
        </p>
        <p>
          TO THE MAXIMUM EXTENT PERMITTED BY LAW, OUR TOTAL AGGREGATE LIABILITY FOR ALL CLAIMS
          ARISING FROM OR RELATED TO THE SERVICE OR THESE TERMS WILL NOT EXCEED THE GREATER OF
          (A) THE AMOUNT YOU PAID US FOR THE SERVICE IN THE TWELVE MONTHS BEFORE THE EVENT
          GIVING RISE TO THE CLAIM OR (B) ONE HUNDRED U.S. DOLLARS (US$100). THESE LIMITATIONS
          APPLY TO EVERY THEORY OF LIABILITY, INCLUDING CONTRACT, TORT, NEGLIGENCE, STRICT
          LIABILITY, AND STATUTORY CLAIMS.
        </p>
        <p>
          NOTHING IN THESE TERMS EXCLUDES OR LIMITS LIABILITY THAT CANNOT LAWFULLY BE EXCLUDED
          OR LIMITED, INCLUDING LIABILITY FOR DEATH OR PERSONAL INJURY CAUSED BY NEGLIGENCE,
          FRAUD, OR FRAUDULENT MISREPRESENTATION WHERE APPLICABLE.
        </p>
      </LegalSection>

      <LegalSection title="14. Indemnification">
        <p>
          To the extent permitted by law, you agree to defend, indemnify, and hold harmless Sing
          Developments and its affiliates, officers, employees, contractors, and licensors from
          claims, damages, losses, liabilities, costs, and expenses (including reasonable legal
          fees) arising from or related to Your Content, your use of the Service or output, your
          violation of these Terms, or your violation of any law or third-party right. We may
          assume the exclusive defense and control of any matter subject to indemnification, and
          you agree to cooperate with that defense.
        </p>
      </LegalSection>

      <LegalSection title="15. Governing law and disputes">
        <p>
          These Terms are governed by the laws of the jurisdiction in which Sing Developments is
          established, without regard to conflict-of-laws principles, except where mandatory
          consumer protection laws of your residence provide otherwise. You and Sing Developments
          agree to attempt to resolve disputes informally before starting formal proceedings.
          Any dispute that cannot be resolved informally will be brought in the courts of that
          jurisdiction, and each party consents to their jurisdiction, subject to any mandatory
          rights you have to bring a claim in your local courts.
        </p>
        <p>
          You may bring claims only in your individual capacity and not as a plaintiff or class
          member in a purported class, collective, or representative proceeding, to the extent
          such a waiver is permitted by law. If any part of this section is unenforceable, the
          remaining parts remain in effect.
        </p>
      </LegalSection>

      <LegalSection title="16. Changes to these Terms">
        <p>
          We may revise these Terms from time to time. We will post the revised Terms with an
          updated “Last updated” date and, where required by law or appropriate for a material
          change, provide additional notice. Changes take effect when posted unless a later date
          is stated. Your continued use of the Service after the effective date constitutes
          acceptance of the revised Terms. If you do not agree, stop using the Service.
        </p>
      </LegalSection>

      <LegalSection title="17. General">
        <p>
          These Terms, together with the Privacy Policy and any written supplemental terms you
          accept, are the entire agreement between you and Sing Developments regarding the
          Service. If any provision is held invalid or unenforceable, it will be enforced to the
          maximum extent permissible and the remaining provisions will remain in effect. Our
          failure to enforce a provision is not a waiver. You may not assign these Terms without
          our written consent; we may assign them in connection with a merger, acquisition,
          reorganization, or sale of assets. Headings are for convenience only.
        </p>
        <p>
          Questions about these Terms should be directed to the administrator of your Sing AI
          instance or to Sing Developments through the support channel made available with the
          Service.
        </p>
      </LegalSection>
    </LegalShell>
  )
}
