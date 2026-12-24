"""Configuration management for semacli."""

import configparser
import os
import stat
import sys
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path

import click
from dotenv import load_dotenv

from .config_env import ENV_TOKEN, ENV_URL, env, env_overrides, resolve_project, resolve_url
from .exceptions import ConfigurationError
from .hooks import HookConfig, parse_hook_config

DEFAULT_CONFIG_NAME = "semacli.ini"


@dataclass
class SemaphoreConfig:
    """Semaphore connection configuration."""

    url: str
    bearer_token: str | None = None
    project: int | None = None
    timeout: int = 30
    verify_ssl: bool = True
    allow_http: bool = False
    hooks: HookConfig = field(default_factory=HookConfig)
    load_dotenv: bool = False
    load_dotenv_file: str | None = None
    use_system_ca: bool = False
    config_file: Path | None = None
    env_overrides: tuple[str, ...] = ()

    def describe_source(self) -> str:
        """Where this configuration came from, for ``-v`` (ken #1443)."""
        where = str(self.config_file) if self.config_file else "no semacli.ini"
        if self.env_overrides:
            where += f" + environment ({', '.join(self.env_overrides)})"
        return f"{where} -> {self.url}"


def load_config(config_path: str = DEFAULT_CONFIG_NAME) -> SemaphoreConfig:
    """Load configuration from semacli.ini and the environment.

    ``SEMAPHORE_URL``, ``SEMAPHORE_PROJECT`` and ``SEMAPHORE_TOKEN``
    override the file key by key. The file is optional when it is the
    default name and ``SEMAPHORE_URL`` is set; an explicit ``-c`` path
    that does not exist is always an error.

    Raises:
        ConfigurationError: If configuration is invalid
    """
    config = configparser.ConfigParser(interpolation=None)

    config_file = _find_config_file(config_path)

    if not config_file or not Path(config_file).exists():
        if config_path == DEFAULT_CONFIG_NAME and env(ENV_URL):
            return _parse_config(config, None)
        msg = f"Configuration file not found: {config_path}"
        if config_path == DEFAULT_CONFIG_NAME:
            msg += f" (and {ENV_URL} is not set)"
        raise ConfigurationError(msg)

    try:
        config.read(config_file, encoding="utf-8")
    except UnicodeDecodeError as err:
        msg = f"Configuration file {config_file} is not valid UTF-8 ({err.reason} at byte {err.start})"
        raise ConfigurationError(msg) from err

    return _parse_config(config, Path(config_file))


def _find_config_file(config_path: str) -> str | None:
    """Find configuration file in standard locations.

    Search order:
    1. Absolute path (if provided)
    2. Current directory
    3. User home directory (~/.semacli.ini)
    4. /usr/local/etc/semacli.ini
    """
    if Path(config_path).is_absolute():
        return config_path

    current_dir = Path.cwd() / config_path
    if current_dir.exists():
        return str(current_dir)

    home_dir = Path.home() / f".{config_path}"
    if home_dir.exists():
        return str(home_dir)

    system_config = Path("/usr/local/etc") / config_path
    if system_config.exists():
        return str(system_config)

    return config_path


def _resolve_token(
    config: configparser.ConfigParser, sema_section: configparser.SectionProxy
) -> str | None:
    """Resolve the bearer token: SEMAPHORE_TOKEN, then [auth] or [semaphore].

    SEMAPHORE_TOKEN wins over the file like the other environment
    overrides — a URL taken from the environment must not be sent a
    token chosen by whichever semacli.ini the cwd happened to hold.
    """
    env_token = env(ENV_TOKEN)
    if env_token:
        return env_token
    if "auth" not in config:
        return sema_section.get("bearer_token")
    auth_section = config["auth"]
    method = auth_section.get("method", "bearer_token")
    if method == "bearer_token":
        return auth_section.get("bearer_token")
    if method == "env_var":
        env_var = auth_section.get("env_var", "SEMAPHORE_TOKEN")
        return os.environ.get(env_var)
    msg = f"Unknown auth method: {method}"
    raise ConfigurationError(msg)


def _clean_url(url: str, *, allow_http: bool) -> str:
    """Strip trailing slashes and refuse plain HTTP unless explicitly allowed."""
    clean_url = url.rstrip("/")
    if clean_url.startswith("http://") and not allow_http:
        msg = (
            "Plain HTTP url is refused by default. Set 'allow_http = true' "
            "in the [settings] section to enable it (not recommended)."
        )
        raise ConfigurationError(msg)
    return clean_url


