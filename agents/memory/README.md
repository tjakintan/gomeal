# Memory agent

Remembers lasting facts about a user, in `ai_user_memory`.

## When to use
- Call remember for lasting facts about the user (allergies, diet, tastes, equipment, goals), not
  for what they want today.

## Actions

| Action | What it does | Card the app gets |
| --- | --- | --- |
| `remember` | Suggests a fact, which the user confirms or rejects | `chat_memory`, sent at once |

## Cards

`chat_memory`: `{ id, kind, value }`. The app answers with `chat_memory_answer { id, keep }`.

## Rules

- An allergy counts from the moment it is mentioned, even before it is confirmed.
- The memory of one conversation (its summary and open post) is kept by the [chat](../chat/README.md).
