"""Test that the refusal sentences of the client agree with the server's.

The control rules are written two times: ``client/src/rules.ts`` and
``projection.py``. Each sentence of a refusal of the client must also be a
sentence of the server for that code, and each code must be in the codes
table of ``spec/vectors/rules-v1.json`` (review C.3.6).
"""

import ast
import json
import re
from pathlib import Path

from django.test import SimpleTestCase

ROOT = Path(__file__).resolve().parents[2]


def server_sentences():
    """Read the code and sentence of each ``Invalid`` in ``projection.py``.

    :returns: A set of (code, sentence) pairs.
    """
    tree = ast.parse((ROOT / "server" / "workspaces" / "projection.py").read_text())
    pairs = set()
    for node in ast.walk(tree):
        if not (
            isinstance(node, ast.Call)
            and getattr(node.func, "id", None) == "Invalid"
            and len(node.args) >= 2
        ):
            continue
        code, sentence = node.args[0], node.args[1]
        if isinstance(code, ast.Constant) and isinstance(sentence, ast.Constant):
            pairs.add((code.value, sentence.value))
    return pairs


def client_sentences():
    """Read the code and sentence of each ``new Invalid`` in ``rules.ts``.

    :returns: A set of (code, sentence) pairs.
    """
    source = (ROOT / "client" / "src" / "rules.ts").read_text()
    found = re.findall(
        r"new Invalid\(\s*'([a-z_]+)',\s*((?:'(?:[^'\\]|\\.)*'\s*\+?\s*)+)\)", source
    )
    return {
        (code, "".join(re.findall(r"'((?:[^'\\]|\\.)*)'", text)).replace("\\'", "'"))
        for code, text in found
    }


class SentenceTests(SimpleTestCase):
    """Test the refusal sentences of the two sides."""

    def test_each_sentence_of_the_client_is_a_sentence_of_the_server(self):
        client = client_sentences()
        self.assertGreater(len(client), 30)
        self.assertEqual(sorted(client - server_sentences()), [])

    def test_each_code_is_in_the_codes_table(self):
        rules = json.loads((ROOT / "spec" / "vectors" / "rules-v1.json").read_text())
        codes = {c for c, _ in client_sentences() | server_sentences()}
        self.assertEqual(sorted(codes - set(rules["codes"])), [])
