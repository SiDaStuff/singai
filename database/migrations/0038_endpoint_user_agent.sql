-- 0038_endpoint_user_agent.sql
-- Per-endpoint outbound User-Agent override.
--
-- Some OpenAI-compatible gateways (e.g. certain providers that also serve
-- GitHub Copilot) reject requests whose User-Agent looks like a generic HTTP
-- client with HTTP 403. The admin can now set a User-Agent string per endpoint
-- (in the endpoint editor) that is sent as the `User-Agent` header on every
-- request to that endpoint. An empty value keeps the reqwest default, so
-- existing endpoints are unaffected.

PRAGMA user_version = 38;

ALTER TABLE provider_connections ADD COLUMN user_agent TEXT;