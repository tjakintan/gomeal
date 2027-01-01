"""Socket events for chat, on the same authenticated socket as image scanning.

App sends:     chat_message {text?, conversation_id?, media? | media_url?, post_id?,
               personality?, speech?: {id, voice}}  -> {ok, speech?}
               chat_memory_answer {id, keep}
               chat_transcribe {audio}  -> {text}, for a voice message. audio is the raw bytes of
               one audio file, up to 2 minutes. Nothing is saved: send the text as chat_message.
               Errors: no_speech, audio_too_long, bad_audio, daily_limit, still_transcribing,
               voice_unavailable, transcribe_failed
               chat_speak {message_id, voice}  -> {audio}, an mp3 of that reply. voice is one of
               VOICES in services/voice.py. Errors: not_found, bad_voice, nothing_to_say,
               daily_limit, still_speaking, voice_unavailable, speak_failed
               search_analyze {query}  -> {id, query, text}, the overview in the search screen. text
               is empty when the search is not about food. It can hold **bold** and links to
               posts: [Jollof rice](post:12). Errors: daily_limit, overview_failed
               cook_post_analyze {post_id}  -> {id, query, text}, the overview in the cook screen.
               query is the name of the dish. Errors: not_found, daily_limit, overview_failed
               search_keep {id}  -> {conversation_id, message_id}. Saves either overview as a
               conversation, for chat_rate or a follow-up chat_message. Errors: not_found
               chat_rate {message_id, rating}  -> {ok}. rating is 1 or -1, and 0 takes it back.
               message_id is a reply's, from chat_done or chat_open
               chat_history {}  -> {conversations: [{id, title, updated_at}]}, newest first
               chat_delete {conversation_id}  -> {ok}. Deletes it for good, with its messages
               and their photos and videos.
               Errors: conversation_not_found, still_replying
               chat_open {conversation_id}  -> {messages: [{id, role, content, created_at,
               media, media_url, rating, cards: [{event, data}]}]}, where cards are the events below
               media_url in chat_open is a link that works for 12 hours: open the chat again
               for a new one.
               media is the raw bytes of one photo or video, for small files: the whole message
               must fit in the socket's 10 MB. media_url is an https URL on MEDIA_ALLOWED_HOSTS,
               for a file the app has already uploaded, up to 100 MB. Use it for videos.
               text may be left out when there is media.
               post_id is the post the user has open, so that "this" means that post.
               personality is sent when the user talks, for a short reply that is read out:
               assistant, storyteller, kids or coach
               speech reads the reply out while it is being written, as chat_audio events. id is
               any text of the app's own, up to 64 characters, and comes back in those events.
               {ok, speech: true} says that they will follow
Server emits:  generating_chat {generating, conversation_id}: true when a reply starts, false when it
               has ended or failed and the next message may be sent. conversation_id is null
               at the start of a new conversation
               chat_started, chat_status, chat_token, chat_memory, then the cards, then
               chat_done or chat_error. What each card holds is in the README of its agent:
               chat_posts, chat_post (post), chat_recipe (recipe), chat_recipe_part (nutrition,
               steps and so on), chat_carts, chat_cart, chat_cart_deleted, chat_cost
               (cart), chat_meal_plan (meal_plan), chat_credits, chat_reward_rules (credit), chat_leaderboard (users)
               chat_audio {id, audio}: an mp3 of the next sentence or so, in order. Then
               chat_audio_done {id, error?}, which can come after generating_chat false
"""
import asyncio
import uuid

from agents.chat import ChatAgent, ChatError
from agents.chat.agent import PERSONALITIES
from services.voice import Sentences


def _message_id(data) -> str | None:
    try:
        return str(uuid.UUID(data.get("message_id")))
    except (ValueError, TypeError, AttributeError):
        return None


