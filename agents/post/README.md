# Post agent

Finds posts by GoMeal cooks and hands them to the app as `FeedCard`s.

## When to use
- When someone wants ideas or a dish, call search_posts first: it finds real dishes from cooks on
  the app. Say why they fit. For what is popular or trending, call get_trending_posts.
- To answer questions about one post, such as its steps or whether it suits them, call get_post.

## Actions

| Action | What it does | Card the app gets |
| --- | --- | --- |
| `search_posts` | Finds posts by meaning, with diet and allergy filters | `chat_posts` |
| `get_trending_posts` | The posts people act on most, newest actions counting more | `chat_posts` |
| `get_post` | One post in full. It becomes the conversation's open post | `chat_post` |

## Cards

- `chat_posts`: `{ posts: (FeedCard & { id, dish_name, difficulty, image_url, allergen_check })[] }`.
  `allergen_check` is `not_requested`, `no_match_found` or `unknown`. None of them means safe.
- `chat_post`: `{ post: FullPost }`.

`FeedCard` and `FullPost` are in [`schemas/feed.py`](../../schemas/feed.py) and match the app's types.

## Rules

- A post is only shown if the feed could show it: active, approved by moderation, by an active user,
  and with no block between the two users.
- Trending uses the backend's action weights (cook 5, star 2.5, share 2, love 1.5, view 0.5), and an
  action counts half after 14 days. It does not read `post.trend_rank`, which the feed overwrites for
  every user it ranks. The order can therefore differ from the Trends screen, which is personal.
