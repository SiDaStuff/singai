# Workspace placement and Lighthouse audit report

## Result

Workspace appears directly above the composer in both web and Workspace. Shared source validation passes with 101 matching files and 12 documented platform adaptations. Changes are local; production deployment and a new production Lighthouse run have not been performed.

## Audit items, in order

| Item | Work completed | Status / remaining work |
| --- | --- | --- |
| Workspace placement | Moved the WorkspacePanel before Composer in both ChatPageLocal implementations. Added a DOM-order assertion to the existing document workspace test. | Fixed locally; test passes. |
| Anonymous startup 401 | Added GET /api/auth/session, returning 204 for anonymous visitors and the current user for authenticated visitors. Both clients use it; responses are no-store. Authenticated /api/auth/me remains protected. | Fixed locally; deploy backend before either client. |
| Render-blocking entry CSS | Shared Vite plugin embeds entry CSS into the HTML. Keeps the CSS asset available for lazy-chunk dependencies. | Verified in both production bundles. Inlining increases HTML size and trades separate stylesheet caching for one fewer critical request. |
| Onboarding request chain / LCP render delay | Onboarding is included in the entry graph and renders while the session probe is pending. Start actions remain disabled until the probe finishes. | Verified in mobile and desktop browser checks. New production timing scores remain unmeasured. |
| Unused initial JavaScript | Extracted shared transport/session code and deferred the larger API module until an action needs it. Repaired missing streaming auth references in the unfinished refactor. | Browser checks confirm the full API chunk is not requested on initial onboarding. Does not eliminate all unused React/app code. |
| API preconnect | Changed the API preconnect to use-credentials to match credentialed requests. | Source updated in both shells; production network savings require remeasurement. |
| Invalid ARD entries | Added identifier, displayName, supported discovery media type, representativeQueries, and a published product-guide resource. Removed robots/sitemap entries from the discovery manifest. | Local required-field and resource-availability checks pass. Full Lighthouse ARD validation remains to be rerun after deployment. |
| Canonical/discovery links | Aligned canonical URLs, Open Graph URL, robots, sitemap and LLM guidance with ai.singdevelopments.com. | Updated locally. |
| CSP in HTML meta | Removed the duplicate web meta CSP; production web policy is supplied by Cloudflare Pages _headers. Workspace retains its platform policy. | Fixed locally; deployment must serve _headers. |
| HSTS missing preload | Configured two-year max-age, includeSubDomains, and preload. | Header updated; no browser preload-list submission was made. |
| Trusted Types | Added a narrowly used preview HTML policy; staged the web Trusted Types directive in report-only mode. | Partial. Enforcement still requires compatibility validation for artifacts and Pyodide; report-only does not enforce Trusted Types or clear the enforcing-policy audit. |
| CSP host allowlist warning | Existing enforcing policy retained while moving web delivery to headers. | Open. A hash/nonce-based strict policy must be integrated and tested with dynamic loading, sandbox previews, Pyodide, and injected analytics. |
| Cloudflare beacon cache lifetime / legacy JS / compatibility / third-party cost | Identified all as findings for Cloudflare's injected analytics script; documented the Pages setting responsible. | External setting remains unchanged. App code cannot change the vendor script or its response cache lifetime. Disabling automatic Web Analytics injection removes that script but also removes those analytics. |
| Unattributable long task | Removed avoidable startup dependency work as above. | No specific cause established for the reported 71 ms task; requires a fresh trace. |
| Real-user data: No Data | No application error was identified from this message. | Field data requires sufficient eligible real-user measurements; local changes cannot supply it. |
| Accessibility / SEO manual checks | Automated browser checks cover initial layout and pending-session behavior. Existing audit scores were 100 for accessibility and SEO. | Full manual accessibility and structured-data reviews were not performed; no new 100-score claim is made. |

## Validation

- Web production build: passed.
- Workspace frontend production build: passed. Native installer packaging was not run.
- Shared source check: 101 matching files, 12 documented platform adaptations.
- Targeted frontend tests: 123 passed across API, onboarding, preview, auth routing and chat lifecycle suites.
- Workspace-above-composer DOM-order assertion: passed in the updated existing document test.
- Backend session tests: 5 passed, including anonymous, authenticated, expiry and logout behavior. Anonymous session response also checked for no-store.
- Production-bundle browser smoke checks: passed at 1440 px and 390 px for both apps. Verified onboarding before auth completes, disabled pending start action, quiet session response, inline entry CSS, no horizontal overflow, no page/console errors, and deferred full API module.
- ARD required-field/resource checks: passed.
- Lint completed with warnings; warning-free lint is not claimed.
- git diff --check: passed.

The supplied Lighthouse results (97 mobile / 100 desktop performance, 96 best practices, 3/4 agentic browsing) are the baseline. No replacement Lighthouse scores are claimed.

## Deployment

Deploy the backend first, then web and Workspace clients. Confirm production response headers and rerun Lighthouse on mobile and desktop. See deployment.md for the deployment order and Cloudflare analytics notes.

## Verification entry points

- frontend/e2e/audit-smoke.mjs: production bundle smoke checks (requires both builds and installed Microsoft Edge).
- workspace/scripts/check-shared-ui.mjs: shared source and platform boundary checks.
- frontend/src/pages/__tests__/ChatPageLocal.test.tsx: document panel ordering and lifecycle regression.
- backend/tests/api.rs: session endpoint integration coverage.
