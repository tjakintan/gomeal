# Chat

The router. The model reads a message and picks actions, and the agents carry them out. It has no
knowledge of posts, carts or credits itself.

```text
message -> ChatAgent.run -> model picks actions -> agents run them -> reply, then the cards
```

- One model call decides and answers. Agents do not call the chat model again, except that recipe
  parts are written by the recipe generator.
- The routing rules are the "When to use" section of each agent's README. They are read when the
  server starts, so editing a README changes how the chat behaves.
- The socket events are described in [`chat_socket.py`](../../sockets/chat_socket.py).

## Memory

| What | Where | Lasts |
| --- | --- | --- |
| Messages and their cards | `ai_messages` | Forever, `chat_history` and `chat_open` read them |
| Summary of older messages | `ai_conversations.summary` | The conversation |
| The post being discussed | `ai_conversations.active_post_id` | The conversation |
| Facts about the user | `ai_user_memory` | All conversations |

When more than 18 messages are not in the summary, all but the last 12 are added to it. This happens
after the reply, so nobody waits for it.

## Add an agent

1. Make `agents/<name>/` with an `Agent` subclass in `agent.py`, and its SQL in `store.py`.
2. Write its `README.md`, with a "When to use" section and every action listed.
3. Add it to `agents/registry.py`.
4. Add a scenario to `tests/live_chat.py`.
