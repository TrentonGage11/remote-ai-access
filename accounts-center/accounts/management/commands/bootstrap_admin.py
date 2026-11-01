from getpass import getpass

from django.conf import settings
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError
from django.core.management.base import BaseCommand, CommandError

from accounts.models import Account


class Command(BaseCommand):
    help = "Create or update the configured initial administrator without exposing the password in shell history."

    def add_arguments(self, parser):
        parser.add_argument("--email", default=settings.ACCOUNT_ADMIN_EMAIL)

    def handle(self, *args, **options):
        email = str(options["email"]).strip().lower()
        if not email or "@" not in email:
            raise CommandError("a valid admin email is required")
        account = Account.objects.filter(email__iexact=email).first()
        created = account is None
        if account is None:
            account = Account(email=email)
        account.role = Account.Role.ADMIN
        account.is_active = True
        account.is_staff = True
        account.is_superuser = True
        if created or not account.has_usable_password():
            first = getpass("New admin password: ")
            second = getpass("Repeat admin password: ")
            if first != second:
                raise CommandError("passwords did not match")
            try:
                validate_password(first, account)
            except ValidationError as exc:
                raise CommandError(" ".join(exc.messages))
            account.set_password(first)
        account.save()
        self.stdout.write(self.style.SUCCESS(f"Administrator ready: {account.email}"))
