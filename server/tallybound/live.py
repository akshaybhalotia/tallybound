"""Tell open devices about new entries with Server-Sent Events.

Each message is "workspace X now ends at seq N". The messages do not contain
content. When the server appends entries, it publishes a message through
Valkey, on one channel for each member. Thus each web process gets to the open
devices of the members of the workspace, and to no other devices. The worker
also does this when it releases queued changes.

Without ``REDIS_URL`` (tests, or a bare ``manage.py`` run), the stream reads
the database at intervals.
"""

import asyncio
import json
import logging
import time

from asgiref.sync import sync_to_async
from django.conf import settings
from django.db import transaction
from django.utils import timezone

log = logging.getLogger(__name__)
CHANNEL = "tallybound:user:{}"
HEARTBEAT_SECONDS = 25
# For each process: one connection pool for all the messages that it
# publishes.
_publisher = None
# For each process: one pool for the subscriptions of all the streams.
_subscriber = None


def publish_after_commit(workspace_id, last_seq: int, user_ids):
    """Tell the devices of the members that a workspace has new entries, after
    the transaction commits.

    :param workspace_id: The workspace.
    :param last_seq: The seq of the last entry in the workspace.
    :param user_ids: The members to tell.
    """
    _publish({"w": str(workspace_id), "s": last_seq}, user_ids)


def publish_join_after_commit(workspace_id, user_ids):
    """Tell the devices of the earners that a join request waits, after the
    transaction commits.

    Thus, a device asks for the join requests only when one came (review
    C.4).

    :param workspace_id: The workspace.
    :param user_ids: The earners to tell.
    """
    _publish({"w": str(workspace_id), "j": 1}, user_ids)


def _publish(fields: dict, user_ids):
    """Publish a message on the channel of each user, after the commit.

    :param fields: The message.
    :param user_ids: The users to tell.
    """
    message = json.dumps(fields)
    user_ids = list(user_ids)

    def send():
        """Publish the message on the channel of each member.

        If Valkey is not available, this function only writes a warning. The
        devices get the entries at their next sync.
        """
        global _publisher
        if not settings.REDIS_URL:
            return
        import redis

        try:
            _publisher = _publisher or redis.Redis.from_url(settings.REDIS_URL)
            with _publisher.pipeline(transaction=False) as p:
                for user_id in user_ids:
                    p.publish(CHANNEL.format(user_id), message)
                p.execute()
        except redis.RedisError:
            log.warning(
                "could not publish a live message. The devices get the changes "
                "at their next sync."
            )

    transaction.on_commit(send)


def event(workspace_id, last_seq: int) -> bytes:
    """Make one SSE frame that tells the last seq of a workspace.

    :param workspace_id: The workspace.
    :param last_seq: The seq of the last entry in the workspace.
    :returns: The frame, as bytes.
    """
    data = json.dumps({"workspace_id": str(workspace_id), "last_seq": last_seq})
    return f"event: seq\ndata: {data}\n\n".encode()


def join_event(workspace_id) -> bytes:
    """Make one SSE frame that tells that a join request waits in a workspace.

    :param workspace_id: The workspace.
    :returns: The frame, as bytes.
    """
    data = json.dumps({"workspace_id": str(workspace_id)})
    return f"event: join\ndata: {data}\n\n".encode()


async def stream(user_id, still_allowed):
    """Yield SSE frames for the workspaces of a user.

    The stream continues until the client disconnects, or until
    ``still_allowed()`` tells that the session or the device has ended. The
    stream uses ``still_allowed()`` approximately one time in each heartbeat.

    :param user_id: The user.
    :param still_allowed: An async function that gives ``False`` when the
        stream must stop.
    :yields: The SSE frames, and a keep-alive comment for each heartbeat
        without a message.
    """
    from workspaces.models import JoinRequest, Membership

    @sync_to_async
    def current():
        """Get the last seq of each workspace of which the user is an active
        member.

        :returns: A dict from the workspace ID to its last seq.
        """
        return dict(
            Membership.objects.filter(user_id=user_id, active=True).values_list(
                "workspace_id", "workspace__last_seq"
            )
        )

    @sync_to_async
    def waiting():
        """Get the workspaces where the user is an earner and a join request
        waits.

        :returns: A set of workspace IDs.
        """
        return set(
            JoinRequest.objects.filter(
                status=JoinRequest.WAITING,
                valid_until__gt=timezone.now(),
                workspace__memberships__user_id=user_id,
                workspace__memberships__active=True,
                workspace__memberships__role="earner",
            ).values_list("workspace_id", flat=True)
        )

    if not settings.REDIS_URL:
        seen, joins = await current(), await waiting()
        for ws, seq in seen.items():
            yield event(ws, seq)
        for ws in joins:
            yield join_event(ws)
        while True:
            await asyncio.sleep(2)
            if not await still_allowed():
                return
            now, joins_now = await current(), await waiting()
            for ws, seq in now.items():
                if seen.get(ws) != seq:
                    yield event(ws, seq)
            for ws in joins_now - joins:
                yield join_event(ws)
            seen, joins = now, joins_now

    global _subscriber
    import redis.asyncio as aioredis

    _subscriber = _subscriber or aioredis.Redis.from_url(settings.REDIS_URL)
    pubsub = _subscriber.pubsub()
    try:
        # Start the subscription before the first frames are read. Thus the
        # stream also gets an entry that the server appends between the two
        # steps.
        await pubsub.subscribe(CHANNEL.format(user_id))
        for ws, seq in (await current()).items():
            yield event(ws, seq)
        for ws in await waiting():
            yield join_event(ws)
        checked = time.monotonic()
        while True:
            msg = await pubsub.get_message(
                ignore_subscribe_messages=True, timeout=HEARTBEAT_SECONDS
            )
            if time.monotonic() - checked >= HEARTBEAT_SECONDS:
                if not await still_allowed():
                    return
                checked = time.monotonic()
            if msg is None:
                yield b": keep-alive\n\n"
                continue
            data = json.loads(msg["data"])
            yield join_event(data["w"]) if "j" in data else event(data["w"], data["s"])
    finally:
        await pubsub.aclose()
