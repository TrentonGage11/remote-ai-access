from django.contrib import admin
from django.contrib.auth.admin import UserAdmin

from .models import Account, Invitation


@admin.register(Account)
class AccountAdmin(UserAdmin):
    model = Account
    ordering = ("email",)
    list_display = ("email", "display_name", "role", "is_active", "created_at")
    search_fields = ("email", "display_name")
    fieldsets = ((None, {"fields": ("email", "password")}), ("Profile", {"fields": ("display_name", "role")}), ("Permissions", {"fields": ("is_active", "is_staff", "is_superuser", "groups", "user_permissions")}), ("Dates", {"fields": ("last_login",)}))
    add_fieldsets = ((None, {"classes": ("wide",), "fields": ("email", "password1", "password2", "role", "is_staff", "is_superuser")}),)
    filter_horizontal = ("groups", "user_permissions")


@admin.register(Invitation)
class InvitationAdmin(admin.ModelAdmin):
    list_display = ("email", "created_at", "expires_at", "used_at", "revoked_at")
    readonly_fields = ("token_hash", "created_at", "used_at")
    search_fields = ("email",)

    def has_add_permission(self, request):
        # Invites must be generated through Invitation.issue() so the raw
        # single-use token is shown exactly once and never stored in Django.
        return False
