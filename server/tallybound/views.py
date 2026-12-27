"""Hold the views that are not in a Django app: the health check, the status
and the pages of the app."""

from django.conf import settings
from django.db import connection
from django.http import Http404, HttpResponse, HttpResponseNotFound, JsonResponse

from accounts.devices import current_device

from . import about
from .http import api


def health(request):
    """Show that the server and its database operate.

    This path is public and it gives only ``ok``. The health check of the
    container uses it.

    :param request: The request.
    :returns: ``{"ok": true}``.
    """
    with connection.cursor() as cursor:
        cursor.execute("SELECT 1")
    return JsonResponse({"ok": True})


@api()
def status(request):
    """Give a signed-in device the data about the server that runs (README,
    "What the server runs").

    ``/api/v1/health`` stays public and gives only ``ok``.

    :param request: The request.
    :returns: The build, the image, the hashes of the app files and the last
        migrations. The deployments are in ``server_report`` (review A.12).
    """
    current_device(request)
    b = about.build()
    return {
        "ok": True,
        "version": b["version"],
        "commit": b["commit"],
        "built": b["built"],
        "image": about.image(),
        "client_sha256": about.client_sha256(),
        "sw_sha256": about.sw_sha256(),
        "migrations": about.migrations(),
    }


def app(request):
    """Send the page of the app for the paths of the app (/join/..., /pair,
    /settings...).

    The page is the same as the page for /. The app, not the server, reads the
    path.

    :param request: The request.
    :returns: ``index.html``, which the browser must examine again each time
        (``no-cache``).
    :raises Http404: If the folder of the built app has no ``index.html``.
    """
    index = settings.CLIENT_DIR / "index.html"
    if not index.is_file():
        raise Http404
    response = HttpResponse(index.read_bytes(), content_type="text/html; charset=utf-8")
    response["Cache-Control"] = "no-cache"
    return response


def docs_missing(request):
    """Send the "not found" page of the user guide for a path in /docs/ that
    the guide does not have.

    Whitenoise sends the pages that the guide has, before a request gets to
    this view.

    :param request: The request.
    :returns: ``404.html`` of the guide, with status 404 and the headers of
        the guide.
    :raises Http404: If the guide has no ``404.html``.
    """
    page = settings.DOCS_DIR / "404.html"
    if not page.is_file():
        raise Http404
    response = HttpResponseNotFound(
        page.read_bytes(), content_type="text/html; charset=utf-8"
    )
    settings.WHITENOISE_ADD_HEADERS_FUNCTION(response, str(page), "/docs/404.html")
    return response
