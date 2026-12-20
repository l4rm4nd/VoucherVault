from django.contrib import admin
from .models import *
from django.urls import path
from django.urls import reverse
from django.utils.html import format_html
from django.utils.translation import gettext_lazy as _

class UserProfileAdmin(admin.ModelAdmin):
    list_display = ('user', 'apprise_urls')

class ItemAdmin(admin.ModelAdmin):
    # Specify the fields to display in the list view
    list_display = ('name', 'type', 'issuer', 'issue_date', 'expiry_date', 'value', 'is_used', 'user')
    
    # Specify the fields to search by
    search_fields = ('name', 'type', 'issuer', 'user__username')
    
    # Specify the filters to use in the list view
    list_filter = ('type', 'is_used', 'issue_date', 'expiry_date', 'user')


class AppSettingsAdmin(admin.ModelAdmin):
    list_display = ('api_token', 'updated_at', 'regenerate_token_button')
    readonly_fields = ('api_token', 'updated_at', 'regenerate_token_button')  # Include the button here

    def has_add_permission(self, request):
        # Check if there is already an existing object in the model
        if self.model.objects.count() >= 1:
            return False  # Disallow adding a new object
        else:
            return True   # Allow adding a new object    

    def get_list_display(self, request):
        # The button is only useful to superusers, who are the only ones allowed to use it
        fields = super().get_list_display(request)
        if not request.user.is_superuser:
            fields = tuple(f for f in fields if f != 'regenerate_token_button')
        return fields

    def get_readonly_fields(self, request, obj=None):
        fields = super().get_readonly_fields(request, obj)
        if not request.user.is_superuser:
            fields = tuple(f for f in fields if f != 'regenerate_token_button')
        return fields

    def get_fields(self, request, obj=None):
        fields = super().get_fields(request, obj)
        if not request.user.is_superuser:
            fields = [f for f in fields if f != 'regenerate_token_button']
        return fields

    def regenerate_token_button(self, obj):
        """Link to the confirmation page for regenerating the API token."""
        if obj.pk:  # Only display the button for existing objects
            url = reverse('admin:regenerate_api_token', args=[obj.pk])
            return format_html(
                '<a class="button" href="{}">Regenerate API Token</a>', url
            )
        return "Save this object before regenerating the token."
    regenerate_token_button.short_description = "Actions"
    regenerate_token_button.allow_tags = True

    def get_urls(self):
        """Extend the admin URL patterns to include custom actions."""
        urls = super().get_urls()
        custom_urls = [
            path('<int:pk>/regenerate-token/', self.admin_site.admin_view(self.regenerate_token), name='regenerate_api_token'),
        ]
        return custom_urls + urls

    def regenerate_token(self, request, pk):
        """
        Regenerate the API token. Superusers only: the token grants read access to
        every user's items. GET shows a confirmation page; only a POST (with CSRF
        token) rotates the token, so following a link cannot trigger it.
        """
        from django.contrib import messages
        from django.core.exceptions import PermissionDenied
        from django.http import HttpResponseNotAllowed, HttpResponseRedirect
        from django.shortcuts import get_object_or_404
        from django.template.response import TemplateResponse

        if not request.user.is_superuser:
            raise PermissionDenied

        app_settings = get_object_or_404(AppSettings, pk=pk)
        changelist_url = reverse('admin:myapp_appsettings_changelist')

        if request.method == 'POST':
            app_settings.regenerate_api_token()
            messages.success(request, "API token regenerated successfully!")
            return HttpResponseRedirect(changelist_url)

        if request.method != 'GET':
            return HttpResponseNotAllowed(['GET', 'POST'])

        context = {
            **self.admin_site.each_context(request),
            'title': 'Regenerate API token?',
            'opts': self.model._meta,
            'object': app_settings,
            'changelist_url': changelist_url,
        }
        return TemplateResponse(request, 'admin/myapp/appsettings/regenerate_token_confirm.html', context)

class UserPreferenceAdmin(admin.ModelAdmin):
    list_display = ('user', 'show_issue_date', 'show_expiry_date', 'show_value', 'show_description')
    list_filter = ('show_issue_date', 'show_expiry_date', 'show_value', 'show_description')
    search_fields = ('user__username',)

admin.site.register(Item, ItemAdmin)
admin.site.register(Transaction)
admin.site.register(AppSettings, AppSettingsAdmin)
admin.site.register(UserPreference, UserPreferenceAdmin)
