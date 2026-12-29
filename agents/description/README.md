# Description agent

Answers about one part of a dish. `generate.py` writes that part, for the chat and for `POST /generate`.

## When to use
- When someone wants a description or caption for a dish they will post, call write_description.

## Actions

| Action | What it does | Card the app gets |
| --- | --- | --- |
| `write_description` | A short description for a dish | `chat_recipe_part` |

## Cards

`chat_recipe_part`: `{ field: "description", dish_name, post_id, source, data }`, where `data` is
`string`. `source` is `post` when it was read from a post, and `ai` when it was written now.

## Rules

- With neither a dish nor a post id it uses the conversation's open post.
- The code is shared by five agents, in [`context/field_agent.py`](../context/field_agent.py).
