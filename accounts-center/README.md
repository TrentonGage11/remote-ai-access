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

The Node app will eventually use this service as its identity provider. The
first integration should add a short-lived, signed login handoff and stable
user ID, then enforce workspace ownership in Node. Do not treat a workspace
code as a credential.
