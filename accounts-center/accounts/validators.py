import re

from django.core.exceptions import ValidationError


class RobustPasswordValidator:
    def validate(self, password, user=None):
        if not password:
            return
        if len(set(password.lower())) <= 2 or re.search(r"(.)\1\1\1", password):
            raise ValidationError("This password is too repetitive.")
        lowered = password.lower()
        for sequence in ("0123456789", "abcdefghijklmnopqrstuvwxyz", "qwertyuiop"):
            if any(sequence[index:index + 4] in lowered or sequence[index:index + 4][::-1] in lowered for index in range(len(sequence) - 3)):
                raise ValidationError("This password contains an obvious sequence.")
        local = str(getattr(user, "email", "")).split("@", 1)[0].lower()
        if local and len(local) >= 4 and local in lowered:
            raise ValidationError("This password is too similar to your email.")

    def get_help_text(self):
        return "Use a less repetitive password without obvious sequences or your email name."
