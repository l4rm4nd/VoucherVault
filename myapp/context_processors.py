from django.utils.crypto import salted_hmac


def pwa_cache_owner(request):
    """
    Opaque per-user tag that lets the PWA detect an account switch and purge
    offline data cached by the previous user. Keyed with SECRET_KEY, so it
    neither exposes nor can be derived from the numeric user id.
    """
    user = getattr(request, 'user', None)
    if user is None or not user.is_authenticated:
        return {}
    tag = salted_hmac('vouchervault.pwa-cache-owner', str(user.pk)).hexdigest()[:32]
    return {'pwa_cache_owner': tag}
