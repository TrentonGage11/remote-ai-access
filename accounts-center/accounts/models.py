import hashlib
import secrets
import uuid
from datetime import timedelta

from django.conf import settings
from django.contrib.auth.models import AbstractBaseUser, BaseUserManager, PermissionsMixin
from django.db import models
from django.db.models.functions import Lower
from django.core.validators import validate_email
from django.utils import timezone


class AccountManager(BaseUserManager):
    def get_by_natural_key(self, username):
        return self.get(email__iexact=str(username).strip().lower())

    def create_user(self, email, password=None, **extra_fields):
        email = self.normalize_email(email).lower()
        if not email:
            raise ValueError("email is required")
        user = self.model(email=email, **extra_fields)
        user.set_password(password)
        user.save(using=self._db)
        return user

    def create_superuser(self, email, password=None, **extra_fields):
        extra_fields.setdefault("is_staff", True)
        extra_fields.setdefault("is_superuser", True)
        extra_fields.setdefault("role", Account.Role.ADMIN)
        return self.create_user(email, password, **extra_fields)


class Account(AbstractBaseUser, PermissionsMixin):
    class Role(models.TextChoices):
        ADMIN = "admin", "Administrator"
        USER = "user", "User"

    public_id = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    email = models.EmailField(unique=True)
    display_name = models.CharField(max_length=120, blank=True)
    role = models.CharField(max_length=16, choices=Role.choices, default=Role.USER)
    is_active = models.BooleanField(default=True)
    is_staff = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    USERNAME_FIELD = "email"
    REQUIRED_FIELDS = []
    objects = AccountManager()

    class Meta:
        constraints = [models.UniqueConstraint(Lower("email"), name="accounts_email_ci_unique")]

    def save(self, *args, **kwargs):
        self.email = str(self.email or "").strip().lower()
        super().save(*args, **kwargs)

    def clean(self):
        self.email = str(self.email or "").strip().lower()
        validate_email(self.email)
        super().clean()

    def __str__(self):
        return self.email


class Invitation(models.Model):
    email = models.EmailField(blank=True)
    token_hash = models.CharField(max_length=64, unique=True)
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="issued_invitations")
    created_at = models.DateTimeField(auto_now_add=True)
    expires_at = models.DateTimeField()
    used_at = models.DateTimeField(null=True, blank=True)
    revoked_at = models.DateTimeField(null=True, blank=True)

    @classmethod
    def issue(cls, created_by, email="", ttl_hours=None):
        raw = secrets.token_urlsafe(32)
        hours = ttl_hours or settings.INVITE_TTL_HOURS
        invite = cls.objects.create(
            email=str(email or "").strip().lower(),
            token_hash=hashlib.sha256(raw.encode()).hexdigest(),
            created_by=created_by,
            expires_at=timezone.now() + timedelta(hours=hours),
        )
        return invite, raw

    def consume(self, raw_token):
        digest = hashlib.sha256(str(raw_token).encode()).hexdigest()
        if not secrets.compare_digest(digest, self.token_hash):
            return False
        now = timezone.now()
        updated = type(self).objects.filter(
            pk=self.pk,
            used_at__isnull=True,
            revoked_at__isnull=True,
            expires_at__gt=now,
        ).update(used_at=now)
        return updated == 1
