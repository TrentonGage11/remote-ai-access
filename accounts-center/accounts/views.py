import hashlib

from django.contrib.auth import login
from django.http import HttpResponse, HttpResponseBadRequest
from django.shortcuts import render, redirect
from django.utils import timezone

from .models import Account, Invitation


def healthz(_request):
    return HttpResponse("ok", content_type="text/plain")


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
    if password != confirmation or len(password) < 12:
        return HttpResponseBadRequest("Passwords must match and be at least 12 characters.")
    if Account.objects.filter(email=email).exists():
        return HttpResponseBadRequest("An account with that email already exists.")
    account = Account.objects.create_user(email=email, password=password)
    if not invite.consume(token):
        account.delete()
        return HttpResponseBadRequest("This invitation was already used or expired.")
    login(request, account)
    return redirect("/")
