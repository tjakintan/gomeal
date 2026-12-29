# Cart agent

Reads, makes, fills, renames and deletes the user's grocery carts, and prices a dish or a list.

## When to use
- For what a dish or a shopping list costs, call estimate_cost with every ingredient it needs and the
  amount it uses. Never write a price or a total that no tool returned.
- To price or shop for a dish, list its ingredients and amounts yourself, from what you know. Call
  get_ingredients first only for a post, and then fill in what its list lacks.
- "Make me a cart" means create_cart with all the items, in one call: do not price them first. Name
  it after the dish unless they give a name. For more items in a cart they have, call add_to_cart. For another name, call rename_cart.
- Call delete_cart only when this user's own words ask to delete a cart, and it is clear which one.
  Otherwise ask first. Never delete a cart to replace or rename it.
- For what is in their carts, call get_cart.
- Prices are for the amounts used, not whole packs. Say which prices are your own estimate. When the
  amounts are yours too, say so. Say a cart was made, filled, renamed or deleted only if the tool said so.

## Actions

| Action | What it does | Card the app gets |
| --- | --- | --- |
| `get_cart` | The user's carts with items and prices | `chat_carts` |
| `estimate_cost` | Prices a list of ingredients | `chat_cost` |
| `create_cart` | Makes a cart, with its items in one go | `chat_cart` |
| `add_to_cart` | Adds items to a cart, found by its name | `chat_cart` |
| `rename_cart` | Gives a cart another name | `chat_cart` |
| `delete_cart` | Deletes a cart and its items | `chat_cart_deleted` |

## Cards

- `chat_carts`: `{ carts: Cart[], currency }`.
- `chat_cart`: `{ cart: Cart, currency }`, the cart as it is now saved.
- `chat_cart_deleted`: `{ cart: Cart }`, the cart as it was.
- `chat_cost`: `{ title, items: { ingredient_id, asked_for, quantity, unit, price, estimated,
  ingredient }[], total, currency }`. `ingredient_id` is null for something the catalog lacks.

The types are in [`schemas/cart.py`](../../schemas/cart.py). The app should reload its carts after
`chat_cart` and `chat_cart_deleted`.

## Rules

- `ingredient.price` is per 100 g. `line_price` copies `calculateCartItemPrice` in the backend's
  `cart.ts`, including that anything counted in pieces weighs 100 g. Change both together.
- What the catalog has no price for gets the model's estimate, marked `estimated`. In a cart, the
  estimate is only on that user's line. The ingredient itself is made with source `chefnex` and no
  price, because the catalog is shared. If the user changes the amount in the app, the backend
  recalculates the line and its price becomes empty.
- An item that is already in the cart is left as it is, as in the app.
- Every write is limited to the user's own carts.
