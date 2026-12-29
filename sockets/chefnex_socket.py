"""Sign-in for the socket that chat (chat_socket.py) and scanning (image_socket.py) share."""
import jwt
import socketio

from deps.auth import decode_token

# session_id -> user payload, tracks which sockets are authenticated
_authenticated_sessions: dict[str, dict] = {}


def _chefNex_sockets(sio: socketio.AsyncServer):

    @sio.on("connect")
    async def connect(sid, environ, auth):
        token = (auth or {}).get("token")

        if not token:
            raise socketio.exceptions.ConnectionRefusedError("unauthorized_access")

        try:
            user = decode_token(token)
        except jwt.ExpiredSignatureError:
            raise socketio.exceptions.ConnectionRefusedError("invalid_or_expired_token")
        except jwt.InvalidTokenError:
            raise socketio.exceptions.ConnectionRefusedError("invalid_or_expired_token")

        _authenticated_sessions[sid] = user
        print(f"[chefNex_socket] => connected_{sid}_user_{user.get('sub')}")


    @sio.on("disconnect")
    async def disconnect(sid):
        _authenticated_sessions.pop(sid, None)
        print(f"[chefNex_socket] => disconnected_{sid}")
