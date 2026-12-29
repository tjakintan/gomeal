# Context

What the agents share. It is not an agent itself.

| File | Contents |
| --- | --- |
| `agent.py` | `Agent`, `Action`, and `Turn`: the allergies, posts and cards of one message |
| `field_agent.py` | Base of the ingredient, steps, nutrition, dietary and description agents |
| `store.py` | Base for SQL classes, and which posts a user may see |
| `allergens.py` | Allergy names to catalog tags and words to look for |
| `builder.py` | Turns a dish name, photo or video into a `RecipeContext` |
| `base.py` | Base of the generators: prompt, parse, retry |
| `llm.py`, `bedrock.py` | The local Qwen model and Claude on Bedrock |
