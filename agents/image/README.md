# Image agent

Reads the photo or video of a message, and finds posts that look like it. The other files here belong to live scanning and moderation.

## When to use
- With a photo or video, "find something like this" or "who posted this" means find_similar_posts.

## Actions

| Action | What it does | Card the app gets |
| --- | --- | --- |
| `find_similar_posts` | Posts that look like the photo or the end of the video | `chat_posts` |

## Rules

- `load_picture` takes bytes, or an https URL on `MEDIA_ALLOWED_HOSTS`. A video becomes up to 8 frames.
- The model itself sees the picture, so naming the dish needs no action.
- Results go through the [post agent](../post/README.md), so its rules hold here too.
