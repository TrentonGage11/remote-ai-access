# Remote AI Access accounts center

This is the invite-only Django account service planned for Remote AI Access.
It uses SQLite for the initial deployment and keeps account data separate from
the Node application. The service is intentionally not enabled by the Node app
until the OIDC handoff and workspace-owner migration are verified.

## Initial policy

- Public signup is disabled.
- An administrator creates a single-use, expiring invitation.
- The initial administrator is configured with `ACCOUNT_ADMIN_EMAIL` (for this
  deployment: `gage@tg11.org`). No password is stored in the repository.
- Passwords are handled by Django's PBKDF2 hasher by default; Argon2 can be
  enabled later when the production dependency is installed.
- SQLite is suitable for the current single-server deployment. Move to
  PostgreSQL before multi-instance SaaS operation.
- The account center has not been deployed yet, so the initial migration is
  intentionally kept as a clean squashed schema. Once deployed, never rewrite
  an applied migration; add a new migration for every schema change.

## Local setup

```text
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
python manage.py migrate
python manage.py bootstrap_admin --email gage@tg11.org
python manage.py runserver 127.0.0.1:8790
```

For production, bind the service to loopback or a Unix socket behind the TLS
proxy, set `ACCOUNT_CENTER_TRUSTED_PROXY_IPS` to that proxy's address, and
provide `X-Real-IP` from the proxy. Do not trust arbitrary forwarded headers.

Deployment templates live in `deployment/remote-ai-access-accounts.service` and
`apache/remote-ai-access-accounts.tg11.org.conf`. The Apache template overwrites
both forwarded headers and proxies only to loopback. The service account needs
write access only to `data/` and `staticfiles/`.

The bootstrap command never accepts a password on the command line. It creates
or updates the admin account and prompts locally when a password is needed.

## Integration boundary

Remote AI Access now has an optional relying-party integration for the existing
TG11 Accounts OIDC provider. Enable `TG11_OIDC_ENABLED`, register the exact
`/auth/tg11/callback` URL, and keep `TG11_OIDC_SESSION_SECRET` outside the
repository. The Node app verifies issuer, audience, nonce, expiry, RS256
signature, and PKCE before creating its own short-lived session. The returned
OIDC `sub` is the stable TG11 UUID; email is display metadata only.

The Django account center remains a separate local account service for future
per-user ownership and administration. Do not treat a workspace code as a
credential. Set `TG11_OIDC_WORKSPACE_OWNERSHIP=true` and map TG11 subject UUIDs
to workspace codes in `TG11_OIDC_WORKSPACES_JSON` before using this as a
multi-user SaaS boundary. Email addresses are deliberately not ownership keys.
