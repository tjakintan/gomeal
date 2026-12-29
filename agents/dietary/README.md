# Dietary agent

Answers about one part of a dish. `generate.py` writes that part, for the chat and for `POST /generate`.

## When to use
- For whether a dish or a post is vegan, halal, keto and so on, call check_diets. It is not an
  allergy check.

## Actions

| Action | What it does | Card the app gets |
| --- | --- | --- |
| `check_diets` | Which of the nine diets a dish suits | `chat_recipe_part` |

## Cards

`chat_recipe_part`: `{ field: "dietary", dish_name, post_id, source, data }`, where `data` is
`DietaryData`. `source` is `post` when it was read from a post, and `ai` when it was written now.

## Rules

- With neither a dish nor a post id it uses the conversation's open post.
- The code is shared by five agents, in [`context/field_agent.py`](../context/field_agent.py).
