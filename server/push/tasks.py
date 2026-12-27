"""Send the reminders when their time comes."""

import logging

import requests
from celery import shared_task
from django.utils import timezone

from workspaces.models import Membership

from . import send
from .alerts import alert  # noqa: F401  (registered with the worker, which imports tasks modules)
from .models import Reminder
from .views import payload

log = logging.getLogger(__name__)


@shared_task
def send_due_reminders(batch: int = 200) -> int:
    """Send each reminder one time when its time comes.

    The scheduler runs this job at short intervals.

    :param batch: The maximum number of reminders for one run.
    :returns: The number of reminders that the job sent.
    """
    # One session for the run keeps the connections to the push services
    # (review C.4.11).
    with requests.Session() as session:
        return _send_due(batch, session)


def _send_due(batch: int, session) -> int:
    """Send the due reminders of one run.

    :param batch: The maximum number of reminders.
    :param session: The ``requests`` session for the messages.
    :returns: The number of reminders that the run sent.
    """
    sent = 0
    for reminder in Reminder.objects.filter(
        sent_at__isnull=True, send_at__lte=timezone.now()
    ).order_by("send_at")[:batch]:
        if not Membership.objects.filter(
            workspace_id=reminder.workspace_id,
            user_id=reminder.recipient_id,
            active=True,
        ).exists():
            # The recipient left the workspace.
            reminder.delete()
            continue
        # Mark the reminder first, thus two workers cannot send the same one.
        if Reminder.objects.filter(id=reminder.id, sent_at__isnull=True).update(
            sent_at=timezone.now()
        ):
            send.to_user(reminder.recipient_id, payload(reminder), session=session)
            sent += 1
    return sent
