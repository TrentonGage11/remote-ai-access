from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from django.urls import reverse

from .models import Invitation


@override_settings(ACCOUNT_CENTER_COOKIE_SECURE=False, SECURE_SSL_REDIRECT=False)
class InvitationTests(TestCase):
    def setUp(self):
        self.admin = get_user_model().objects.create_superuser("gage@tg11.org", "A-strong-test-password-123")

    def test_invitation_is_single_use(self):
        invite, raw = Invitation.issue(self.admin, "new@example.com")
        self.assertTrue(invite.consume(raw))
        self.assertFalse(invite.consume(raw))

    def test_invite_registration_validates_password_and_email(self):
        invite, raw = Invitation.issue(self.admin, "new@example.com")
        response = self.client.post(reverse("register_from_invite", args=[raw]), {"email": "not-an-email", "password": "aaaaaaaaaaaa", "password2": "aaaaaaaaaaaa"})
        self.assertEqual(response.status_code, 400)
        self.assertFalse(get_user_model().objects.filter(email="not-an-email").exists())

        invite, raw = Invitation.issue(self.admin, "weak@example.com")
        response = self.client.post(reverse("register_from_invite", args=[raw]), {"email": "weak@example.com", "password": "password1234", "password2": "password1234"})
        self.assertEqual(response.status_code, 400)

    def test_existing_email_does_not_burn_invite(self):
        get_user_model().objects.create_user("existing@example.com", "A-strong-test-password-123")
        invite, raw = Invitation.issue(self.admin, "")
        response = self.client.post(reverse("register_from_invite", args=[raw]), {"email": "existing@example.com", "password": "A-different-strong-password-123", "password2": "A-different-strong-password-123"})
        self.assertEqual(response.status_code, 400)
        invite.refresh_from_db()
        self.assertIsNone(invite.used_at)

    def test_invite_registration_creates_account_and_consumes_invite(self):
        invite, raw = Invitation.issue(self.admin, "new@example.com")
        response = self.client.post(reverse("register_from_invite", args=[raw]), {"email": "NEW@EXAMPLE.COM", "password": "A-strong-test-password-123", "password2": "A-strong-test-password-123"})
        self.assertRedirects(response, "/")
        self.assertTrue(get_user_model().objects.filter(email="new@example.com").exists())
        invite.refresh_from_db()
        self.assertIsNotNone(invite.used_at)
