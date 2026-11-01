import hashlib

from django.contrib.auth import login
from django.contrib.auth.forms import AuthenticationForm
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError
from django.core.validators import validate_email
from django.db import transaction
from django.db.utils import IntegrityError, OperationalError
from django.http import HttpResponse, HttpResponseBadRequest
from django.shortcuts import render, redirect
from django.utils import timezone
from django.views.decorators.cache import never_cache

from .models import Account, Invitation


class EmailAuthenticationForm(AuthenticationForm):
    def clean_username(self):
        return str(self.cleaned_data.get("username") or "").strip().lower()


def healthz(_request):
    return HttpResponse("ok", content_type="text/plain")


@never_cache
def register_from_invite(request, token):
    invite = Invitation.objects.filter(token_hash=hashlib.sha256(token.encode()).hexdigest()).first()
    if not invite or invite.used_at or invite.revoked_at or invite.expires_at <= timezone.now():
        return HttpResponseBadRequest("This invitation is invalid or expired.")
    if request.method == "GET":
        return render(request, "accounts/register.html", {"invite": invite, "token": token})
    email = str(request.POST.get("email") or invite.email).strip().lower()
    password = str(request.POST.get("password") or "")
    confirmation = str(request.POST.get("password2") or "")
    if invite.email and email != invite.email:
        return HttpResponseBadRequest("This invitation is restricted to a different email address.")
    try:
        validate_email(email)
        if len(email) > 254:
            raise ValidationError("email is too long")
        if password != confirmation:
            raise ValidationError("Passwords must match.")
        validate_password(password, Account(email=email))
    except ValidationError as exc:
        return HttpResponseBadRequest(" ".join(exc.messages))
    if Account.objects.filter(email__iexact=email).exists():
        return HttpResponseBadRequest("This invitation is invalid or expired.")
    try:
        with transaction.atomic():
            if not invite.consume(token):
                return HttpResponseBadRequest("This invitation is invalid or expired.")
            account = Account.objects.create_user(email=email, password=password)
    except (IntegrityError, OperationalError):
        return HttpResponse("Account creation is temporarily busy; please retry.", status=503, content_type="text/plain")
    login(request, account, backend="django.contrib.auth.backends.ModelBackend")
    return redirect("/")


def home(request):
    if not request.user.is_authenticated:
        return redirect("login")
    return render(request, "accounts/home.html")
