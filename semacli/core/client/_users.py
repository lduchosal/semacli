"""User endpoints: self, tokens, admin users, server info."""

from typing import Any

from ..exceptions import SemaphoreAPIError
from ..models import ApiInfo, User, UserToken
from ._base import BaseClient


class UsersMixin(BaseClient):
    """Current user, API tokens, admin user management and server info."""

    def whoami(self) -> User:
        """GET /api/user."""
        data = self._request("user")
        if not isinstance(data, dict):
            msg = "Unexpected response for /user"
            raise SemaphoreAPIError(msg)
        return User.model_validate(data)

    def list_user_tokens(self) -> list[UserToken]:
        """GET /api/user/tokens."""
        data = self._request("user/tokens")
        if not isinstance(data, list):
            msg = "Unexpected response for /user/tokens"
            raise SemaphoreAPIError(msg)
        return [UserToken.model_validate(item) for item in data]

    def create_user_token(self) -> UserToken:
        """POST /api/user/tokens — returns the freshly minted token id.

        The response is the only chance to read the secret; subsequent
        ``list_user_tokens`` calls expose only the metadata.
        """
        data = self._request("user/tokens", method="POST", body={})
        if not isinstance(data, dict):
            msg = "Unexpected response for POST /user/tokens"
            raise SemaphoreAPIError(msg)
        return UserToken.model_validate(data)

    def delete_user_token(self, token_id: str) -> None:
        """DELETE /api/user/tokens/{tid}."""
        self._request(f"user/tokens/{token_id}", method="DELETE")

    def get_info(self) -> ApiInfo:
        """GET /api/info — server metadata.

        Semaphore requires the bearer token on this endpoint (401 without);
        only /api/ping is anonymous (ken #1471).
        """
        data = self._request("info")
        if not isinstance(data, dict):
            msg = "Unexpected response for /info"
            raise SemaphoreAPIError(msg)
        return ApiInfo.model_validate(data)

    def list_users(self) -> list[User]:
        """GET /api/users — admin only."""
        data = self._request("users")
        if not isinstance(data, list):
            msg = "Unexpected response for /users"
            raise SemaphoreAPIError(msg)
        return [User.model_validate(item) for item in data]

    def get_user(self, user_id: int) -> User:
        """GET /api/users/{uid} — admin only."""
        data = self._request(f"users/{user_id}")
        if not isinstance(data, dict):
            msg = "Unexpected response for /users/{uid}"
            raise SemaphoreAPIError(msg)
        return User.model_validate(data)

    def create_user(
        self,
        username: str,
        name: str,
        email: str,
        password: str,
        *,
        admin: bool = False,
    ) -> User:
        """POST /api/users — admin only."""
        body: dict[str, Any] = {
            "username": username,
            "name": name,
            "email": email,
            "password": password,
            "admin": admin,
        }
        data = self._request("users", method="POST", body=body)
        if not isinstance(data, dict):
            msg = "Unexpected response for POST /users"
            raise SemaphoreAPIError(msg)
        return User.model_validate(data)

    def update_user(self, user_id: int, **fields: str | int | bool | None) -> None:
        """PUT /api/users/{uid} — admin only, read-modify-write (ken #1170).

        Without it a lone ``--email`` blanked name/username and reset
        ``admin`` to false. 2FA state (``totp`` / ``email_otp``) is not a
        PUT field and is dropped.
        """
        self._put_merged(
            f"users/{user_id}",
            fields,
            {"id": user_id},
            drop=frozenset({"totp", "email_otp", "created"}),
        )

    def delete_user(self, user_id: int) -> None:
        """DELETE /api/users/{uid} — admin only."""
        self._request(f"users/{user_id}", method="DELETE")

    def set_user_password(self, user_id: int, password: str) -> None:
        """POST /api/users/{uid}/password — admin only."""
        self._request(
            f"users/{user_id}/password",
            method="POST",
            body={"password": password},
        )
