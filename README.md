# ChefNex

ChefNex is GoMeal's food AI service. It does four things:

- **Live food vision:** finds the food in a camera frame, draws boxes around it, matches it to the ingredient catalog and suggests similar posts.
- **Recipe generation:** turns a dish name, a photo or a video into ingredients, steps, dietary labels, nutrition and a description.
- **Chat:** answers about food and GoMeal, and routes each question to the agent for posts, recipes, carts, credits, users or app help.
- **Image moderation:** checks post images for unsafe content and for whether they fit the recipe.

One Python process loads all the models and serves everything on port 6970.

## Quick start

You need Docker with the NVIDIA container toolkit, a GPU, and access to the GoMeal Postgres database. The models use about 12 GB of GPU memory.

1. Set `DEV` in `config.env`, and create `.env.production` and `.env.development` (see [Configuration](#configuration)). `docker-compose.yml` also mounts `.env`, so that file must exist.
2. Start the service:

   ```bash
   docker compose up -d --build
   ```

3. Wait for `Uvicorn running on http://0.0.0.0:6970`. The first start also downloads the models.

   ```bash
   docker compose logs -f chefnex
   ```

4. Generate a recipe:

   ```bash
   docker compose exec chefnex python generate_cli.py "chicken alfredo"
   ```

The code is copied into the image, so rebuild after every change. The service is down while the models reload.

## API

| Endpoint | Purpose | Login |
| --- | --- | --- |
| Socket.IO | Chat, live camera frames and feedback | User JWT |
| `POST /generate` | Recipe generation | User JWT or `CHEFNEX_API_KEY` |
| `POST /generate/feedback` | Rate a generated recipe | User JWT |
| `POST /moderate/image` | Image moderation | `CHEFNEX_API_KEY` |
| `GET /health` | Load balancer check | None |

HTTP endpoints take the token as `Authorization: Bearer <token>`.

### `POST /generate`

| Field | Meaning |
| --- | --- |
| `n` | Dish name |
| `m` | Image or video: an https URL on a host in `MEDIA_ALLOWED_HOSTS`, or an S3 key in `MEDIA_BUCKET` |
| `q` | `ingredients`, `steps`, `dietary`, `nutrition`, `description`, or `all` (default) |

Send `n`, `m` or both.

```bash
curl http://localhost:6970/generate \
  -H "Authorization: Bearer $CHEFNEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"n": "chicken alfredo", "q": "ingredients"}'
```

```json
{
  "generation_id": "0f8c…32 characters",
  "ingredients": [
    {
      "id": 7, "name": "Fettuccine", "normalized_name": "fettuccine", "source": "manual",
      "category": null, "media_url": "https://...", "price": 1.93,
      "quantity": 200, "unit": "g"
    }
  ]
}
```

The response holds a `generation_id`, and the requested field or all five for `all`. The types are in [`schemas/`](schemas).

- `id` is null when an ingredient is not in the catalog.
- Teaspoons, tablespoons and cups are converted to ml. An amount in any other unit is text, such as `"2 cloves"`.
- Dietary and nutrition values are model estimates. Do not present them as allergy or medical advice.

| Status | `detail` |
| --- | --- |
| 401 | `unauthorized_access`, `invalid_or_expired_token` |
| 422 | `name_or_media_required`, `bad_media`, `no_dish_found` |
| 500 | `generation_failed` (the reason is in the logs) |

### `POST /generate/feedback`

Rates a recipe within an hour of its generation. Voting again on the same `field` changes the vote.

```json
{ "generation_id": "0f8c…", "field": "steps", "rating": -1, "reason": "incomplete" }
```

`field` is the part being rated, `all` by default. `rating` is `1` or `-1`. `reason` applies only to `-1`: `wrong_dish`, `inaccurate`, `incomplete`, `unsafe` or `other`. Errors are `generation_expired` (404), `field_not_generated` (422) and `feedback_failed` (500).

### `POST /moderate/image`

Called by the moderation worker. `image` is a URL or S3 key, as above, or a base64 JPEG data URL.

```json
{ "image": "https://...", "context": { "title": "Carbonara", "ingredients": "egg, pancetta" } }
```

```json
{ "flags": [], "relevant": true, "confidence": 0.95 }
```

`flags` can hold `nudity`, `sexual_content`, `minor_safety`, `graphic_violence`, `hate_symbol`, `drugs`, `weapons`, `self_harm` and `offensive_gesture`. The response is `null` when the model gave no usable answer. Send those images to manual review.

### Socket.IO

```javascript
const socket = io("http://localhost:6970", { auth: { token: "<jwt>" } });

socket.emit("image_frame", { data: bytes, width: 1280, height: 720, pixel_format: "jpeg" });

socket.on("generating_image", ({ generating }) => {});   // true while a frame is worked on
socket.on("frame_results", ({ items, similar_post_ids }) => {});
socket.on("detect_error", ({ message }) => {});   // "detect_failed"
```

`pixel_format` is `rgb` (default), `rgba`, `jpeg` or `png`. Each session processes one frame at a time. A second one is answered with `{ "error": "frame_already_processing" }`.

Each item has `id`, `frameId`, `label`, `box` (`[x1, y1, x2, y2]` in pixels of the original frame), `score`, `frameWidth`, `frameHeight` and `ingredient`. For a dish, `ingredient.ingredients` lists its likely components.

To rate an item within 15 minutes of its frame:

```javascript
socket.emit("feedback", { frame_id: item.frameId, item_id: item.id, rating: -1, reason: "wrong_item" });
```

`rating` is `1` or `-1`. `reason` applies only to `-1`: `wrong_item`, `wrong_box`, `wrong_ingredients`, `missing_item` or `other`.

The frames of all `-1` votes and 10% of `1` votes are saved as `chefnex_image/<frame_id>.jpg` in `S3_ML_BUCKET_NAME`, and the key is stored in `image_key`.

### Chat

Chat uses the same socket and login. Send a message, and draw the events that come back:

```javascript
socket.emit("chat_message", { text: "what's trending?", conversation_id }, (ack) => {});

socket.on("generating_chat", ({ generating, conversation_id }) => {});   // true until the reply has ended
socket.on("chat_token", ({ text }) => {});        // the reply, piece by piece
socket.on("chat_posts", ({ posts }) => {});       // a card, here FeedCards
socket.on("chat_done", ({ conversation_id, message_id }) => {});
```

Leave out `conversation_id` to start a conversation. A message can hold a photo or a video. For a voice message, send the audio file as `chat_transcribe {audio}` and then the text it returns as `chat_message`. In a spoken conversation, add a `personality` to the message, and `speech: {id, voice}` to hear the reply while it is being written: each sentence arrives as `chat_audio {id, audio}`, then `chat_audio_done {id, error?}`. `chat_speak {message_id, voice}` returns a finished reply as one mp3. Both use Amazon Polly and need the `polly:SynthesizeSpeech` permission. `search_analyze {query}` writes the short overview in the search screen, `cook_post_analyze {post_id}` the one in the cook screen, and `search_keep {id}` turns either into a conversation. `chat_rate {message_id, rating}` saves a 👍 (`1`) or 👎 (`-1`) in `ai_messages.rating`, and `0` takes it back. `chat_delete {conversation_id}` deletes a conversation for good. Photos and videos are kept in S3 as `<user>/ai_messages/<id>`. They stay private: `chat_open` gives links that work for 12 hours. [`chat_socket.py`](sockets/chat_socket.py) lists every event, and [`agents/chat/README.md`](agents/chat/README.md) explains routing and memory.

| Agent | Answers about |
| --- | --- |
| [post](agents/post/README.md) | Finding posts, what is trending, one post in full |
| [recipe](agents/recipe/README.md) | New recipes |
| [ingredient](agents/ingredient/README.md), [steps](agents/steps/README.md), [nutrition](agents/nutrition/README.md), [dietary](agents/dietary/README.md), [description](agents/description/README.md) | One part of a dish or a post |
| [image](agents/image/README.md) | Posts that look like a photo |
| [cart](agents/cart/README.md) | Reading, making, filling, renaming and deleting carts, and what a dish costs |
| [meal_plan](agents/meal_plan/README.md) | Planning breakfast, lunch and dinner, with carts for them |
| [credit](agents/credit/README.md) | XP, bread, streaks, and how to earn more |
| [users](agents/users/README.md) | The leaderboard and ranks |
| [help](agents/help/README.md) | How to use the app, and what to do when it does not work |
| [memory](agents/memory/README.md) | Lasting facts about the user |

### `GET /health`

Returns 200 `{"status": "ok"}`. It returns 503 with `draining` when AWS is about to reclaim the spot instance, or `llm_not_ready` when `LLM_HEALTH_URL` is set and does not answer.

## How it works

### Recipe generation

```text
dish name / image / video
        |
        v
agents/image/media.py       an image is 1 frame, a video is up to 8 frames spread over its length
        |
        v
agents/context/builder.py   Qwen looks at the input once and writes a RecipeContext
        |
        v
agents/{ingredient,steps,dietary,nutrition,description}/generate.py
                            read only the RecipeContext, and run as one batch
```

- The context holds the dish, likely ingredients, method, servings, constraints and uncertainties. It keeps the five parts consistent.
- It is cached for 15 minutes, so asking for one field at a time analyzes the input only once.
- An invalid model reply is retried once.
- Bedrock writes the recipe, in about 10 seconds. The model on the GPU looks at the image or video
  first, one at a time. The audio of a video is not used.

### Live food vision

1. Qwen lists the food visible in the frame.
2. BGE embeds each name, and pgvector finds the closest catalog ingredient.
3. A name without an exact match or at least 85% similarity is treated as a dish, and Qwen lists its typical ingredients.
4. OWLv2 finds a box for each food.
5. CLIP embeds the frame, and pgvector finds similar active posts.

### Models

| Job | Default model | Variable |
| --- | --- | --- |
| Seeing food, recipes, moderation | `Qwen/Qwen3-VL-4B-Instruct` | `VLM_MODEL` |
| Boxes | `google/owlv2-base-patch16-ensemble` | `BOX_MODEL` |
| Ingredient matching | `BAAI/bge-base-en-v1.5` (no default, must be set) | `TEXT_MODEL` |
| Similar posts | `openai/clip-vit-large-patch14-336` (no default, must be set) | `IMAGE_MODEL` |

### Stack

FastAPI and Socket.IO served by Uvicorn, PyTorch and Transformers for the models, Pillow and PyAV for media, Postgres with pgvector, and Docker Compose. Uvicorn runs a single worker because each worker would load its own copy of the models.

## Configuration

`config.env` holds one line, `DEV=true` or `DEV=false`. It selects `.env.development` or `.env.production`. Variables already set in the environment win. `config.env` is in git, so it must never hold secrets. The `.env` files are ignored.

```dotenv
# Login
JWT_ACCESS_SECRET=
CHEFNEX_API_KEY=

# Postgres with pgvector (SSL is required)
DB_HOST=
DB_PORT=5432
DB_NAME=
DB_USER=
DB_PASSWORD=

# Models
VLM_MODEL=Qwen/Qwen3-VL-4B-Instruct
VLM_MODEL_DEVICE=cuda
BOX_MODEL=google/owlv2-base-patch16-ensemble
BOX_MODEL_DEVICE=cuda
TEXT_MODEL=BAAI/bge-base-en-v1.5
TEXT_MODEL_DEVICE=cuda
IMAGE_MODEL=openai/clip-vit-large-patch14-336
IMAGE_MODEL_DEVICE=cuda
HF_HOME=/models/huggingface

# Media: comma-separated hosts that image and video URLs may use
MEDIA_ALLOWED_HOSTS=

# Bucket for rated camera frames. Needs AWS credentials.
S3_ML_BUCKET_NAME=
```

Optional:

| Variable | Purpose |
| --- | --- |
| `PORT` | Server port, 6970 by default |
| `CORS_ORIGINS` | Comma-separated browser origins. Native apps do not need it. |
| `MEDIA_BUCKET` | Lets media be given as an S3 key. Needs AWS credentials. |
| `LLM_BASE_URL` | Sends recipe generation and moderation to an OpenAI-compatible server such as vLLM. Live vision still uses the local model. |
| `LLM_HEALTH_URL` | Makes `/health` also check that server |
| `CHAT_DAILY_LIMIT` | Chat messages per user per day, 100 by default |
| `SPEECH_MODEL` | Whisper model for voice messages, `openai/whisper-large-v3-turbo` by default. `SPEECH_MODEL_DEVICE` is `cuda` by default. |
| `CHAT_MEDIA_BUCKET` | Bucket for the photos and videos of chats, `gomeal-storage` by default. Needs permission to get, put and delete. |
| `POLLY_REGION` | AWS region for spoken replies, `us-east-1` by default. It must have the neural voices. |
| `PRICE_CURRENCY` | Currency of catalog prices, `USD` by default |
| `INGREDIENT_CACHE_TTL` | Seconds to cache catalog matches, 300 by default. 0 turns it off. |
| `WATCH_SPOT_INTERRUPTION` | Watch for AWS spot shutdowns. On by default in production. |

## Development

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

This needs Python 3.11 or later. Run the tests. They fake the models and the database, so they need no GPU or downloads:

```bash
python -m unittest tests.test_generate tests.test_chat
```

`tests/live_chat.py` talks to the real chat model and reads the real database, but saves nothing. Run it in the rebuilt container:

```bash
docker exec -i chefnex python - < tests/live_chat.py
```

Run the server without Docker, which needs the database and the models. Set `HF_HOME` to a folder you can write to:

```bash
python -m server
```

To chat with a running server in the terminal, signed in as one of your users (messages are saved to that account):

```bash
docker exec -it chefnex python chat_cli.py "<profile name>"
```

`generate_cli.py` calls a running server. Use `--field steps` for one part, `--media <url>` for an image or video, and `--server <url>` for another server.

### Layout

| Path | Contents |
| --- | --- |
| `server.py` | Starts the app, `/health`, spot shutdown watcher |
| `sockets/chefnex_socket.py` | Socket sign-in, shared by chat and scanning |
| `sockets/image_socket.py` | Live scanning events |
| `routes/` | HTTP routes, embeddings, catalog queries, feedback |
| `agents/image/` | Live vision, media loading, moderation |
| `sockets/chat_socket.py` | Chat events |
| `agents/chat/` | The chat router, conversations and memory |
| `agents/registry.py` | The list of agents the chat can use |
| `agents/<name>/README.md` | What that agent can do, and when the chat uses it |
| `agents/recipe/` | Runs recipe generation |
| `agents/context/` | What agents share: base classes, recipe context, model calls |
| `agents/<field>/generate.py` | One generator per recipe field |
| `services/` | Database and S3 access |
| `migrations/` | Database changes. Run them by hand with `psql`, before deploying. |
| `schemas/` | Pydantic types. Not named `types`, which clashes with Python's own module. |
| `deps/auth.py` | JWT and API key checks |

To add a recipe field: write a `FieldGenerator` subclass, add it to the list in `agents/recipe/generate.py`, and add the field to `schemas/generator.py`.

## Deployment

A push to the `chefNex` branch deploys through [GitHub Actions](.github/workflows/deploy.yml). It runs `git reset --hard` in `~/chefNex` on the server and rebuilds the container. **Uncommitted changes to tracked files in that folder are lost.**

## Security

- Keep secrets in the `.env` files only, never in `config.env`.
- Keep `MEDIA_ALLOWED_HOSTS` short. It stops callers from making the server fetch other addresses.
- `/generate` is open to every signed-in user. If you set `MEDIA_BUCKET`, they can pass any key in that bucket.
- `/generate` has no per-user limit.
- Do not log frames, tokens or personal data.
