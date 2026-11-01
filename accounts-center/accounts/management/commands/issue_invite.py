from django.core.management.base import BaseCommand, CommandError
from django.utils import timezone

from accounts.models import Account, Invitation


class Command(BaseCommand):
    help = "Issue an invite and print the one-time URL."

    def add_arguments(self, parser):
        parser.add_argument("email", nargs="?", default="")
        parser.add_argument("--base-url", default="http://127.0.0.1:8790")

    def handle(self, *args, **options):
        admin = Account.objects.filter(role=Account.Role.ADMIN, is_active=True).order_by("id").first()
        if not admin:
            raise CommandError("bootstrap an administrator first")
        invite, raw = Invitation.issue(admin, options["email"])
        self.stdout.write(self.style.SUCCESS(f"Invite expires: {invite.expires_at.isoformat()}"))
        self.stdout.write(f"{str(options['base_url']).rstrip('/')}/invite/{raw}/")
