# Post agent

Finds posts by GoMeal cooks and hands them to the app as `FeedCard`s.

## When to use
- When someone wants ideas or a dish, call search_posts first: it finds real dishes from cooks on
  the app. Say why they fit. For what is popular or trending, call get_trending_posts.
- When they want an overview, such as what cooks make with eggs, call search_analyze instead of
  search_posts. Say what the dishes have in common and point out one or two.
- To answer questions about one post, such as its steps or whether it suits them, call get_post.
- When they ask you to analyze a post, or what you think of it, call post_analyze. Unless your reply
  is read out loud, answer in three to five short lines that each start with "• ": what the dish is
  and why it is good, how healthy it is, what it costs, and one tip or swap that fits what you know
  about the user. Start with the allergen warning when there is a match. Say that numbers are
  estimates, and leave out what is not known.

## Actions

| Action | What it does | Card the app gets |
| --- | --- | --- |
| `search_posts` | Finds posts by meaning, with diet and allergy filters | `chat_posts` |
| `search_analyze` | The same search, with what the dishes have in common | `chat_posts` |
| `get_trending_posts` | The posts people act on most, newest actions counting more | `chat_posts` |
| `get_post` | One post in full. It becomes the conversation's open post | `chat_post` |
| `post_analyze` | The same, with health notes and the cost | `chat_post`, unless the user has that post open |

## Cards

- `chat_posts`: `{ posts: (FeedCard & { id, dish_name, difficulty, image_url, allergen_check })[] }`.
  `allergen_check` is `not_requested`, `no_match_found` or `unknown`. None of them means safe.
- `chat_post`: `{ post: FullPost }`.

`FeedCard` and `FullPost` are in [`schemas/feed.py`](../../schemas/feed.py) and match the app's types.

## The overview in the search screen

`search_analyze` is also a socket event. `ChatAgent.overview` runs the action and has the model write a
few lines about it, without a conversation. Only when the user rates it or asks a follow-up question
does `keep_overview` save it as one. Its links look like `[Jollof rice](post:12)`, and only lead to
posts that the search found.

## The overview in the cook screen

The socket event `cook_post_analyze` does the same for one post: `ChatAgent.post_overview` runs
`post_analyze` and has the model write a few lines for someone who is going to cook it. It is kept by
`keep_overview` too, as a conversation with that post open.

## Analysis

- Health notes come from the post's own nutrition, per serving. High is 20% of the FDA's daily value.
- The cost uses catalog prices, as carts do. It is left out when over half of the ingredients have no
  price or no amount that can be converted, or when a serving would cost over 100, because then an
  amount in the post is wrong.

## Rules

- A post is only shown if the feed could show it: active, approved by moderation, by an active user,
  and with no block between the two users.
- Trending uses the backend's action weights (cook 5, star 2.5, share 2, love 1.5, view 0.5), and an
  action counts half after 14 days. It does not read `post.trend_rank`, which the feed overwrites for
  every user it ranks. The order can therefore differ from the Trends screen, which is personal.
