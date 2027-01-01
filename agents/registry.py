"""Every agent the chat can route to. Importing this loads the camera models."""
from __future__ import annotations

from agents.cart.agent import CartAgent
from agents.cart.store import CartStore
from agents.chat.store import ChatStore
from agents.context.agent import Agent
from agents.credit.agent import CreditAgent
from agents.credit.store import CreditStore
from agents.description.agent import DescriptionAgent
from agents.dietary.agent import DietaryAgent
from agents.help.agent import HelpAgent
from agents.image.agent import ImageAgent
from agents.ingredient.agent import IngredientAgent
from agents.meal_plan.agent import MealPlanAgent
from agents.meal_plan.store import MealPlanStore
from agents.memory.agent import MemoryAgent
from agents.nutrition.agent import NutritionAgent
from agents.post.agent import PostAgent
from agents.post.store import PostStore
from agents.recipe.agent import RecipeAgent, RecipeStore
from agents.steps.agent import StepsAgent
from agents.users.agent import UsersAgent
from agents.users.store import UserStore

FIELD_AGENTS = (IngredientAgent, StepsAgent, NutritionAgent, DietaryAgent, DescriptionAgent)


def build_agents(query, *, embed, write_recipe, write_field, find_prices, similar_posts) -> list[Agent]:
    """query: services.db.query. The rest are described where each agent takes them."""
    posts = PostStore(query)
    post_agent = PostAgent(posts, embed, find_prices)
    cart_agent = CartAgent(CartStore(query), find_prices)
    return [
        post_agent,
        RecipeAgent(RecipeStore(query), write_recipe),
        *(agent(posts, write_field) for agent in FIELD_AGENTS),
        ImageAgent(post_agent, similar_posts),
        cart_agent,
        MealPlanAgent(MealPlanStore(query), post_agent, cart_agent),
        CreditAgent(CreditStore(query)),
        UsersAgent(UserStore(query)),
        HelpAgent(),
        MemoryAgent(ChatStore(query)),
    ]
