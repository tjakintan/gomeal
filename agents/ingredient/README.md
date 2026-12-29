# Ingredient agent

Answers about one part of a dish. `generate.py` writes that part, for the chat and for `POST /generate`.

## When to use
- For only the ingredients of a dish or a post, call get_ingredients.

## Actions

| Action | What it does | Card the app gets |
| --- | --- | --- |
| `get_ingredients` | The ingredient list with amounts | `chat_recipe_part` |

## Cards

`chat_recipe_part`: `{ field: "ingredients", dish_name, post_id, source, data }`, where `data` is
`IngredientInput[]`. `source` is `post` when it was read from a post, and `ai` when it was written now.

## Rules

- With neither a dish nor a post id it uses the conversation's open post.
- The code is shared by five agents, in [`context/field_agent.py`](../context/field_agent.py).
- The other files here belong to live scanning: `image_detector.py` sees food, `extractor.py` matches
  names to the catalog and `expander.py` lists what a dish is made of.
