from pathlib import Path
import os

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
DATA_DIR.mkdir(parents=True, exist_ok=True)
SECRET_KEY = os.environ.get("ACCOUNT_CENTER_SECRET_KEY", "development-only-change-me")
DEBUG = os.environ.get("ACCOUNT_CENTER_DEBUG", "false").lower() == "true"
if not DEBUG and (SECRET_KEY == "development-only-change-me" or len(SECRET_KEY) < 50 or len(set(SECRET_KEY)) < 5 or SECRET_KEY.startswith("django-insecure-")):
    raise RuntimeError("ACCOUNT_CENTER_SECRET_KEY must be set to a random value of at least 50 characters")
ALLOWED_HOSTS = [host.strip() for host in os.environ.get("ACCOUNT_CENTER_ALLOWED_HOSTS", "127.0.0.1,localhost").split(",") if host.strip()]
ROOT_URLCONF = "config.urls"
WSGI_APPLICATION = "config.wsgi.application"
ASGI_APPLICATION = "config.asgi.application"

INSTALLED_APPS = [
    "django.contrib.admin",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    "django.contrib.messages",
    "django.contrib.staticfiles",
    "axes",
    "accounts",
]

MIDDLEWARE = [
    "django.middleware.security.SecurityMiddleware",
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
    "axes.middleware.AxesMiddleware",
]

TEMPLATES = [{
    "BACKEND": "django.template.backends.django.DjangoTemplates",
    "DIRS": [BASE_DIR / "templates"],
    "APP_DIRS": True,
    "OPTIONS": {"context_processors": [
        "django.template.context_processors.request",
        "django.contrib.auth.context_processors.auth",
        "django.contrib.messages.context_processors.messages",
    ]},
}]

DATABASE_PATH = Path(os.environ.get("ACCOUNT_CENTER_DB_PATH", str(DATA_DIR / "accounts.sqlite3")))
DATABASE_PATH.parent.mkdir(parents=True, exist_ok=True)
DATABASES = {"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": DATABASE_PATH, "OPTIONS": {"timeout": 20, "transaction_mode": "IMMEDIATE"}}}
AUTH_USER_MODEL = "accounts.Account"
AUTHENTICATION_BACKENDS = [
    "axes.backends.AxesStandaloneBackend",
    "django.contrib.auth.backends.ModelBackend",
]
AXES_FAILURE_LIMIT = 5
AXES_COOLOFF_TIME = 1
AXES_RESET_ON_SUCCESS = True
AXES_LOCKOUT_PARAMETERS = ["ip_address", "username"]
AXES_CLIENT_IP_CALLABLE = "accounts.security.axes_client_ip"
AXES_USERNAME_CALLABLE = "accounts.security.axes_username"
AUTH_PASSWORD_VALIDATORS = [
    {"NAME": "django.contrib.auth.password_validation.UserAttributeSimilarityValidator"},
    {"NAME": "django.contrib.auth.password_validation.MinimumLengthValidator", "OPTIONS": {"min_length": 12}},
    {"NAME": "django.contrib.auth.password_validation.CommonPasswordValidator"},
    {"NAME": "django.contrib.auth.password_validation.NumericPasswordValidator"},
    {"NAME": "accounts.validators.RobustPasswordValidator"},
]
LANGUAGE_CODE = "en-us"
TIME_ZONE = "UTC"
USE_I18N = True
USE_TZ = True
STATIC_URL = "static/"
STATIC_ROOT = BASE_DIR / "staticfiles"
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
LOGIN_URL = "/login/"
LOGIN_REDIRECT_URL = "/"
SESSION_COOKIE_AGE = 12 * 60 * 60
SESSION_COOKIE_HTTPONLY = True
SESSION_COOKIE_SAMESITE = "Lax"
SESSION_COOKIE_SECURE = os.environ.get("ACCOUNT_CENTER_COOKIE_SECURE", "true").lower() == "true"
SESSION_COOKIE_NAME = "__Host-raa_accounts_session" if SESSION_COOKIE_SECURE else "raa_accounts_session"
CSRF_COOKIE_SECURE = SESSION_COOKIE_SECURE
CSRF_COOKIE_NAME = "__Host-raa_accounts_csrf" if SESSION_COOKIE_SECURE else "raa_accounts_csrf"
SECURE_SSL_REDIRECT = os.environ.get("ACCOUNT_CENTER_SSL_REDIRECT", "true").lower() == "true"
SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")
SECURE_HSTS_SECONDS = int(os.environ.get("ACCOUNT_CENTER_HSTS_SECONDS", "300"))
SECURE_HSTS_INCLUDE_SUBDOMAINS = True
SECURE_HSTS_PRELOAD = os.environ.get("ACCOUNT_CENTER_HSTS_PRELOAD", "false").lower() == "true"
SECURE_REDIRECT_EXEMPT = [r"^healthz/?$"]
CSRF_TRUSTED_ORIGINS = [origin.strip().rstrip("/") for origin in os.environ.get("ACCOUNT_CENTER_CSRF_TRUSTED_ORIGINS", "").split(",") if origin.strip()]
ACCOUNT_ADMIN_EMAIL = os.environ.get("ACCOUNT_ADMIN_EMAIL", "").strip().lower()
if not ACCOUNT_ADMIN_EMAIL and not DEBUG:
    raise RuntimeError("ACCOUNT_ADMIN_EMAIL must be set in production")
ACCOUNT_CENTER_PUBLIC_URL = os.environ.get("ACCOUNT_CENTER_PUBLIC_URL", "").strip().rstrip("/")
INVITE_TTL_HOURS = max(1, min(168, int(os.environ.get("ACCOUNT_INVITE_TTL_HOURS", "72"))))
ACCOUNT_CENTER_ENV = os.environ.get("ACCOUNT_CENTER_ENV", "development").strip().lower()
ACCOUNT_CENTER_TRUSTED_PROXY_IPS = [value.strip() for value in os.environ.get("ACCOUNT_CENTER_TRUSTED_PROXY_IPS", "127.0.0.1").split(",") if value.strip()]
if ACCOUNT_CENTER_ENV == "production" and (DEBUG or not SESSION_COOKIE_SECURE):
    raise RuntimeError("production accounts center requires DEBUG=false and secure cookies")
