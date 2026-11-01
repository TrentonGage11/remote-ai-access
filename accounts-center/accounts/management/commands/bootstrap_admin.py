from getpass import getpass

from django.conf import settings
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
        account, created = Account.objects.get_or_create(email=email, defaults={"role": Account.Role.ADMIN, "is_staff": True, "is_superuser": True})
        account.role = Account.Role.ADMIN
        account.is_staff = True
        account.is_superuser = True
        if created or not account.has_usable_password():
            first = getpass("New admin password: ")
            second = getpass("Repeat admin password: ")
            if first != second:
                raise CommandError("passwords did not match")
            account.set_password(first)
        account.save()
        self.stdout.write(self.style.SUCCESS(f"Administrator ready: {account.email}"))
