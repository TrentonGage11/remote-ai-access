import ipaddress

from django.conf import settings


def axes_client_ip(request):
    """Trust the proxy-provided client address only from configured proxies."""
    remote = str(request.META.get("REMOTE_ADDR") or "").strip()
    if remote not in set(getattr(settings, "ACCOUNT_CENTER_TRUSTED_PROXY_IPS", [])):
        return remote or None
    candidate = str(request.META.get("HTTP_X_REAL_IP") or "").strip()
    try:
        ipaddress.ip_address(candidate)
    except ValueError:
        return remote or None
    return candidate


def axes_username(request, credentials=None):
    value = (credentials or {}).get("username") if credentials else None
    if value is None:
        value = request.POST.get("username")
    return str(value or "").strip().lower()