def _parse_config(config: configparser.ConfigParser, config_file: Path | None) -> SemaphoreConfig:
    """Parse configuration into SemaphoreConfig object.

    ``config_file`` is None when no semacli.ini exists and the whole
    configuration comes from the environment.
    """
    if "semaphore" not in config:
        if config_file is not None:
            msg = "Missing [semaphore] section in configuration"
            raise ConfigurationError(msg)
        config.add_section("semaphore")

    sema_section = config["semaphore"]

    timeout, verify_ssl, allow_http, load_dotenv_flag, load_dotenv_file, use_system_ca = (
        _parse_settings(config)
    )

    # Apply dotenv BEFORE reading the environment so SEMAPHORE_*-style
    # vars sourced from .env are visible when we read os.environ below.
    if load_dotenv_flag and config_file is not None:
        _apply_dotenv(config_file, load_dotenv_file)

    url = resolve_url(sema_section)
    project = resolve_project(sema_section)
    bearer_token = _resolve_token(config, sema_section)

    hooks = HookConfig()
    if "hook" in config and config_file is not None:
        try:
            hooks = parse_hook_config(dict(config["hook"]), config_file)
        except ValueError as exc:
            raise ConfigurationError(str(exc)) from exc

    clean_url = _clean_url(url, allow_http=allow_http)

    return SemaphoreConfig(
        url=clean_url,
        bearer_token=bearer_token,
        project=project,
        timeout=timeout,
        verify_ssl=verify_ssl,
        allow_http=allow_http,
        hooks=hooks,
        load_dotenv=load_dotenv_flag,
        load_dotenv_file=load_dotenv_file,
        use_system_ca=use_system_ca,
        config_file=config_file,
        env_overrides=env_overrides(),
    )


def _parse_settings(
    config: configparser.ConfigParser,
) -> tuple[int, bool, bool, bool, str | None, bool]:
    """Parse the optional [settings] section.

    Returns (timeout, verify_ssl, allow_http, load_dotenv_flag,
    load_dotenv_file, use_system_ca), with defaults when the section
    (or a key) is absent.
    """
    if "settings" not in config:
        return 30, True, False, False, None, _default_use_system_ca()

    settings_section = config["settings"]
    return (
        settings_section.getint("timeout", 30),
        settings_section.getboolean("verify_ssl", True),
        settings_section.getboolean("allow_http", False),
        settings_section.getboolean("load_dotenv", False),
        settings_section.get("load_dotenv_file") or None,
        _resolve_use_system_ca(settings_section.get("use_system_ca")),
    )


def _default_use_system_ca() -> bool:
    """Default for `use_system_ca` when [settings] is absent or silent.

    `auto` semantics: on by default on Windows (where the certifi bundle
    doesn't include corporate root CAs installed via Group Policy), off
    elsewhere (where certifi is the conventional source of trust).
    """
    return sys.platform == "win32"


def _resolve_use_system_ca(raw: str | None) -> bool:
    """Parse the `use_system_ca` value (`true`/`false`/`auto`)."""
    if raw is None:
        return _default_use_system_ca()
    normalized = raw.strip().lower()
    if normalized in {"auto", ""}:
        return _default_use_system_ca()
    if normalized in {"true", "yes", "on", "1"}:
        return True
    if normalized in {"false", "no", "off", "0"}:
        return False
    msg = f"[settings] use_system_ca: expected true/false/auto, got {raw!r}"
    raise ConfigurationError(msg)


def _apply_dotenv(config_file: Path, override_path: str | None) -> None:
    """Load `.env` values into os.environ if [settings] load_dotenv = true.

    Path resolution:
      - Default: <config_dir>/.env
      - load_dotenv_file absolute: used as-is
      - load_dotenv_file relative: resolved against config_dir

    Missing file is a silent no-op (a user who toggled the flag then
    removed the file shouldn't get a crash). Existing shell vars win
    over .env values (override=False).

    Warns on world-readable permissions to nudge users toward chmod 600.
    """
    config_dir = config_file.parent.resolve()
    if override_path is None:
        dotenv_path = config_dir / ".env"
    else:
        p = Path(override_path)
        dotenv_path = p if p.is_absolute() else (config_dir / p)

    if not dotenv_path.exists():
        return

    with suppress(OSError):
        mode = dotenv_path.stat().st_mode
        if mode & (stat.S_IRWXG | stat.S_IRWXO):
            click.echo(
                f"WARNING: {dotenv_path} is group/world-accessible "
                f"(mode {mode & 0o777:#o}) — chmod 600 recommended",
                err=True,
            )

    load_dotenv(dotenv_path, override=False)
