"""Socket events for chat, on the same authenticated socket as image scanning.

App sends:     chat_message {text, conversation_id?}   chat_memory_answer {id, keep}
Server emits:  chat_started, chat_status, chat_token, chat_memory, chat_posts,
               chat_recipe, chat_done, chat_error
"""
import asyncio

from agents.chat import ChatAgent, ChatError


def register_chat(sio, sessions: dict[str, dict], agent: ChatAgent) -> None:
    busy: set[str] = set()              # one reply at a time per user, on any device
    tasks: set[asyncio.Task] = set()    # asyncio only keeps weak references

    async def reply(sid: str, sub: str, text: str, conversation_id) -> None:
        queue: asyncio.Queue = asyncio.Queue()
        loop = asyncio.get_running_loop()

        def emit(event: str, data: dict) -> None:   # called from the worker thread
            loop.call_soon_threadsafe(queue.put_nowait, (event, data))

        async def send() -> None:
            while (item := await queue.get()) is not None:
                await sio.emit(item[0], item[1], to=sid)

        sender = asyncio.create_task(send())
        try:
            await asyncio.to_thread(agent.run, sub, text, conversation_id, emit)
        except ChatError as exc:
            emit("chat_error", {"error": str(exc)})
        except Exception as exc:
            print(f"[chat] error user={sub}: {type(exc).__name__}: {exc}")
            emit("chat_error", {"error": "chat_failed"})
        finally:
            loop.call_soon_threadsafe(queue.put_nowait, None)
            await sender
            busy.discard(sub)

    @sio.on("chat_message")
    async def chat_message(sid, data):
        user = sessions.get(sid)
        if not user:
            return {"error": "unauthorized_access"}
        if not isinstance(data, dict) or not isinstance(data.get("text"), str):
            return {"error": "bad_message"}
        conversation_id = data.get("conversation_id")
        if conversation_id is not None and not isinstance(conversation_id, str):
            return {"error": "bad_message"}
        sub = str(user["sub"])
        if sub in busy:
            return {"error": "still_replying"}
        busy.add(sub)
        task = asyncio.create_task(reply(sid, sub, data["text"], conversation_id))
        tasks.add(task)
        task.add_done_callback(tasks.discard)
        return {"ok": True}

    @sio.on("chat_memory_answer")
    async def chat_memory_answer(sid, data):
        user = sessions.get(sid)
        if not user:
            return {"error": "unauthorized_access"}
        if not isinstance(data, dict) or not isinstance(data.get("keep"), bool):
            return {"error": "bad_message"}
        ok = await asyncio.to_thread(
            agent.store.answer_memory, str(user["sub"]), str(data.get("id")), data["keep"])
        return {"ok": True} if ok else {"error": "not_found"}
