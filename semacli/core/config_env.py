"""Environment overrides of semacli.ini (ken #1443, GitHub #3).

``SEMAPHORE_URL``, ``SEMAPHORE_PROJECT`` and ``SEMAPHORE_TOKEN`` override
the file key by key. The environment wins so that one invocation behaves
the same whatever directory it runs from — and is enough on its own when
no semacli.ini exists at all. An empty variable counts as unset.
"""

import configparser
import os

from .exceptions import ConfigurationError

ENV_URL = "SEMAPHORE_URL"
ENV_PROJECT = "SEMAPHORE_PROJECT"
ENV_TOKEN = "SEMAPHORE_TOKEN"
ENV_NAMES = (ENV_URL, ENV_PROJECT, ENV_TOKEN)


def env(name: str) -> str | None:
    """An environment variable, an empty value counting as unset."""
    return os.environ.get(name) or None


def env_overrides() -> tuple[str, ...]:
    """The SEMAPHORE_* variables currently set, in a stable order."""
    return tuple(name for name in ENV_NAMES if env(name))


def resolve_url(section: configparser.SectionProxy) -> str:
    """SEMAPHORE_URL, else ``[semaphore] url``; one of them is required."""
    url = env(ENV_URL) or section.get("url")
    if not url:
        msg = f"Missing 'url' in [semaphore] section (or set {ENV_URL})"
        raise ConfigurationError(msg)
    return url


def resolve_project(section: configparser.SectionProxy) -> int | None:
    """SEMAPHORE_PROJECT, else ``[semaphore] project``; both optional."""
    from_env = env(ENV_PROJECT)
    if from_env:
        return _parse_project(from_env, ENV_PROJECT)
    return _parse_project(section.get("project"), "[semaphore] project")


def _parse_project(raw: str | None, source: str) -> int | None:
    """Parse an optional project id, naming its source on error."""
    if not raw:
        return None
    try:
        return int(raw)
    except ValueError:
        msg = f"{source}: project must be an integer, got {raw!r}"
        raise ConfigurationError(msg) from None
