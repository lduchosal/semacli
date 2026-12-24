"""Tests for semacli.core.config."""

import os
import textwrap
from pathlib import Path

import pytest

from semacli.core.config import SemaphoreConfig, load_config
from semacli.core.exceptions import ConfigurationError


def _write_ini(tmp_path: Path, body: str) -> Path:
    path = tmp_path / "semacli.ini"
    path.write_text(textwrap.dedent(body).lstrip(), encoding="utf-8")
    return path


class TestLoadConfig:
    def test_missing_file_raises(self, tmp_path: Path) -> None:
        with pytest.raises(ConfigurationError):
            load_config(str(tmp_path / "nope.ini"))

    def test_bearer_token_method(self, tmp_path: Path) -> None:
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example/

            [auth]
            method = bearer_token
            bearer_token = abc123

            [settings]
            timeout = 42
            verify_ssl = false
            """,
        )
        cfg = load_config(str(ini))
        assert isinstance(cfg, SemaphoreConfig)
        assert cfg.url == "https://semaphore.example"
        assert cfg.bearer_token == "abc123"
        assert cfg.timeout == 42
        assert cfg.verify_ssl is False

    def test_env_var_method(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("SEMA_TOKEN_X", "from-env")
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example

            [auth]
            method = env_var
            env_var = SEMA_TOKEN_X
            """,
        )
        cfg = load_config(str(ini))
        assert cfg.bearer_token == "from-env"

    def test_missing_url_raises(self, tmp_path: Path) -> None:
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            project = 1
            """,
        )
        with pytest.raises(ConfigurationError):
            load_config(str(ini))

    def test_project_parsed_as_int(self, tmp_path: Path) -> None:
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            project = 7
            bearer_token = t
            """,
        )
        cfg = load_config(str(ini))
        assert cfg.project == 7

    def test_allow_http_default_false(self, tmp_path: Path) -> None:
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            bearer_token = t
            """,
        )
        cfg = load_config(str(ini))
        assert cfg.allow_http is False
        assert cfg.verify_ssl is True

    def test_http_url_rejected_by_default(self, tmp_path: Path) -> None:
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = http://semaphore.example
            bearer_token = t
            """,
        )
        with pytest.raises(ConfigurationError, match="Plain HTTP"):
            load_config(str(ini))

    def test_hook_section_parsed(self, tmp_path: Path) -> None:
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            bearer_token = t

            [hook]
            task_run_prehook = /bin/true
            task_run_posthook = /bin/false
            timeout = 15
            """,
        )
        cfg = load_config(str(ini))
        assert "task_run_prehook" in cfg.hooks.hooks
        assert "task_run_posthook" in cfg.hooks.hooks
        assert cfg.hooks.timeout == 15

    @pytest.mark.usefixtures("cp1252_locale")
    def test_reads_utf8_whatever_the_locale(self, tmp_path: Path) -> None:
        # ken #1122: the ini must not be decoded with the locale encoding.
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            bearer_token = t

            [hook]
            task_run_prehook = /opt/prépare.sh
            """,
        )
        cfg = load_config(str(ini))
        assert cfg.hooks.hooks["task_run_prehook"].argv == ["/opt/prépare.sh"]

    def test_non_utf8_file_raises_configuration_error(self, tmp_path: Path) -> None:
        ini = tmp_path / "semacli.ini"
        ini.write_bytes("[semaphore]\nurl = https://prépare.example\n".encode("cp1252"))
        with pytest.raises(ConfigurationError, match="not valid UTF-8"):
            load_config(str(ini))

    def test_hook_section_absent_yields_empty_config(self, tmp_path: Path) -> None:
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            bearer_token = t
            """,
        )
        cfg = load_config(str(ini))
        assert cfg.hooks.hooks == {}
        assert cfg.hooks.timeout == 60

    def test_hook_invalid_timeout_raises_configuration_error(self, tmp_path: Path) -> None:
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            bearer_token = t

            [hook]
            timeout = soon
            """,
        )
        with pytest.raises(ConfigurationError, match="timeout"):
            load_config(str(ini))

    def test_load_dotenv_disabled_by_default(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.delenv("SEMA_FROM_DOTENV", raising=False)
        (tmp_path / ".env").write_text("SEMA_FROM_DOTENV=should-not-load\n")
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            bearer_token = t
            """,
        )
        load_config(str(ini))
        assert "SEMA_FROM_DOTENV" not in os.environ

    def test_load_dotenv_true_injects_from_adjacent_env(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.delenv("SEMA_FROM_DOTENV", raising=False)
        (tmp_path / ".env").write_text("SEMA_FROM_DOTENV=loaded-value\n")
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example

            [auth]
            method = env_var
            env_var = SEMA_FROM_DOTENV

            [settings]
            load_dotenv = true
            """,
        )
        cfg = load_config(str(ini))
        assert cfg.bearer_token == "loaded-value"

    def test_load_dotenv_missing_file_is_silent_noop(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.delenv("SEMA_FROM_DOTENV", raising=False)
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            bearer_token = t

            [settings]
            load_dotenv = true
            """,
        )
        load_config(str(ini))  # no .env present, no error

    def test_load_dotenv_does_not_override_existing_shell_var(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("SEMA_FROM_DOTENV", "from-shell")
        (tmp_path / ".env").write_text("SEMA_FROM_DOTENV=from-dotenv\n")
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example

            [auth]
            method = env_var
            env_var = SEMA_FROM_DOTENV

            [settings]
            load_dotenv = true
            """,
        )
        cfg = load_config(str(ini))
        # shell wins (override=False)
        assert cfg.bearer_token == "from-shell"

    def test_load_dotenv_file_relative_to_config(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.delenv("SEMA_FROM_DOTENV", raising=False)
        sub = tmp_path / "secrets"
        sub.mkdir()
        (sub / "team.env").write_text("SEMA_FROM_DOTENV=team-value\n")
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example

            [auth]
            method = env_var
            env_var = SEMA_FROM_DOTENV

            [settings]
            load_dotenv = true
            load_dotenv_file = secrets/team.env
            """,
        )
        cfg = load_config(str(ini))
        assert cfg.bearer_token == "team-value"

    def test_load_dotenv_file_absolute_path(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.delenv("SEMA_FROM_DOTENV", raising=False)
        elsewhere = tmp_path / "elsewhere"
        elsewhere.mkdir()
        env_file = elsewhere / "abs.env"
        env_file.write_text("SEMA_FROM_DOTENV=absolute-value\n")
        ini = _write_ini(
            tmp_path,
            f"""
            [semaphore]
            url = https://semaphore.example

            [auth]
            method = env_var
            env_var = SEMA_FROM_DOTENV

            [settings]
            load_dotenv = true
            load_dotenv_file = {env_file}
            """,
        )
        cfg = load_config(str(ini))
        assert cfg.bearer_token == "absolute-value"

    def test_load_dotenv_warns_on_world_readable(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        monkeypatch.delenv("SEMA_FROM_DOTENV", raising=False)
        env_file = tmp_path / ".env"
        env_file.write_text("SEMA_FROM_DOTENV=v\n")
        os.chmod(env_file, 0o644)  # group/world-readable
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            bearer_token = t

            [settings]
            load_dotenv = true
            """,
        )
        load_config(str(ini))
        err = capsys.readouterr().err
        assert "chmod 600" in err

    def test_use_system_ca_auto_off_on_linux(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr("sys.platform", "linux")
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            bearer_token = t
            """,
        )
        cfg = load_config(str(ini))
        assert cfg.use_system_ca is False

    def test_use_system_ca_auto_on_on_windows(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr("sys.platform", "win32")
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            bearer_token = t
            """,
        )
        cfg = load_config(str(ini))
        assert cfg.use_system_ca is True

    def test_use_system_ca_auto_explicit_on_linux(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr("sys.platform", "linux")
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            bearer_token = t

            [settings]
            use_system_ca = auto
            """,
        )
        cfg = load_config(str(ini))
        # `auto` matches absent-key behaviour.
        assert cfg.use_system_ca is False

    def test_use_system_ca_true_forces_on_anywhere(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr("sys.platform", "linux")
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            bearer_token = t

            [settings]
            use_system_ca = true
            """,
        )
        cfg = load_config(str(ini))
        assert cfg.use_system_ca is True

    def test_use_system_ca_false_forces_off_on_windows(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr("sys.platform", "win32")
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            bearer_token = t

            [settings]
            use_system_ca = false
            """,
        )
        cfg = load_config(str(ini))
        assert cfg.use_system_ca is False

    def test_use_system_ca_invalid_value_raises(self, tmp_path: Path) -> None:
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://semaphore.example
            bearer_token = t

            [settings]
            use_system_ca = maybe
            """,
        )
        with pytest.raises(ConfigurationError, match="use_system_ca"):
            load_config(str(ini))

    def test_http_url_allowed_with_flag(self, tmp_path: Path) -> None:
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = http://semaphore.example
            bearer_token = t

            [settings]
            allow_http = true
            """,
        )
        cfg = load_config(str(ini))
        assert cfg.allow_http is True
        assert cfg.url == "http://semaphore.example"


class TestEnvironmentOverrides:
    """SEMAPHORE_URL / _PROJECT / _TOKEN win over semacli.ini (ken #1443, GH #3)."""

    _INI = """
        [semaphore]
        url = https://from-file.example
        project = 1

        [auth]
        method = bearer_token
        bearer_token = file-token

        [settings]
        timeout = 42
        """

    def test_no_file_and_env_url_builds_config(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.chdir(tmp_path)
        monkeypatch.setattr(Path, "home", lambda: tmp_path)
        monkeypatch.setenv("SEMAPHORE_URL", "https://from-env.example/")
        monkeypatch.setenv("SEMAPHORE_TOKEN", "env-token")
        monkeypatch.setenv("SEMAPHORE_PROJECT", "7")
        cfg = load_config()
        assert cfg.url == "https://from-env.example"
        assert cfg.bearer_token == "env-token"
        assert cfg.project == 7
        assert cfg.timeout == 30
        assert cfg.config_file is None
        assert cfg.env_overrides == ("SEMAPHORE_URL", "SEMAPHORE_PROJECT", "SEMAPHORE_TOKEN")

    def test_no_file_and_no_env_url_raises(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.chdir(tmp_path)
        monkeypatch.setattr(Path, "home", lambda: tmp_path)
        monkeypatch.setenv("SEMAPHORE_TOKEN", "env-token")
        with pytest.raises(ConfigurationError, match="SEMAPHORE_URL is not set"):
            load_config()

    def test_explicit_missing_file_raises_even_with_env(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("SEMAPHORE_URL", "https://from-env.example")
        with pytest.raises(ConfigurationError, match="not found"):
            load_config(str(tmp_path / "typo.ini"))

    def test_env_wins_over_file(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        ini = _write_ini(tmp_path, self._INI)
        monkeypatch.setenv("SEMAPHORE_URL", "https://from-env.example")
        monkeypatch.setenv("SEMAPHORE_PROJECT", "9")
        monkeypatch.setenv("SEMAPHORE_TOKEN", "env-token")
        cfg = load_config(str(ini))
        assert cfg.url == "https://from-env.example"
        assert cfg.project == 9
        assert cfg.bearer_token == "env-token"
        assert cfg.timeout == 42  # [settings] still read from the file
        assert cfg.config_file == ini

    def test_file_used_when_env_absent(self, tmp_path: Path) -> None:
        cfg = load_config(str(_write_ini(tmp_path, self._INI)))
        assert cfg.url == "https://from-file.example"
        assert cfg.project == 1
        assert cfg.bearer_token == "file-token"
        assert cfg.env_overrides == ()

    def test_empty_env_counts_as_unset(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        ini = _write_ini(tmp_path, self._INI)
        for name in ("SEMAPHORE_URL", "SEMAPHORE_PROJECT", "SEMAPHORE_TOKEN"):
            monkeypatch.setenv(name, "")
        cfg = load_config(str(ini))
        assert cfg.url == "https://from-file.example"
        assert cfg.project == 1
        assert cfg.bearer_token == "file-token"

    def test_env_token_wins_over_auth_env_var(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://from-file.example

            [auth]
            method = env_var
            env_var = OTHER_TOKEN
            """,
        )
        monkeypatch.setenv("OTHER_TOKEN", "other")
        monkeypatch.setenv("SEMAPHORE_TOKEN", "env-token")
        assert load_config(str(ini)).bearer_token == "env-token"

    def test_env_url_over_http_still_refused(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.chdir(tmp_path)
        monkeypatch.setattr(Path, "home", lambda: tmp_path)
        monkeypatch.setenv("SEMAPHORE_URL", "http://plain.example")
        with pytest.raises(ConfigurationError, match="Plain HTTP"):
            load_config()

    def test_env_project_not_integer_raises(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("SEMAPHORE_PROJECT", "abc")
        with pytest.raises(ConfigurationError, match="SEMAPHORE_PROJECT"):
            load_config(str(_write_ini(tmp_path, self._INI)))

    def test_file_project_not_integer_raises(self, tmp_path: Path) -> None:
        ini = _write_ini(tmp_path, "[semaphore]\nurl = https://x.example\nproject = one\n")
        with pytest.raises(ConfigurationError, match=r"\[semaphore\] project"):
            load_config(str(ini))

    def test_missing_semaphore_section_still_raises_with_file(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("SEMAPHORE_URL", "https://from-env.example")
        ini = _write_ini(tmp_path, "[settings]\ntimeout = 5\n")
        with pytest.raises(ConfigurationError, match=r"Missing \[semaphore\]"):
            load_config(str(ini))

    def test_dotenv_url_overrides_file(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        ini = _write_ini(
            tmp_path,
            """
            [semaphore]
            url = https://from-file.example

            [settings]
            load_dotenv = true
            """,
        )
        (tmp_path / ".env").write_text("SEMAPHORE_URL=https://from-dotenv.example\n")
        (tmp_path / ".env").chmod(0o600)
        assert load_config(str(ini)).url == "https://from-dotenv.example"

    def test_describe_source(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        ini = _write_ini(tmp_path, self._INI)
        assert load_config(str(ini)).describe_source() == f"{ini} -> https://from-file.example"
        monkeypatch.setenv("SEMAPHORE_URL", "https://from-env.example")
        assert load_config(str(ini)).describe_source() == (
            f"{ini} + environment (SEMAPHORE_URL) -> https://from-env.example"
        )
        bare = SemaphoreConfig(url="https://x.example")
        assert bare.describe_source() == "no semacli.ini -> https://x.example"
