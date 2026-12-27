"""The agent image must own its build outputs, not rely on the build umask.

agent/Dockerfile runs `npm ci` and `npm run build` as root, so node_modules/
and dist/ are root-owned. The image then drops to USER node. That only works
while the builder leaves "other" read/execute bits on what root created —
which is a property of the BUILDER, not of the Dockerfile: buildkit's
docker-container driver produces 0770/0660 here, and the harness then fails to
load with `agent harness not found: /app/agent/dist/harness/cli.js`, a
permissions failure reported as a missing file.

The chown at the top of the Dockerfile cannot cover this: it runs before npm
creates either directory.
"""

from __future__ import annotations

import re
from pathlib import Path

DOCKERFILE = Path("agent/Dockerfile").read_text()


def line_of(pattern: str) -> int:
    for n, line in enumerate(DOCKERFILE.splitlines(), 1):
        if re.search(pattern, line):
            return n
    raise AssertionError(f"agent/Dockerfile no longer contains {pattern!r}")


def test_build_outputs_are_chowned_to_node_after_the_npm_build():
    """Runtime node_modules/ and dist/ must be owned by node before USER node."""
    build = line_of(r"^RUN npm run build")
    user_line = line_of(r"^USER node")
    lines = DOCKERFILE.splitlines()
    after_build = lines[build - 1 : user_line - 1]
    has_chown_run = any("chown -R node:node" in line for line in after_build)
    has_chown_copies = all(
        any(
            re.search(rf"^COPY\s+--from=\S+\s+--chown=node:node\s+\S+/{artifact}\b", line)
            for line in after_build
        )
        for artifact in ("node_modules", "dist", "package.json")
    )
    assert has_chown_run or has_chown_copies, (
        "nothing ensures build outputs (node_modules/, dist/, package.json) are "
        "owned by node before USER node — USER node cannot read them on a "
        "builder that strips 'other' permissions"
    )
