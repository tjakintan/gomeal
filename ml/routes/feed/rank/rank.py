import json
import numpy as np
from services.redis import r
from services.db import query

from brain.core.core.neuron import create_neuron, NeuronType
from brain.core.config.config import _load_network_config
from brain.utils.math_utils import compute_normalize_vector_1

from routes.post.post_utils import _get_seen_post_ids, _mark_ranked_posts_seen
from routes.feed.rank.diversify import _diversify_ranked_posts
from routes.user.get_user_embedding import _get_user_embedding


_brain = None


def _set_rank_brain(brain):
    """Attach the shared brain instance used by the ranker."""
    global _brain
    _brain = brain


# ------------------------------------------------------------------
# DB: scope filter + pgvector ordering happen in ONE query
# ------------------------------------------------------------------
# Scope lives in post_embeddings.scope_tags (same column pickScope() reads).
# scope_tags is jsonb shaped like:
#   {"dish_type": ["dessert"], "lifestyle": ["high_protein"], "intent": [], ...}
# i.e. family -> list of scope names. A scope matches if it appears in ANY
# family's list. `@>` containment is GIN-indexable, so we test one candidate
# per family: scope_tags @> {"<family>": ["<scope>"]}.
SCOPE_FAMILIES = ("dish_type", "cuisine", "intent", "lifestyle", "audience")
SCOPE_CLAUSE = "pe.scope_tags @> ANY(%s::jsonb[])"


def _scope_param(scope: str) -> list[str]:
    return [json.dumps({fam: [scope]}) for fam in SCOPE_FAMILIES]
# TODO: also exclude blocked users (port BLOCKED_USER_FILTER) so candidates
# never fail the card fetch in Node.


def _vec_literal(vec: np.ndarray) -> str:
    return "[" + ",".join(f"{float(x):.6f}" for x in vec) + "]"


def _fetch_scoped_candidates(
    user_vec: np.ndarray | None,
    limit: int,
    selected_scope: str | None,
) -> list[dict]:
    """
    Fetch candidate posts that actually contain the scope, ordered by cosine
    distance to the user vector (pe.embedding <=> user_vec) when we have one,
    otherwise by recency (cold start).

    Because the scope filter is in the WHERE clause, every returned post is
    guaranteed to match the scope, so the frontend never gets an empty category.
    """
    params: list = []
    where = ["p.status = 'active'", "pe.embedding IS NOT NULL"]

    if selected_scope:
        where.append(SCOPE_CLAUSE)
        params.append(_scope_param(selected_scope))

    if user_vec is not None:
        vec_param = _vec_literal(user_vec)
        sql = f"""
            SELECT p.id AS post_id, pe.updated_at, pe.embedding::text AS embedding,
                   (pe.embedding <=> %s::vector) AS distance
            FROM post p
            JOIN post_embeddings pe ON pe.post_id = p.id
            WHERE {' AND '.join(where)}
            ORDER BY pe.embedding <=> %s::vector
            LIMIT %s
        """
        params = [vec_param, *params, vec_param, limit]
    else:
        sql = f"""
            SELECT p.id AS post_id, pe.updated_at, pe.embedding::text AS embedding,
                   NULL::float AS distance
            FROM post p
            JOIN post_embeddings pe ON pe.post_id = p.id
            WHERE {' AND '.join(where)}
            ORDER BY pe.updated_at DESC
            LIMIT %s
        """
        params = [*params, limit]

    # query() handles the pool, commit/rollback, retries and returns RealDict rows
    return [dict(row) for row in (query(sql, params) or [])]


def _load_user_vec(user_sub: str) -> np.ndarray | None:
    raw = r.get(f"user_vec_{user_sub}")
    if raw:
        return np.array(json.loads(raw), dtype=np.float32)

    user_embedding = _get_user_embedding(user_sub=user_sub)
    if user_embedding is None:
        return None

    if isinstance(user_embedding, str):
        user_embedding = json.loads(user_embedding)

    vec = np.array(user_embedding, dtype=np.float32)
    r.set(f"user_vec_{user_sub}", json.dumps(vec.tolist()), ex=3600)
    return vec


