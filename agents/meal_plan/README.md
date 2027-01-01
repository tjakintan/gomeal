# Meal plan agent

Plans the user's breakfasts, lunches and dinners with posts from the app, and the carts for them.

## When to use
- When they want a meal planned, you need three things: the date, which meals (breakfast, lunch or
  dinner), and what they want to eat. Ask only for what is missing, in one short question, and never
  guess the date or the meal. "Tomorrow" or "Friday" is a date: work it out from today's date below.
- For a dish or craving they name, call search_posts. Say these were found in the app, name the one or
  two that really are what they asked for, and ask which one to plan. If none is, say so and offer
  the closest, or to plan it as a note.
- When they want ideas, or a whole day or more planned, call suggest_meals with a different query for
  each meal, that fits what you know about them. Propose one dish for each meal and ask if you should
  plan it. When they agree ("yes", "plan that day"), call plan_meals once with every meal you proposed.
  When they change one, keep the others.
- Call plan_meals only for dishes they chose or agreed to. Take post_id from the posts you showed.
- After dishes are planned without a cart, ask one question: should you make a cart with the
  ingredients, or do they want to use a cart they have? For a new one, call plan_meals again for
  those meals with new_cart true. Do not call create_cart for a planned meal. For one they have, call
  get_cart so that they see their carts, ask which, then call plan_meals with that cart.
- If something is planned there already, ask before you replace it.
- For what they have planned, call get_meal_plan. To take something out, call remove_from_plan, only
  when they ask for it.
- Say a meal was planned, changed or removed only if the tool said so.

## Actions

| Action | What it does | Card the app gets |
| --- | --- | --- |
| `suggest_meals` | Finds posts for several meals at once | `chat_posts` |
| `get_meal_plan` | What is planned, for up to 31 days | `chat_meal_plan`, when there is something |
| `plan_meals` | Puts posts, carts and notes in meals, and makes carts from the posts' ingredients | `chat_meal_plan` |
| `remove_from_plan` | Takes a meal, or only its post, cart or note, out of the plan | `chat_meal_plan` |

## Cards

- `chat_meal_plan`: `{ days: MealPlanDay[] }`, the days as they are now saved. A day can have no slots.
  The type is the backend's, in `types/meal_plan.types.ts`. The app should replace these days in its
  plan, and reload its carts.

## Rules

- The SQL does what the backend's `meal_plan.ts` does for the app. Change both together.
- The model is told the user's own date and the days after it, so it never has to work out a weekday.
- A meal that has a post, cart or note keeps it unless `replace` is true.
- A new cart gets the post's own amounts, at catalog prices. An ingredient without an amount the cart
  knows is added as 1 piece. A meal's own cart is named after its dish.
- All the meals of one call are saved together, or none of them.
- Every write is limited to the user's own plan and carts, and to posts that they can see.
