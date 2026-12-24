"""Shared unit-test fixtures."""

import io

import pytest


@pytest.fixture
def cp1252_locale(monkeypatch: pytest.MonkeyPatch) -> None:
    """Make every text read without ``encoding=`` decode as cp1252.

    Reproduces Windows with ``PYTHONUTF8=0`` (ken #1122): ``Path.read_text``
    and ``ConfigParser.read`` resolve a missing encoding via
    ``io.text_encoding``, so a UTF-8 ``é`` would come back as ``Ã©``.
    """
    monkeypatch.setattr(io, "text_encoding", lambda encoding, _stacklevel=2: encoding or "cp1252")


@pytest.fixture(autouse=True)
def _no_semaphore_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """Start every test without SEMAPHORE_URL / _PROJECT / _TOKEN (ken #1443).

    They override semacli.ini, so a value from the developer's shell — or
    one a ``load_dotenv`` test leaked into ``os.environ`` — would change
    what every config-loading test sees.
    """
    for name in ("SEMAPHORE_URL", "SEMAPHORE_PROJECT", "SEMAPHORE_TOKEN"):
        monkeypatch.delenv(name, raising=False)
