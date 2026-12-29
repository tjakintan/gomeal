# Nutrition agent

Answers about one part of a dish. `generate.py` writes that part, for the chat and for `POST /generate`.

## When to use
- For only the calories or nutrients of a dish or a post, call get_nutrition. AI values are
  estimates, so say so.

## Actions

| Action | What it does | Card the app gets |
| --- | --- | --- |
| `get_nutrition` | Calories and nutrients per serving | `chat_recipe_part` |

## Cards

`chat_recipe_part`: `{ field: "nutrition", dish_name, post_id, source, data }`, where `data` is
`NutritionData`. `source` is `post` when it was read from a post, and `ai` when it was written now.

## Rules

- With neither a dish nor a post id it uses the conversation's open post.
- The code is shared by five agents, in [`context/field_agent.py`](../context/field_agent.py).
