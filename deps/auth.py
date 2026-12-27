import hmac
import os
import jwt
from fastapi import Header, HTTPException

ACCESS_SECRET = os.environ["JWT_ACCESS_SECRET"]

def decode_token(token: str) -> dict:
    """Raises jwt exceptions on failure — caller decides how to handle."""
    return jwt.decode(token, ACCESS_SECRET, algorithms=["HS256"])

def _user(authorization: str = Header(None)) -> dict:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="unauthorized_access")

    token = authorization.split(" ", 1)[1]

    try:
        return decode_token(token)
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="invalid_or_expired_token")
    except jwt.InvalidTokenError:
        raise HTTPException(status_code=401, detail="invalid_or_expired_token")

def _user_or_service(authorization: str = Header(None)) -> dict:
    """
    A signed-in user (JWT), or one of our own services (CHEFNEX_API_KEY).
    Both are sent as a bearer token. A service has "service" as its sub.
    """
    key = os.getenv("CHEFNEX_API_KEY")
    if key and hmac.compare_digest((authorization or "").encode(), f"Bearer {key}".encode()):
        return {"sub": "service"}
    return _user(authorization)
