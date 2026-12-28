# Google sign-in setup

Google sign-in uses a backend authorization-code flow. The backend exchanges the
authorization code and verifies Google's signed ID token; the client secret is
never sent to the browser or desktop app.

## Google Cloud configuration

1. Configure the OAuth consent screen for Sing AI and publish it for the intended
   audience.
2. Create an OAuth client ID with application type **Web application**.
3. Add the exact backend callback URL as an authorized redirect URI:
   `https://<API-host>/api/auth/google/callback`
   (for local development, Google permits `http://localhost` redirect URIs).
4. Put the client ID, client secret, and callback URL in the backend process
   environment or its secret manager:

   ```text
   SING_GOOGLE_CLIENT_ID=<OAuth client ID>
   SING_GOOGLE_CLIENT_SECRET=<OAuth client secret>
   SING_GOOGLE_REDIRECT_URI=https://<API-host>/api/auth/google/callback
   SING_APP_BASE_URL=https://<web-app-host>
   ```

   Never commit the secret or place it in a `VITE_` variable. The three
   `SING_GOOGLE_*` settings must be provided together. If all three are absent,
   Google sign-in is disabled by the backend.

Set `SING_APP_BASE_URL` to the website origin without a page or fragment.
The backend sends browser sign-ins to `/` and new accounts to `/starting`.
Failures return to `/login` or `/register` with a `google_error` query parameter.
For production, the callback is `https://alpha.singdevelopments.com/api/auth/google/callback`
and the website origin is `https://ai.singdevelopments.com`.

Cloudflare Pages serves the app on direct page loads using its default SPA
fallback. Keep the top-level `404.html` absent. On other static hosts, serve
`index.html` for page requests after checking for real files and API routes.

The desktop app
uses the same callback but opens Google in the system browser and receives the
result through a short-lived, one-time backend flow. For local browser testing,
set `SING_APP_BASE_URL` to the local frontend origin (for example
`http://localhost:5173`).

Keep the frontend origin in `SING_ALLOWED_ORIGINS` as usual. The backend trace
layer logs only the request path, not query parameters; configure any reverse
proxy or hosting access logs to redact query strings for the OAuth callback,
which carries a short-lived authorization code.

## Account behavior

- Signup requires the user to check the existing Terms of Service and Privacy
  Policy consent box before Google can be launched.
- A Google identity with a verified email can create an account or link to an
  existing account with that same verified email. Google sign-in from the login
  screen only signs into an existing account; it does not create one.
- When signup starts from a guest session, the account is claimed in place so
  local browser data retains the same owner ID.
- Google-verified accounts are marked email-verified. Password-based signup
  continues to use the existing email-verification flow.
- Chat history and assistant settings remain local to the browser or desktop
  profile. Google sign-in does not upload, back up, or sync them.
