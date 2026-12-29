# Recipe agent

Writes complete new recipes. `generate.py` does the writing, for the chat and for `POST /generate`.

## When to use
- If no post fits, or they ask for a full recipe or "how do I make this", call generate_recipe. For
  a photo or video, name the dish yourself and call it for that dish. If you are not sure what the
  dish is, say so.

## Actions

| Action | What it does | Card the app gets |
| --- | --- | --- |
| `generate_recipe` | Writes one recipe per message and saves it in `ai_recipes` | `chat_recipe` |

## Cards

`chat_recipe`: `{ id, ai_generated: true, dish_name, description, difficulty, ingredients, steps,
nutrition, dietary }`. The fields are stored as in `post`, so `nutrition` is flat.

## Rules

- Allergies on file are always added to the request. A recipe that may hold one is thrown away.
- Dietary labels follow the ingredients when the two disagree.
