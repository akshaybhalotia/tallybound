"""Compare a local build with a release, except the search index of the guide.

Pagefind makes the search index of the user guide. On a different computer,
it makes the same index with different file names. Thus ``bin/reproduce
--compare`` calls this script when the config digests are different. The
script gets from the registry only the layers that are different, and it
compares all their files. Only these files of the search index can be
different: ``*.pf_index``, ``*.pf_meta`` and ``pagefind-entry.json`` in
``docs-site/dist/pagefind/``. The code of Pagefind (``.js`` and ``.wasm``)
must be the same.

Run it with the image archive of ``bin/reproduce``::

    python3 compare_release.py <image.tar> <registry/owner/name> <digest>

The digest is the digest of the release's manifest for the platform.

Exit status: 0 if only the search index is different, 1 if other files are
different, 2 if the script cannot compare.
"""

import hashlib
import json
import re
import sys
import tarfile
import urllib.error
import urllib.request

from compare_images import blob, blob_index, files

INDEX = "docs-site/dist/pagefind/"
MANIFEST = (
    "application/vnd.oci.image.manifest.v1+json, "
    "application/vnd.docker.distribution.manifest.v2+json"
)


def search_index(name: str) -> bool:
    """Tell if a file is a data file of the search index.

    :param name: The name of the file in the layer.
    :returns: True for the files that Pagefind names differently.
    """
    if not name.startswith(INDEX):
        return False
    rest = name[len(INDEX) :]
    return rest == "pagefind-entry.json" or rest.endswith((".pf_index", ".pf_meta"))


def checked(path: str, body: bytes) -> bytes:
    """Make sure that a body has the digest that its path names.

    :param path: For example ``blobs/sha256:<hex>``.
    :param body: The body that the registry sent.
    :returns: The body.
    :raises ValueError: If the digest of the body is different.
    """
    _, _, digest = path.rpartition("/")
    if digest.startswith("sha256:") and hashlib.sha256(body).hexdigest() != digest[7:]:
        raise ValueError(f"{path}: the registry sent different content")
    return body


class Registry:
    """Read blobs of one repository from an OCI registry, with no sign-in."""

    def __init__(self, ref: str) -> None:
        """Remember the registry and the repository.

        :param ref: The image, as ``registry/owner/name``.
        """
        self.host, _, self.repo = ref.partition("/")
        self.token = ""

    def get(self, path: str, accept: str = "*/*") -> bytes:
        """Get one path of the repository, with a token if the registry asks.

        :param path: For example ``blobs/sha256:<hex>``.
        :param accept: The media types to accept.
        :returns: The body of the answer.
        :raises urllib.error.HTTPError: If the registry refuses.
        :raises RuntimeError: If the registry refuses the token too.
        """
        url = f"https://{self.host}/v2/{self.repo}/{path}"
        for _ in range(2):
            headers = {"Accept": accept}
            if self.token:
                headers["Authorization"] = f"Bearer {self.token}"
            request = urllib.request.Request(url, headers=headers)
            try:
                with urllib.request.urlopen(request, timeout=120) as r:  # noqa: S310 (https only)
                    return checked(path, r.read())
            except urllib.error.HTTPError as e:
                if e.code != 401 or self.token:
                    raise
                self.token = self.sign_in(e.headers.get("WWW-Authenticate", ""))
        raise RuntimeError(f"{url}: no access")

    def sign_in(self, challenge: str) -> str:
        """Get an anonymous token for pulls, as the registry tells.

        :param challenge: The ``WWW-Authenticate`` header of the refusal.
        :returns: The token.
        :raises RuntimeError: If the header does not name a token service.
        """
        fields = dict(re.findall(r'(\w+)="([^"]*)"', challenge))
        if not fields.get("realm", "").startswith("https://"):
            raise RuntimeError(f"the registry asks for a sign-in: {challenge}")
        query = f"scope=repository:{self.repo}:pull"
        if "service" in fields:
            query += f"&service={fields['service']}"
        url = f"{fields['realm']}?{query}"
        with urllib.request.urlopen(url, timeout=60) as r:  # noqa: S310 (https only)
            answer = json.loads(r.read())
        return answer.get("token") or answer["access_token"]


def local_image(archive: tarfile.TarFile) -> tuple[dict, list[str]]:
    """Read the config and the layer digests of the archive.

    :param archive: The image archive of ``bin/reproduce``.
    :returns: The config and the digest of each layer.
    """
    first = json.loads(blob_index(archive))["manifests"][0]
    manifest = json.loads(blob(archive, first["digest"]))
    config = json.loads(blob(archive, manifest["config"]["digest"]))
    return config, [layer["digest"] for layer in manifest["layers"]]


def without_layers(config: dict) -> dict:
    """Copy the config without the digests of the layers.

    :param config: The config of an image.
    :returns: The same config, with no ``rootfs.diff_ids``.
    """
    rootfs = {k: v for k, v in config.get("rootfs", {}).items() if k != "diff_ids"}
    return {**config, "rootfs": rootfs}


def main(path: str, ref: str, digest: str) -> int:
    """Compare the archive with the release, except the search index.

    :param path: The image archive of ``bin/reproduce``.
    :param ref: The image of the release, as ``registry/owner/name``.
    :param digest: The digest of the release's manifest for this platform.
    :returns: The exit status.
    """
    with tarfile.open(path) as archive:
        return compare(archive, ref, digest)


def compare(archive: tarfile.TarFile, ref: str, digest: str) -> int:
    """Compare the open archive with the release, except the search index.

    :param archive: The image archive of ``bin/reproduce``.
    :param ref: The image of the release, as ``registry/owner/name``.
    :param digest: The digest of the release's manifest for this platform.
    :returns: The exit status.
    """
    ours, our_layers = local_image(archive)
    registry = Registry(ref)
    manifest = json.loads(registry.get(f"manifests/{digest}", MANIFEST))
    theirs = json.loads(registry.get(f"blobs/{manifest['config']['digest']}"))
    ids_a, ids_b = ours["rootfs"]["diff_ids"], theirs["rootfs"]["diff_ids"]
    if without_layers(ours) != without_layers(theirs) or len(ids_a) != len(ids_b):
        print("The configs are different, not only the layers.")
        return 1
    other = 0
    for i, (a, b) in enumerate(zip(ids_a, ids_b, strict=True)):
        if a == b:
            continue
        fa = files(blob(archive, our_layers[i]))
        fb = files(registry.get(f"blobs/{manifest['layers'][i]['digest']}"))
        differ = [n for n in sorted(set(fa) | set(fb)) if fa.get(n) != fb.get(n)]
        others = [n for n in differ if not search_index(n)]
        found = len(differ) - len(others)
        print(f"layer {i}: {found} files of the search index are different", end="")
        print(f", and {len(others)} other files" if others else "")
        for name in others[:40]:
            print(f"  {name}: {fa.get(name)} != {fb.get(name)}")
        other += len(others)
    return 1 if other else 0


if __name__ == "__main__":
    try:
        sys.exit(main(*sys.argv[1:4]))
    except (OSError, KeyError, ValueError, RuntimeError, tarfile.TarError) as e:
        print(f"The script could not compare: {e}", file=sys.stderr)
        sys.exit(2)
