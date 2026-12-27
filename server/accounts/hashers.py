"""Give the password hasher of the server (review C.4.5)."""

import threading

from django.contrib.auth.hashers import Argon2PasswordHasher

from tallybound.http import ApiError

# The most hashes at once in one process. Each hash holds MEMORY_KIB of memory.
AT_ONCE = 2
MEMORY_KIB = 128 * 1024
# The time that a request waits for a free slot.
WAIT_SECONDS = 1.0

_slots = threading.BoundedSemaphore(AT_ONCE)


class LimitedArgon2Hasher(Argon2PasswordHasher):
    """Argon2 with 128 MiB, and at most AT_ONCE hashes at once in a process.

    The device's Argon2id at 256 MiB sets the cost of a guess. This hash is a
    second layer. Without the limit, ten sign-ins at once could use more than
    1 GiB. A request that finds no free slot gets 429. Django makes an old hash
    again with these settings at the next sign-in.
    """

    memory_cost = MEMORY_KIB

    def encode(self, password, salt):
        """Make the hash of a password, in a free slot.

        :param password: The password.
        :param salt: The salt.
        :returns: The encoded hash.
        """
        with _slot():
            return super().encode(password, salt)

    def verify(self, password, encoded):
        """Compare a password with a hash, in a free slot.

        :param password: The password.
        :param encoded: The encoded hash.
        :returns: ``True`` if they agree.
        """
        with _slot():
            return super().verify(password, encoded)


class _slot:
    """Hold one of the AT_ONCE slots while a hash runs."""

    def __enter__(self):
        """Take a slot.

        :raises ApiError: ``busy`` (429) if no slot is free in time.
        """
        if not _slots.acquire(timeout=WAIT_SECONDS):
            raise ApiError(
                429, "busy", "The server is busy. Try again after some seconds."
            )

    def __exit__(self, *exc):
        """Give back the slot.

        :param exc: The exception, if one occurred.
        """
        _slots.release()