def _rank(
    user_sub: str,
    limit: int = 10,
    selected_scope: str | None = None,
    mark_seen: bool = False,
) -> list[int]:
    """
    Rank posts for a user within an optional scope.

    1. Candidates come from Postgres, filtered by scope and pre-ordered by
       pgvector cosine distance (pe.embedding <=> user embedding).
    2. Python layer applies brain boost, collaborative boost, seen penalty.
    3. Diversification picks the final `limit`.

    Returns [] (never unscoped posts) when the scope has no matching posts.
    """
    config = _load_network_config()

    if _brain is None:
        print("rank_brain_missing")
        return []

    print(f"[rank_called] => u={user_sub} l={limit} s={selected_scope}")

    user_vec = _load_user_vec(user_sub)
    if user_vec is not None:
        user_vec = compute_normalize_vector_1(user_vec)

    candidate_limit = max(
        limit * getattr(config, "candidate_multiplier"),
        getattr(config, "min_candidate_limit"),
    )

    posts = _fetch_scoped_candidates(user_vec, candidate_limit, selected_scope)
    if not posts:
        return []

    # ------------ Cold start: already ordered by recency in SQL ------------
    if user_vec is None:
        ranked_ids = [int(p["post_id"]) for p in posts[:limit]]
        if mark_seen:
            _mark_ranked_posts_seen(user_sub, ranked_ids, limit, config)
        return ranked_ids

    # ------------ Brain-connected post ids ------------
    brain_ids: set[int] = set()
    user_neuron = _brain.get_neuron_by_source_id("user", int(user_sub))

    if user_neuron is None:
        print(f"missing_user_neuron_{user_sub}_creating")
        user_neuron = create_neuron(
            neuron_type=NeuronType.user,
            source_model="user",
            source_id=int(user_sub),
            vector=user_vec.tolist(),
        )
        _brain.add_neuron(user_neuron)

    for syn_id in getattr(user_neuron, "out_synapses", None) or []:
        syn = _brain.synapses.get(syn_id)
        if syn is None or syn.target_type != "neuron":
            continue
        target = _brain.get_neuron(int(syn.target_id))
        if target is not None and getattr(target, "source_model", None) == "post":
            brain_ids.add(int(target.source_id))

    # ------------ Re-rank (scoped set only) ------------
    seen_ids = _get_seen_post_ids(user_sub=user_sub)
    print(f"[rank_seen] count={len(seen_ids)} sample={list(seen_ids)[:10]}")

    fresh_scored: list[tuple[int, float, np.ndarray]] = []
    seen_scored: list[tuple[int, float, np.ndarray]] = []

    for post in posts:
        post_id = int(post["post_id"])
        embedding = json.loads(post["embedding"])
        post_vec = compute_normalize_vector_1(np.array(embedding, dtype=np.float32))

        # Base score: cosine similarity (1 - cosine distance) straight from pgvector
        _score = 1.0 - float(post["distance"])

        if post_id in brain_ids:
            _score += config.brain_boost

        _brain_score = _brain._get_score(
            user_neuron=user_neuron,
            post_id=post_id,
            config=config,
        )
        max_brain_score = abs(_score) * getattr(config, "max_brain_contribution_ratio")
        _score += min(_brain_score, max_brain_score)

        if post_id in seen_ids:
            seen_scored.append((post_id, _score - config.seen_post_penalty, post_vec))
        else:
            fresh_scored.append((post_id, _score, post_vec))

    fresh_scored.sort(key=lambda x: x[1], reverse=True)
    seen_scored.sort(key=lambda x: x[1], reverse=True)

    scored = fresh_scored if len(fresh_scored) >= limit else fresh_scored + seen_scored

    print(f"[rank_bucket] fresh={len(fresh_scored)} seen_candidates={len(seen_scored)} using={len(scored)}")

    # ------------ Diversify ------------
    if config.diversity_enabled:
        ranked_ids = _diversify_ranked_posts(
            scored_posts=scored,
            limit=limit,
            similarity_penalty=config.diversity_similarity_penalty,
            max_similarity=config.diversity_max_similarity,
            soft_penalty=config.diversity_soft_penalty,
        )
    else:
        ranked_ids = [pid for pid, _, _ in scored[:limit]]

    if mark_seen:
        _mark_ranked_posts_seen(user_sub, ranked_ids, limit, config)

    return ranked_ids