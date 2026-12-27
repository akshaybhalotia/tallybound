"""Give the ``server_report`` command, which shows the data on the server."""

from django.core.management.base import BaseCommand
from django.db.models import Count, Max, Q

from accounts.models import ServerVersion, User
from workspaces.models import LogEntry, Workspace


class Command(BaseCommand):
    """Show the users, devices, workspaces, entries and deployments."""

    help = (
        "Show the data on the server: users, devices, workspaces, the number "
        "of entries and the deployments. The report shows only metadata, "
        "because the other data is encrypted."
    )

    def handle(self, **options):
        """Show the report.

        The report shows only metadata, because the data of the users is
        encrypted.

        :param options: The options of the command.
        """
        users = User.objects.annotate(
            device_count=Count(
                "devices", filter=Q(devices__revoked_at__isnull=True), distinct=True
            ),
            last_seen=Max("devices__last_seen_at"),
            workspace_count=Count(
                "memberships", filter=Q(memberships__active=True), distinct=True
            ),
        ).order_by("created_at")
        self.stdout.write("Users")
        for u in users:
            seen = u.last_seen.strftime("%Y-%m-%d") if u.last_seen else "never"
            self.stdout.write(
                f"  {u.username:<24} joined {u.created_at:%Y-%m-%d}  "
                f"devices {u.device_count}  "
                f"workspaces {u.workspace_count}  last seen {seen}"
            )
        self.stdout.write("Workspaces")
        for w in Workspace.objects.annotate(
            member_count=Count("memberships", filter=Q(memberships__active=True))
        ).order_by("created_at"):
            members = w.member_count  # ty: ignore[missing-attribute]: annotated above
            self.stdout.write(
                f"  {w.id}  {w.kind:<9}  members {members}  entries {w.last_seq}"
            )
        self.stdout.write(f"Total log entries: {LogEntry.objects.count()}")
        self.stdout.write("Deployments")
        for v in ServerVersion.objects.order_by("-first_started")[:20]:
            self.stdout.write(
                f"  {v.version:<12} {v.commit[:12] or '-':<12} "
                f"first started {v.first_started:%Y-%m-%d %H:%M}"
            )
