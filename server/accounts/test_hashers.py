"""Test the password hasher of the server (review C.4.5)."""

from django.contrib.auth.hashers import Argon2PasswordHasher, make_password
from django.test import SimpleTestCase

from accounts import hashers
from tallybound.http import ApiError


class HasherTests(SimpleTestCase):
    """Test the memory of each hash and the limit of hashes at once."""

    def test_a_hash_uses_128_mib_and_an_old_hash_is_made_again(self):
        new = make_password("secret")
        self.assertIn(f"m={128 * 1024},", new)
        h = hashers.LimitedArgon2Hasher()
        self.assertTrue(h.verify("secret", new))
        self.assertFalse(h.must_update(new))
        old = Argon2PasswordHasher().encode("secret", h.salt())
        self.assertTrue(h.verify("secret", old), "old hashes still work")
        self.assertTrue(h.must_update(old), "and get the new settings")

    def test_more_than_two_hashes_at_once_get_429(self):
        taken = [hashers._slots.acquire(blocking=False) for _ in range(hashers.AT_ONCE)]
        try:
            self.assertEqual(taken, [True] * hashers.AT_ONCE)
            with self.assertRaises(ApiError) as e:
                make_password("secret")
            self.assertEqual((e.exception.status, e.exception.code), (429, "busy"))
        finally:
            for _ in taken:
                hashers._slots.release()
        self.assertTrue(make_password("secret"), "a free slot works again")