def register_chat(sio, sessions: dict[str, dict], agent: ChatAgent) -> None:
    busy: set[str] = set()              # one reply at a time per user, on any device
    transcribing: set[str] = set()      # one recording at a time per user
    speaking: set[str] = set()          # one reply read out at a time per user
    summarizing: set[str] = set()       # conversation ids
    tasks: set[asyncio.Task] = set()    # asyncio only keeps weak references

    def start(work) -> None:
        task = asyncio.create_task(work)
        tasks.add(task)
        task.add_done_callback(tasks.discard)

    async def read_out(sid: str, sub: str, speech: dict, parts: asyncio.Queue) -> None:
        """Turns the parts of a reply into sound, one after the other, until None."""
        error = {}
        try:
            await asyncio.to_thread(agent.start_speaking, sub, speech["voice"])
            while (part := await parts.get()) is not None:
                if sid not in sessions:     # nobody is listening any more
                    return
                audio = await asyncio.to_thread(agent.speak_part, part, speech["voice"])
                if audio:
                    await sio.emit("chat_audio", {"id": speech["id"], "audio": audio}, to=sid)
        except ChatError as exc:
            error = {"error": str(exc)}
        except Exception as exc:
            print(f"[chat] speech error user={sub}: {type(exc).__name__}: {exc}")
            error = {"error": "speak_failed"}
        await sio.emit("chat_audio_done", {"id": speech["id"], **error}, to=sid)

    async def reply(sid: str, sub: str, text: str, conversation_id, media, post_id,
                    options: dict, speech: dict | None) -> None:
        queue: asyncio.Queue = asyncio.Queue()
        parts: asyncio.Queue = asyncio.Queue()      # of the reply, to read out
        sentences = Sentences()
        loop = asyncio.get_running_loop()

        def emit(event: str, data: dict) -> None:   # called from the worker thread
            loop.call_soon_threadsafe(queue.put_nowait, (event, data))

        async def send() -> None:
            while (item := await queue.get()) is not None:
                await sio.emit(item[0], item[1], to=sid)
                if speech:
                    # Anything but text, such as a tool that starts, means a pause in the reply
                    ready = (sentences.add(item[1]["text"]) if item[0] == "chat_token"
                             else sentences.finish())
                    for part in ready:
                        parts.put_nowait(part)

        emit("generating_chat", {"generating": True, "conversation_id": conversation_id})
        sender = asyncio.create_task(send())
        if speech:      # on its own, so that the text never waits for the sound
            start(read_out(sid, sub, speech, parts))
        done = None
        try:
            done = await asyncio.to_thread(
                agent.run, sub, text, conversation_id, emit, media, post_id, **options)
        except ChatError as exc:
            emit("chat_error", {"error": str(exc)})
        except Exception as exc:
            print(f"[chat] error user={sub}: {type(exc).__name__}: {exc}")
            emit("chat_error", {"error": "chat_failed"})
        finally:
            loop.call_soon_threadsafe(queue.put_nowait, None)
            await sender
            for part in sentences.finish():
                parts.put_nowait(part)
            parts.put_nowait(None)
            busy.discard(sub)  # first, so the app can send the next message at once
            await sio.emit("generating_chat", {
                "generating": False,
                "conversation_id": done["conversation_id"] if done else conversation_id}, to=sid)
        if done and done["conversation_id"] not in summarizing:
            summarizing.add(done["conversation_id"])
            try:
                await asyncio.to_thread(agent.summarize, done["conversation_id"])
            except Exception as exc:  # it is tried again after the next message
                print(f"[chat] summary failed: {type(exc).__name__}: {exc}")
            finally:
                summarizing.discard(done["conversation_id"])

    @sio.on("chat_message")
    async def chat_message(sid, data):
        user = sessions.get(sid)
        if not user:
            return {"error": "unauthorized_access"}
        if not isinstance(data, dict):
            return {"error": "bad_message"}
        media, url = data.get("media"), data.get("media_url")
        if (media is not None and not isinstance(media, (bytes, bytearray))) \
                or (url is not None and not isinstance(url, str)) or (media and url):
            return {"error": "bad_message"}
        media = bytes(media) if media else url or None
        text = data.get("text")
        if text is None and media:
            text = ""
        if not isinstance(text, str):
            return {"error": "bad_message"}
        conversation_id = data.get("conversation_id")
        if conversation_id is not None and not isinstance(conversation_id, str):
            return {"error": "bad_message"}
        post_id = data.get("post_id")
        if post_id is not None and (type(post_id) is not int or not 0 < post_id < 2**31):
            return {"error": "bad_message"}
        personality = data.get("personality")
        if personality is not None and (
                not isinstance(personality, str) or personality not in PERSONALITIES):
            return {"error": "bad_message"}
        options = {"personality": personality} if personality else {}
        speech = data.get("speech")
        if speech is not None and not (
                isinstance(speech, dict) and isinstance(speech.get("voice"), str)
                and isinstance(speech.get("id"), str) and 0 < len(speech["id"]) <= 64):
            return {"error": "bad_message"}
        sub = str(user["sub"])
        if sub in busy:
            return {"error": "still_replying"}
        busy.add(sub)
        start(reply(sid, sub, text, conversation_id, media, post_id, options, speech))
        return {"ok": True, "speech": True} if speech else {"ok": True}

    @sio.on("chat_transcribe")
    async def chat_transcribe(sid, data):
        user = sessions.get(sid)
        if not user:
            return {"error": "unauthorized_access"}
        audio = data.get("audio") if isinstance(data, dict) else None
        if not isinstance(audio, (bytes, bytearray)) or not audio:
            return {"error": "bad_message"}
        sub = str(user["sub"])
        if sub in transcribing:
            return {"error": "still_transcribing"}
        transcribing.add(sub)
        try:
            return {"text": await asyncio.to_thread(agent.transcribe, sub, bytes(audio))}
        except ChatError as exc:
            return {"error": str(exc)}
        except Exception as exc:
            print(f"[chat] transcribe error user={sub}: {type(exc).__name__}: {exc}")
            return {"error": "transcribe_failed"}
        finally:
            transcribing.discard(sub)

    @sio.on("chat_speak")
    async def chat_speak(sid, data):
        user = sessions.get(sid)
        if not user:
            return {"error": "unauthorized_access"}
        message_id = _message_id(data)
        if not message_id or not isinstance(data.get("voice"), str):
            return {"error": "bad_message"}
        sub = str(user["sub"])
        if sub in speaking:
            return {"error": "still_speaking"}
        speaking.add(sub)
        try:
            return {"audio": await asyncio.to_thread(agent.speak, sub, message_id, data["voice"])}
        except ChatError as exc:
            return {"error": str(exc)}
        except Exception as exc:
            print(f"[chat] speak error user={sub}: {type(exc).__name__}: {exc}")
            return {"error": "speak_failed"}
        finally:
            speaking.discard(sub)

    async def overview(sid, work, value, kind=str):
        """The events of the overviews: one value in, a dict out."""
        user = sessions.get(sid)
        if not user:
            return {"error": "unauthorized_access"}
        if type(value) is not kind or (kind is int and not 0 < value < 2**31):
            return {"error": "bad_message"}
        try:
            return await asyncio.to_thread(work, str(user["sub"]), value)
        except ChatError as exc:
            return {"error": str(exc)}
        except Exception as exc:
            print(f"[chat] overview error user={user['sub']}: {type(exc).__name__}: {exc}")
            return {"error": "overview_failed"}

    @sio.on("search_analyze")
    async def search_analyze(sid, data):
        return await overview(sid, agent.overview, data.get("query") if isinstance(data, dict) else None)

    @sio.on("cook_post_analyze")
    async def cook_post_analyze(sid, data):
        return await overview(sid, agent.post_overview,
                              data.get("post_id") if isinstance(data, dict) else None, int)

    @sio.on("search_keep")
    async def search_keep(sid, data):
        return await overview(sid, agent.keep_overview, data.get("id") if isinstance(data, dict) else None)

    @sio.on("chat_rate")
    async def chat_rate(sid, data):
        user = sessions.get(sid)
        if not user:
            return {"error": "unauthorized_access"}
        rating = data.get("rating") if isinstance(data, dict) else None
        if type(rating) is not int or rating not in (-1, 0, 1):
            return {"error": "bad_message"}
        message_id = _message_id(data)
        if not message_id:
            return {"error": "bad_message"}
        ok = await asyncio.to_thread(
            agent.store.rate_message, str(user["sub"]), message_id, rating)
        return {"ok": True} if ok else {"error": "not_found"}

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

    @sio.on("chat_history")
    async def chat_history(sid, data=None):
        user = sessions.get(sid)
        if not user:
            return {"error": "unauthorized_access"}
        return {"conversations": await asyncio.to_thread(
            agent.store.conversations, str(user["sub"]))}

    @sio.on("chat_delete")
    async def chat_delete(sid, data):
        user = sessions.get(sid)
        if not user:
            return {"error": "unauthorized_access"}
        if not isinstance(data, dict) or not isinstance(data.get("conversation_id"), str):
            return {"error": "bad_message"}
        sub = str(user["sub"])
        if sub in busy:  # the reply still has to be saved, maybe in this conversation
            return {"error": "still_replying"}
        ok = await asyncio.to_thread(
            agent.delete, sub, data["conversation_id"])
        return {"ok": True} if ok else {"error": "conversation_not_found"}

    @sio.on("chat_open")
    async def chat_open(sid, data):
        user = sessions.get(sid)
        if not user:
            return {"error": "unauthorized_access"}
        if not isinstance(data, dict) or not isinstance(data.get("conversation_id"), str):
            return {"error": "bad_message"}
        messages = await asyncio.to_thread(
            agent.open, str(user["sub"]), data["conversation_id"])
        return {"error": "conversation_not_found"} if messages is None else {"messages": messages}
