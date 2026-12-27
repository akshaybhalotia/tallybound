"""Test the push subscriptions, the reminders and their limits."""

import json
import os
import uuid
from datetime import timedelta
from unittest import mock

from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from django.core.cache import cache
from django.test import SimpleTestCase, TestCase, override_settings
from django.utils import timezone
from pywebpush import WebPusher

from tallybound import wire
from tallybound.testing import Member, ms, post
from workspaces.models import Membership, QueuedChange, Workspace

from . import tasks, vapid
from .models import PushSubscription, Reminder
from .views import MAX_SEALED, payload

SUB = {
    "endpoint": "https://push.example.test/abc",
    "keys": {"p256dh": "BPk", "auth": "xyz"},
}


@override_settings(ALLOW_SIGNUPS_DEFAULT=True)
class PushTests(TestCase):
    """Test the push subscriptions and the reminders that the server sends."""

    def setUp(self):
        cache.clear()
        self.owner, self.outsider = Member("push-owner"), Member("outsider")
        self.c, self.co = self.client_class(), self.client_class()
        post(self.c, "signup", self.owner.signup_payload())
        post(self.co, "signup", self.outsider.signup_payload())

    def test_vapid_key_is_a_p256_point(self):
        key = wire.b64d(self.c.get("/api/v1/push/key").json()["public_key"])
        self.assertEqual((len(key), key[0]), (65, 4))

    def test_the_push_services_accept_the_claims_of_a_server_with_a_port(self):
        for origin in ("https://tallybound.example:8443", "https://tallybound.example"):
            with (
                self.subTest(origin=origin),
                override_settings(TALLYBOUND_ORIGIN=origin),
            ):
                claims = {**vapid.claims(), "aud": "https://web.push.apple.com"}
                self.assertEqual(claims["sub"], "https://tallybound.example")
                self.assertIn("Authorization", vapid.key().sign(claims))

    def test_vapid_subject_replaces_the_url_of_the_server(self):
        with mock.patch.dict(os.environ, {"VAPID_SUBJECT": "mailto:owner@example.com"}):
            self.assertEqual(vapid.claims(), {"sub": "mailto:owner@example.com"})

    def test_subscription_must_be_https(self):
        self.assertEqual(
            post(
                self.c, "push/subscription", {**SUB, "endpoint": "http://x"}
            ).status_code,
            400,
        )
        self.assertEqual(post(self.c, "push/subscription", SUB).json(), {"ok": True})
        self.assertEqual(PushSubscription.objects.count(), 1)

    def reminder(
        self, client, recipient, send_at, workspace=None, change_id=None, n=1, rid=None
    ):
        """Send sealed reminders to the server.

        :param client: The test client that sends the reminders.
        :param recipient: The user ID of the member that gets them.
        :param send_at: The time at which the server must send them.
        :param workspace: The workspace ID. None gives the personal workspace
            of the owner.
        :param change_id: The queued change that they are for, or None.
        :param n: The number of reminders in the request.
        :param rid: The ID of the reminder. None gives a new ID, or for a
            queued change, the ID from the change and the recipient.
        :returns: The response of the server.
        """
        if rid is None and change_id:
            rid = uuid.UUID(
                bytes=wire.blake2b(
                    change_id.bytes + uuid.UUID(str(recipient)).bytes, size=16
                )
            )
        return post(
            client,
            "reminders",
            {
                "reminders": [
                    {
                        "id": str(rid or uuid.uuid4()),
                        "workspace_id": str(workspace or self.owner.personal_id),
                        "recipient": str(recipient),
                        "send_at": ms(send_at),
                        "sealed": wire.b64e(os.urandom(120)),
                        **({"change_id": str(change_id)} if change_id else {}),
                    }
                    for _ in range(n)
                ]
            },
        )

    def shared(self):
        """Make a household of the owner and the outsider in the database.

        The household does not come from the Log, because these tests are
        about notifications.

        :returns: The workspace of the household.
        """
        ws = Workspace.objects.create(id=uuid.uuid4(), kind="household")
        Membership.objects.create(
            workspace=ws, user_id=self.owner.user_id, role="earner"
        )
        Membership.objects.create(
            workspace=ws, user_id=self.outsider.user_id, role="spender"
        )
        return ws

    def queued(self, ws, author):
        """Put a change in the queue of a workspace for one day.

        :param ws: The workspace.
        :param author: The user ID of the author of the change.
        :returns: The queued change.
        """
        blob = b"x"
        return QueuedChange.objects.create(
            workspace=ws,
            change_id=uuid.uuid4(),
            author=author,
            device_id=uuid.uuid4(),
            envelope=blob,
            nonce=blob,
            ciphertext=blob,
            signature=blob,
            release_at=timezone.now() + timedelta(days=1),
        )

    def test_at_most_thirty_an_hour_from_one_sender(self):
        ws = self.shared()
        with mock.patch("push.views.MAX_REMINDERS_AN_HOUR", 2):
            refused = [
                self.reminder(self.c, self.outsider.user_id, timezone.now()).status_code
                for _ in range(3)
            ]
            codes = [
                self.reminder(
                    self.c, self.outsider.user_id, timezone.now(), ws.id
                ).status_code
                for _ in range(3)
            ]
        self.assertEqual(
            refused, [403, 403, 403], "refused ones don't count (review A.19)"
        )
        self.assertEqual(codes, [200, 200, 429])

    def test_a_request_more_than_the_limit_stores_nothing_and_uses_up_nothing(self):
        ws = self.shared()
        with mock.patch("push.views.MAX_REMINDERS_AN_HOUR", 2):
            big = self.reminder(
                self.c, self.outsider.user_id, timezone.now(), ws.id, n=3
            )
            small = self.reminder(
                self.c, self.outsider.user_id, timezone.now(), ws.id, n=2
            )
        self.assertEqual((big.status_code, small.status_code), (429, 200))
        self.assertEqual(Reminder.objects.filter(workspace=ws).count(), 2)

    def test_a_queued_occurrences_alerts_are_not_limited_by_the_hour_and_go_with_it(
        self,
    ):
        ws = self.shared()
        mine = self.queued(ws, self.owner.user_id)
        at = mine.release_at
        with mock.patch("push.views.MAX_REMINDERS_AN_HOUR", 2):
            codes = [
                self.reminder(self.c, to, at, ws.id, mine.change_id).status_code
                for to in [self.outsider.user_id] * 3 + [self.owner.user_id]
            ]
        self.assertEqual(codes, [200] * 4, "exempt from the cap (review A.25)")
        # One for each change and recipient, near the time of the change. Thus
        # one change cannot carry a flood of alerts (review A.16).
        self.assertEqual(Reminder.objects.filter(change_id=mine.change_id).count(), 2)
        for kw in (
            {"rid": uuid.uuid4()},
            {"send_at": timezone.now()},
        ):
            r = self.reminder(
                self.c,
                self.outsider.user_id,
                kw.get("send_at", at),
                ws.id,
                mine.change_id,
                rid=kw.get("rid"),
            )
            self.assertEqual(r.json()["error"], "bad_field", kw)
        theirs = self.queued(ws, self.outsider.user_id)
        r = self.reminder(self.c, self.outsider.user_id, at, ws.id, theirs.change_id)
        self.assertEqual(
            r.json()["error"], "bad_field", "only for your own queued occurrence"
        )

        # The outsider is a spender, and cannot withdraw the change of the
        # owner. The owner is an earner and withdraws it. Its notifications
        # also go (A.24).
        def withdraw(c):
            """Withdraw the queued change of the owner.

            :param c: The test client that sends the request.
            :returns: The body of the response.
            """
            return post(
                c,
                f"workspaces/{ws.id}/queue/withdraw",
                {"change_ids": [str(mine.change_id)]},
            ).json()

        self.assertEqual(withdraw(self.co)["withdrawn"], 0)
        self.assertEqual(Reminder.objects.filter(change_id=mine.change_id).count(), 2)
        self.assertEqual(withdraw(self.c)["withdrawn"], 1)
        self.assertEqual(Reminder.objects.filter(change_id=mine.change_id).count(), 0)

    def test_reminders_to_yourself_are_not_limited_by_the_hour_but_by_how_many_wait(
        self,
    ):
        with (
            mock.patch("push.views.MAX_REMINDERS_AN_HOUR", 2),
            mock.patch("push.views.MAX_OWN_WAITING", 4),
        ):
            codes = [
                self.reminder(
                    self.c, self.owner.user_id, timezone.now() + timedelta(days=1)
                ).status_code
                for _ in range(5)
            ]
        self.assertEqual(codes, [200, 200, 200, 200, 429])
        self.assertEqual(Reminder.objects.count(), 4, "the fifth isn't kept")

    def test_only_members_of_the_workspace(self):
        r = self.reminder(self.c, self.outsider.user_id, timezone.now())
        self.assertEqual(r.json()["error"], "not_a_member")

    @mock.patch("push.send.webpush")
    def test_due_reminders_are_sent_once(self, webpush):
        post(self.c, "push/subscription", SUB)
        self.reminder(self.c, self.owner.user_id, timezone.now() - timedelta(seconds=1))
        self.reminder(self.c, self.owner.user_id, timezone.now() + timedelta(hours=1))
        self.assertEqual(tasks.send_due_reminders(), 1)
        self.assertEqual(tasks.send_due_reminders(), 0)
        self.assertEqual(webpush.call_count, 1)
        sent = webpush.call_args
        self.assertEqual(sent.args[0]["endpoint"], SUB["endpoint"])
        self.assertIn('"t": "reminder"', sent.kwargs["data"])
        self.assertEqual(Reminder.objects.filter(sent_at__isnull=True).count(), 1)

    @mock.patch("push.send.webpush")
    def test_gone_subscriptions_are_removed(self, webpush):
        from pywebpush import WebPushException

        post(self.c, "push/subscription", SUB)
        webpush.side_effect = WebPushException(
            "gone", response=mock.Mock(status_code=410)
        )
        self.reminder(self.c, self.owner.user_id, timezone.now() - timedelta(seconds=1))
        tasks.send_due_reminders()
        self.assertEqual(PushSubscription.objects.count(), 0)


class PushSizeTests(SimpleTestCase):
    """Test that the largest reminder fits in the limit of push services."""

    def test_the_largest_reminder_is_at_most_4096_bytes_when_encrypted(self):
        # The limit of Apple, Google and Mozilla (protocol.md, 2026-12-27).
        key = ec.generate_private_key(ec.SECP256R1()).public_key()
        point = key.public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
        keys = {"p256dh": wire.b64e(point), "auth": wire.b64e(os.urandom(16))}
        pusher = WebPusher({"endpoint": "https://push.example.test/x", "keys": keys})
        reminder = Reminder(id=uuid.uuid4(), sealed=os.urandom(MAX_SEALED))
        message = json.dumps(payload(reminder)).encode()
        self.assertLessEqual(len(pusher.encode(message, "aes128gcm")["body"]), 4096)
