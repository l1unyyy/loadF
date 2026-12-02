"""Access checks shared by the Mini App and Telegram inline audio."""
import hmac
from time import time

from aiogram.utils.web_app import safe_parse_webapp_init_data

LAUNCH_MAX_AGE = 86400
INLINE_TTL = 86400
SESSION_COOKIE = "__Host-loadf-session"


def verified_launch(token, raw):
    if not isinstance(raw, str) or not 0 < len(raw) <= 8192:
        return None
    try:
        launch = safe_parse_webapp_init_data(token, raw)
        timestamp = launch.auth_date.timestamp()
        if launch.user and -60 <= time() - timestamp < LAUNCH_MAX_AGE:
            return launch
    except (ValueError, KeyError, TypeError, OverflowError, OSError):
        pass
    return None


def sign_access(token, purpose, subject, expires):
    message = f"loadf:{purpose}:{expires}:{subject}".encode()
    return hmac.digest(token.encode(), message, "sha256").hex()


def valid_access(token, purpose, subject, expires, signature):
    return (
        expires.isascii() and expires.isdecimal() and len(expires) <= 12
        and int(expires) > time()
        and len(signature) == 64 and signature.isascii()
        and hmac.compare_digest(sign_access(token, purpose, subject, int(expires)), signature)
    )


def session_user(token, cookie):
    user, _, signed = cookie.partition(".")
    expires, _, signature = signed.partition(".")
    if (
        0 < len(user) <= 16 and user.isascii() and user.isdecimal()
        and valid_access(token, "miniapp", user, expires, signature)
    ):
        return user
    return None


def invalid_audio(error):
    # Only errors indicating a permanently unusable file identifier.
    message = str(error).upper()
    return any(code in message for code in (
        "AUDIO_CONTENT_TYPE_INVALID", "FILE_ID_INVALID", "WRONG_FILE_IDENTIFIER",
        "WRONG REMOTE FILE IDENTIFIER", "INVALID FILE ID", "FILE_ID_EMPTY",
    ))
